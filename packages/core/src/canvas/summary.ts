// What is on a board, in a form an agent can reason over (add-live-canvas,
// design.md decision 7). One pure function serves both the canvas node's
// content (its markdown form, so boards are searchable and their history is
// in node_revisions) and brain_canvas_read.
//
// Agent elements group by key into items; each reports its current text —
// the person's edits included — and which fields the person changed. The
// person's own live elements are listed after: text, a shape's label, an
// arrow's endpoints (as item keys where the arrow is bound to one), and a
// freehand stroke as a bounding box only.

import { breakdownOf, type CanvasElement } from "./elements.js";
import { agentId, editedFields, fieldLabels } from "./ops.js";

interface Pos {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CanvasItem =
  | ({ key: string; kind: "card"; text: string; edited: string[]; deleted?: true } & Pos)
  | ({ key: string; kind: "spec"; title: string; markdown: string; edited: string[]; deleted?: true } & Pos)
  | ({ key: string; kind: "diagram"; title: string; mermaid: string; labels: string[]; edited: string[]; personAdded: number; deleted?: true } & Pos)
  | { key: string; kind: "connector"; from: string; to: string; label?: string; edited: string[]; deleted?: true };

export interface PersonElement extends Pos {
  id: string;
  type: string;
  text?: string;
  /** The key of the diagram frame it sits in. */
  inDiagram?: string;
  /** An arrow's or line's bound endpoints: an item key, or the element id of a person's shape. */
  from?: string;
  to?: string;
}

export interface CanvasSummary {
  items: CanvasItem[];
  person: PersonElement[];
  counts: { items: number; person: number; elements: number };
}

function pos(el: CanvasElement): Pos {
  return { x: Math.round(el.x), y: Math.round(el.y), width: Math.round(el.width), height: Math.round(el.height) };
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function summarizeScene(elements: readonly CanvasElement[]): CanvasSummary {
  const byId = new Map(elements.map((e) => [e.id, e]));
  const byKey = new Map<string, CanvasElement[]>();
  for (const el of elements) {
    const bd = breakdownOf(el);
    if (!bd) continue;
    const list = byKey.get(bd.key) ?? [];
    list.push(el);
    byKey.set(bd.key, list);
  }
  const boundText = (container: CanvasElement): string | undefined => {
    const ref = container.boundElements?.find((b) => b.type === "text");
    const t = ref ? byId.get(ref.id) : undefined;
    return t && !t.isDeleted ? str(t["originalText"] ?? t["text"]) : undefined;
  };
  const refName = (id: unknown): string | undefined => {
    if (typeof id !== "string") return undefined;
    const el = byId.get(id);
    const bd = el && breakdownOf(el);
    return bd ? bd.key : id;
  };

  const items: CanvasItem[] = [];
  for (const [key, els] of byKey) {
    const main = byId.get(agentId(key));
    if (!main) continue;
    const bd = breakdownOf(main)!;
    const deleted = main.isDeleted ? { deleted: true as const } : {};
    const edited = fieldLabels(els.filter((e) => !e.isDeleted).flatMap((e) => editedFields(e, byId)));
    switch (bd.part) {
      case "card":
        items.push({ key, kind: "card", text: boundText(main) ?? "", edited, ...pos(main), ...deleted });
        break;
      case "spec":
        items.push({ key, kind: "spec", title: bd.spec?.title ?? "", markdown: bd.spec?.markdown ?? "", edited, ...pos(main), ...deleted });
        break;
      case "frame": {
        const labels = els
          .filter((e) => !e.isDeleted && (breakdownOf(e)?.part === "node-label" || (e.type === "text" && breakdownOf(e)?.part === "node")))
          .map((e) => str(e["originalText"] ?? e["text"]))
          .filter((t) => t.length > 0);
        const personAdded = elements.filter((e) => !e.isDeleted && !breakdownOf(e) && e.frameId === main.id).length;
        items.push({ key, kind: "diagram", title: str(main["name"]), mermaid: bd.mermaid ?? "", labels, edited, personAdded, ...pos(main), ...deleted });
        break;
      }
      case "connector": {
        const label = boundText(main);
        items.push({
          key,
          kind: "connector",
          from: refName((main["startBinding"] as { elementId?: string } | null)?.elementId) ?? bd.from ?? "",
          to: refName((main["endBinding"] as { elementId?: string } | null)?.elementId) ?? bd.to ?? "",
          ...(label ? { label } : {}),
          edited,
          ...deleted,
        });
        break;
      }
      default:
        break;
    }
  }

  const person: PersonElement[] = [];
  for (const el of elements) {
    if (el.isDeleted || breakdownOf(el)) continue;
    if (el.type === "text" && el.containerId) continue; // folded into its container
    const frame = el.frameId ? byId.get(el.frameId) : undefined;
    const frameKey = frame ? breakdownOf(frame)?.key : undefined;
    const entry: PersonElement = { id: el.id, type: el.type, ...pos(el), ...(frameKey ? { inDiagram: frameKey } : {}) };
    if (el.type === "text") entry.text = str(el["originalText"] ?? el["text"]);
    else if (el.type !== "freedraw") {
      const label = boundText(el);
      if (label) entry.text = label;
    }
    if (el.type === "arrow" || el.type === "line") {
      const from = refName((el["startBinding"] as { elementId?: string } | null)?.elementId);
      const to = refName((el["endBinding"] as { elementId?: string } | null)?.elementId);
      if (from) entry.from = from;
      if (to) entry.to = to;
    }
    person.push(entry);
  }

  return { items, person, counts: { items: items.length, person: person.length, elements: elements.length } };
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** The markdown form stored as the canvas node's content. Deterministic, so an unchanged board writes nothing. */
export function summaryMarkdown(title: string, summary: CanvasSummary, maxLength: number): string {
  const live = summary.items.filter((i) => !i.deleted);
  const lines: string[] = [`# ${title}`, ""];
  const cards = live.filter((i) => i.kind === "card");
  const specs = live.filter((i) => i.kind === "spec");
  const diagrams = live.filter((i) => i.kind === "diagram");
  const connectors = live.filter((i) => i.kind === "connector");
  if (cards.length > 0) {
    lines.push("## Cards", "");
    for (const c of cards) {
      const [first, ...rest] = c.text.split("\n");
      lines.push(`- **${first ?? ""}** (${c.key})${rest.join(" ").trim() ? ` — ${rest.join(" ").trim()}` : ""}`);
    }
    lines.push("");
  }
  for (const s of specs) lines.push(`## Spec: ${s.title} (${s.key})`, "", s.markdown, "");
  for (const d of diagrams) {
    lines.push(`## Diagram: ${d.title} (${d.key})`, "", d.labels.join(" · "), "");
    if (d.mermaid) lines.push("```mermaid", d.mermaid, "```", "");
  }
  if (connectors.length > 0) {
    lines.push("## Links", "");
    for (const c of connectors) lines.push(`- ${c.from} → ${c.to}${c.label ? `: ${c.label}` : ""}`);
    lines.push("");
  }
  const notes = summary.person.filter((p) => p.text);
  if (notes.length > 0) {
    lines.push("## Notes", "");
    for (const n of notes) lines.push(`- ${n.text!.replace(/\n+/g, " ")}`);
    lines.push("");
  }
  const out = lines.join("\n").replace(CONTROL, "").trimEnd() + "\n";
  return out.length > maxLength ? out.slice(0, maxLength) : out;
}
