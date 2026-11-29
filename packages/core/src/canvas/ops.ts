// Canvas ops (add-live-canvas, design.md decisions 2, 3, 5): keyed intent
// ops from an agent, turned into Excalidraw elements by a pure function.
//
//   card     native rectangle + bound text `title\n\nbody`
//   spec     embeddable rendering markdown (the browser draws it)
//   diagram  mermaid, converted beforehand (mermaid.ts) into skeletons;
//            here placed in a named frame with stable ids
//   connect  arrow bound between two keyed items
//   remove   marks a key's elements deleted
//
// The ownership rule, one rule for every element: each agent element
// records in `customData.breakdown.wrote` the value of every tracked field
// as the agent last wrote it. An apply overwrites a field only while its
// current value still equals `wrote`. A field the person changed is theirs
// from then on and is reported as `kept`. An element the person deleted
// stays deleted. Elements without `customData.breakdown` — the person's
// own drawings — are never written. Diagram children track their position
// relative to their frame (`rx`/`ry`), so dragging a whole diagram is not
// an edit.

import { InvalidCanvasOpError } from "../errors.js";
import {
  addBound,
  assignMissingIndices,
  breakdownOf,
  bump,
  COLOR_NAMES,
  COLORS,
  embeddableElement,
  frameElement,
  layoutBoundText,
  linearElement,
  measureText,
  shapeElement,
  SPEC_LINK_PREFIX,
  textElement,
  withBreakdown,
  type BreakdownData,
  type CanvasElement,
  type CardPart,
  type ColorName,
} from "./elements.js";
import type { DiagramSkeleton } from "./mermaid.js";

export const MAX_CANVAS_OPS = 50;
export const MAX_CARD_TITLE_LENGTH = 200;
export const MAX_CARD_BODY_LENGTH = 4_000;
export const MAX_SPEC_MARKDOWN_LENGTH = 20_000;
export const MAX_MERMAID_LENGTH = 10_000;
export const CANVAS_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_COORDINATE = 1_000_000;

export const CARD_WIDTH = 280;
const CARD_MIN_HEIGHT = 120;
const CARD_FONT_SIZE = 16;
const SPEC_DEFAULT = { width: 520, height: 560 };
const SPEC_MAX = 4_000;
const DIAGRAM_PADDING = 40;
const GAP = 80;

export interface CardOp {
  op: "card";
  key: string;
  title: string;
  body?: string;
  color?: ColorName;
  x?: number;
  y?: number;
}
export interface SpecOp {
  op: "spec";
  key: string;
  title: string;
  markdown: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}
export interface DiagramOp {
  op: "diagram";
  key: string;
  title: string;
  mermaid: string;
  x?: number;
  y?: number;
}
export interface ConnectOp {
  op: "connect";
  key: string;
  from: string;
  to: string;
  label?: string;
}
export interface RemoveOp {
  op: "remove";
  key: string;
  force?: boolean;
}
export type CanvasOp = CardOp | SpecOp | DiagramOp | ConnectOp | RemoveOp;
export const CANVAS_OP_KINDS = ["card", "spec", "diagram", "connect", "remove"] as const;

export type CanvasOpOutcome =
  | { key: string; op: CanvasOp["op"]; result: "created" | "updated" | "unchanged" | "removed" }
  | { key: string; op: CanvasOp["op"]; result: "kept"; fields: string[]; note?: string }
  | { key: string; op: CanvasOp["op"]; result: "skipped"; reason: string };

// --- Validation ----------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a batch against the op contract (module header). Throws naming the op and field; returns trimmed ops. */
export function validateCanvasOps(input: unknown): CanvasOp[] {
  if (!Array.isArray(input)) throw new InvalidCanvasOpError(0, undefined, "ops", "must be an array");
  if (input.length === 0 || input.length > MAX_CANVAS_OPS) throw new InvalidCanvasOpError(0, undefined, "ops", `must hold 1-${MAX_CANVAS_OPS} ops`);
  const seen = new Set<string>();
  return input.map((raw, i) => {
    if (!isRecord(raw)) throw new InvalidCanvasOpError(i, undefined, "op", "must be an object");
    const key = typeof raw["key"] === "string" ? raw["key"].trim() : undefined;
    const fail = (field: string, reason: string): never => {
      throw new InvalidCanvasOpError(i, key, field, reason);
    };
    const kind = raw["op"];
    if (typeof kind !== "string" || !(CANVAS_OP_KINDS as readonly string[]).includes(kind)) fail("op", `must be one of ${CANVAS_OP_KINDS.join(", ")}`);
    if (key === undefined || !CANVAS_KEY_PATTERN.test(key)) fail("key", "must be 1-64 characters: letters, digits, '.', '_' or '-', starting with a letter or digit");
    const k = key as string;
    if (seen.has(k)) fail("key", "appears twice in this batch");
    seen.add(k);
    const allowed: Record<string, string[]> = {
      card: ["title", "body", "color", "x", "y"],
      spec: ["title", "markdown", "x", "y", "width", "height"],
      diagram: ["title", "mermaid", "x", "y"],
      connect: ["from", "to", "label"],
      remove: ["force"],
    };
    for (const field of Object.keys(raw)) {
      if (field !== "op" && field !== "key" && !allowed[kind as string]!.includes(field)) fail(field, `is not a field of a ${kind as string} op`);
    }
    const text = (field: string, max: number, required: boolean): string | undefined => {
      const v = raw[field];
      if (v === undefined || v === null) {
        if (required) fail(field, "is required");
        return undefined;
      }
      if (typeof v !== "string") return fail(field, "must be a string");
      const t = field === "markdown" || field === "body" || field === "mermaid" ? v.replace(/\s+$/, "") : v.trim();
      if (required && t.length === 0) fail(field, "must not be empty");
      if (t.length > max) fail(field, `must be at most ${max} characters`);
      return t;
    };
    const num = (field: string, min: number, max: number): number | undefined => {
      const v = raw[field];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) fail(field, `must be a number from ${min} to ${max}`);
      return Math.round(v as number);
    };
    const pos = () => {
      const x = num("x", -MAX_COORDINATE, MAX_COORDINATE);
      const y = num("y", -MAX_COORDINATE, MAX_COORDINATE);
      if ((x === undefined) !== (y === undefined)) fail(x === undefined ? "x" : "y", "must be given together with " + (x === undefined ? "y" : "x"));
      return x === undefined ? {} : { x, y: y as number };
    };
    switch (kind) {
      case "card": {
        const color = raw["color"];
        if (color !== undefined && color !== null && (typeof color !== "string" || !(COLOR_NAMES as string[]).includes(color))) fail("color", `must be one of ${COLOR_NAMES.join(", ")}`);
        const body = text("body", MAX_CARD_BODY_LENGTH, false);
        return {
          op: "card",
          key: k,
          title: text("title", MAX_CARD_TITLE_LENGTH, true)!,
          ...(body ? { body } : {}),
          ...(typeof color === "string" ? { color: color as ColorName } : {}),
          ...pos(),
        };
      }
      case "spec": {
        const width = num("width", 200, SPEC_MAX);
        const height = num("height", 150, SPEC_MAX);
        return {
          op: "spec",
          key: k,
          title: text("title", MAX_CARD_TITLE_LENGTH, true)!,
          markdown: text("markdown", MAX_SPEC_MARKDOWN_LENGTH, true)!,
          ...pos(),
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
        };
      }
      case "diagram":
        return { op: "diagram", key: k, title: text("title", MAX_CARD_TITLE_LENGTH, true)!, mermaid: text("mermaid", MAX_MERMAID_LENGTH, true)!, ...pos() };
      case "connect": {
        const from = text("from", 64, true)!;
        const to = text("to", 64, true)!;
        if (!CANVAS_KEY_PATTERN.test(from)) fail("from", "must be an item key");
        if (!CANVAS_KEY_PATTERN.test(to)) fail("to", "must be an item key");
        if (from === to) fail("to", "must differ from from");
        const label = text("label", MAX_CARD_TITLE_LENGTH, false);
        return { op: "connect", key: k, from, to, ...(label ? { label } : {}) };
      }
      default: {
        const force = raw["force"];
        if (force !== undefined && typeof force !== "boolean") fail("force", "must be a boolean");
        return { op: "remove", key: k, ...(force === true ? { force: true } : {}) };
      }
    }
  });
}

// --- Fields and the ownership rule ---------------------------------------------

type Field = "x" | "y" | "rx" | "ry" | "width" | "height" | "strokeColor" | "backgroundColor" | "originalText" | "points" | "name" | "spec.title" | "spec.markdown";

const SHAPE_FIELDS: Field[] = ["x", "y", "width", "height", "strokeColor", "backgroundColor"];

/** The fields the agent owns for an element of `part` and `type` (design.md decision 3). */
export function trackedFields(part: CardPart, type: string): Field[] {
  switch (part) {
    case "card":
      return SHAPE_FIELDS;
    case "card-text":
    case "node-label":
    case "connector-label":
      return ["originalText"];
    case "spec":
      return ["x", "y", "width", "height", "spec.title", "spec.markdown"];
    case "frame":
      return ["x", "y", "name", "width", "height"];
    case "connector":
      return ["x", "y", "points"];
    case "node":
      if (type === "text") return ["rx", "ry", "originalText"];
      if (type === "arrow" || type === "line") return ["rx", "ry", "points"];
      return ["rx", "ry", "width", "height"];
  }
}

function frameOf(el: CanvasElement, byId: Map<string, CanvasElement>): CanvasElement | undefined {
  return el.frameId ? byId.get(el.frameId) : undefined;
}

export function readField(el: CanvasElement, field: Field, byId: Map<string, CanvasElement>): unknown {
  switch (field) {
    case "rx":
      return Math.round(el.x - (frameOf(el, byId)?.x ?? 0));
    case "ry":
      return Math.round(el.y - (frameOf(el, byId)?.y ?? 0));
    case "x":
    case "y":
    case "width":
    case "height":
      return Math.round(el[field]);
    case "spec.title":
      return breakdownOf(el)?.spec?.title;
    case "spec.markdown":
      return breakdownOf(el)?.spec?.markdown;
    case "points":
      return Array.isArray(el["points"]) ? (el["points"] as number[][]).map((p) => [Math.round(p[0] ?? 0), Math.round(p[1] ?? 0)]) : undefined;
    default:
      return el[field];
  }
}

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The tracked fields whose current value no longer matches what the agent wrote: the person's edits. */
export function editedFields(el: CanvasElement, byId: Map<string, CanvasElement>): Field[] {
  const bd = breakdownOf(el);
  if (!bd) return [];
  return trackedFields(bd.part, el.type).filter((f) => f in bd.wrote && !sameValue(readField(el, f, byId), bd.wrote[f]));
}

function writeField(el: CanvasElement, field: Field, value: unknown, byId: Map<string, CanvasElement>): CanvasElement {
  switch (field) {
    case "rx":
      return { ...el, x: (frameOf(el, byId)?.x ?? 0) + (value as number) };
    case "ry":
      return { ...el, y: (frameOf(el, byId)?.y ?? 0) + (value as number) };
    case "spec.title":
    case "spec.markdown": {
      const bd = breakdownOf(el)!;
      const spec = { ...(bd.spec ?? { title: "", markdown: "" }), [field === "spec.title" ? "title" : "markdown"]: value as string };
      return withBreakdown(el, { ...bd, spec });
    }
    case "points": {
      const points = value as [number, number][];
      const xs = points.map((p) => p[0]);
      const ys = points.map((p) => p[1]);
      return { ...el, points, width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    }
    default:
      return { ...el, [field]: value };
  }
}

interface MergeResult {
  el: CanvasElement;
  changed: boolean;
  /** Fields the agent wanted to change but the person owns. */
  kept: Field[];
}

/**
 * The ownership rule for one element: for each tracked field present in
 * `desired`, overwrite it only while the element still holds what the
 * agent last wrote. `desired` maps field to the agent's new value.
 */
function mergeOwned(existing: CanvasElement, desired: Partial<Record<Field, unknown>>, byId: Map<string, CanvasElement>): MergeResult {
  const bd = breakdownOf(existing)!;
  let el = existing;
  const wrote = { ...bd.wrote };
  const kept: Field[] = [];
  let changed = false;
  for (const [f, value] of Object.entries(desired) as [Field, unknown][]) {
    if (value === undefined) continue;
    const current = readField(el, f, byId);
    const ownedByAgent = !(f in wrote) || sameValue(current, wrote[f]);
    if (ownedByAgent) {
      if (!sameValue(current, value)) {
        el = writeField(el, f, value, byId);
        changed = true;
      }
      if (!sameValue(wrote[f], value)) {
        wrote[f] = value;
        changed = true;
      }
    } else if (sameValue(current, value)) {
      // The person already made it what the agent now wants: theirs and ours agree again.
      wrote[f] = value;
      changed = true;
    } else if (!sameValue(wrote[f], value)) {
      kept.push(f);
    }
  }
  if (changed) el = withBreakdown(el, { ...breakdownOf(el)!, wrote });
  return { el, changed, kept };
}

const FIELD_LABELS: Record<Field, string> = {
  x: "position",
  y: "position",
  rx: "position",
  ry: "position",
  width: "size",
  height: "size",
  strokeColor: "color",
  backgroundColor: "color",
  originalText: "text",
  points: "path",
  name: "title",
  "spec.title": "title",
  "spec.markdown": "markdown",
};

/** Person-facing names for fields ("text", "position", ...), deduplicated. */
export function fieldLabels(fields: readonly Field[]): string[] {
  return [...new Set(fields.map((f) => FIELD_LABELS[f]))];
}

// --- Placement -------------------------------------------------------------------

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w + GAP && b.x < a.x + a.w + GAP && a.y < b.y + b.h + GAP && b.y < a.y + a.h + GAP;
}

function liveBoxes(elements: readonly CanvasElement[]): Box[] {
  return elements
    .filter((e) => !e.isDeleted && !(e.type === "text" && e.containerId))
    .map((e) => ({ x: Math.min(e.x, e.x + e.width), y: Math.min(e.y, e.y + e.height), w: Math.abs(e.width), h: Math.abs(e.height) }));
}

/** Top-left of the region right of everything live: where a batch starts when its ops name no position. */
export function rightOfContent(elements: readonly CanvasElement[]): { x: number; y: number } {
  const boxes = liveBoxes(elements);
  if (boxes.length === 0) return { x: 0, y: 0 };
  return { x: Math.max(...boxes.map((b) => b.x + b.w)) + 200, y: Math.min(...boxes.map((b) => b.y)) };
}

/** First spot at or below `want` (then a column further right) where a w×h box overlaps nothing live. */
export function freeSpot(elements: readonly CanvasElement[], want: { x: number; y: number }, w: number, h: number): { x: number; y: number } {
  const obstacles = liveBoxes(elements);
  let { x, y } = want;
  for (let i = 0; i < 1000; i++) {
    const hit = obstacles.find((o) => overlaps({ x, y, w, h }, o));
    if (!hit) return { x, y };
    y = hit.y + hit.h + GAP + 1;
    if (y > want.y + 3000) {
      y = want.y;
      x += Math.max(w, CARD_WIDTH) + GAP;
    }
  }
  return { x, y };
}

// --- Apply -----------------------------------------------------------------------

export const agentId = (key: string) => `bd:${key}`;

export interface ApplyResult {
  elements: CanvasElement[];
  outcomes: CanvasOpOutcome[];
  /** Ids of elements this apply created or changed. */
  touched: string[];
}

class Scene {
  elements: CanvasElement[];
  byId: Map<string, CanvasElement>;
  touched = new Set<string>();
  constructor(
    elements: readonly CanvasElement[],
    readonly now: number,
  ) {
    this.elements = [...elements];
    this.byId = new Map(this.elements.map((e) => [e.id, e]));
  }
  get(id: string): CanvasElement | undefined {
    return this.byId.get(id);
  }
  /** Replaces (bumping its version) or appends an element. */
  put(el: CanvasElement, isNew: boolean): void {
    const next = isNew ? el : bump(el, this.now);
    if (this.byId.has(el.id)) this.elements = this.elements.map((e) => (e.id === el.id ? next : e));
    else this.elements.push(next);
    this.byId.set(el.id, next);
    this.touched.add(el.id);
  }
  /** Elements written under `key`, including deleted ones. */
  ofKey(key: string): CanvasElement[] {
    return this.elements.filter((e) => breakdownOf(e)?.key === key);
  }
}

function tag(el: CanvasElement, key: string, part: CardPart, fields: Field[], byId: Map<string, CanvasElement>, extra: Partial<BreakdownData> = {}): CanvasElement {
  const tmp = withBreakdown(el, { key, part, wrote: {}, ...extra });
  const lookup = new Map(byId);
  lookup.set(tmp.id, tmp);
  const wrote: Record<string, unknown> = {};
  for (const f of fields) wrote[f] = readField(tmp, f, lookup);
  return withBreakdown(tmp, { key, part, wrote, ...extra });
}

function cardText(op: CardOp): string {
  return op.body ? `${op.title}\n\n${op.body}` : op.title;
}

function cardHeight(text: string): number {
  const laid = layoutBoundText({ x: 0, y: 0, width: CARD_WIDTH, height: 0, type: "rectangle" } as CanvasElement, text, CARD_FONT_SIZE, { textAlign: "left", verticalAlign: "top" });
  return Math.max(CARD_MIN_HEIGHT, Math.ceil(laid.height + 40));
}

const CARD_TEXT_ALIGN = { textAlign: "left", verticalAlign: "top" } as const;

function wrongKind(scene: Scene, key: string, part: CardPart): string | undefined {
  const main = scene.get(agentId(key));
  const bd = main && breakdownOf(main);
  return bd && bd.part !== part ? `key ${JSON.stringify(key)} already names a ${bd.part === "frame" ? "diagram" : bd.part}` : undefined;
}

function placeBoundText(scene: Scene, container: CanvasElement, textId: string): void {
  const textEl = scene.get(textId);
  if (!textEl || textEl.isDeleted) return;
  const laid = layoutBoundText(container, textEl["originalText"] as string, (textEl["fontSize"] as number) ?? CARD_FONT_SIZE, {
    textAlign: (textEl["textAlign"] as string) ?? "left",
    verticalAlign: (textEl["verticalAlign"] as string) ?? "top",
  });
  if (laid.x !== textEl.x || laid.y !== textEl.y || laid.text !== textEl["text"]) scene.put({ ...textEl, ...laid }, false);
}

function applyCard(scene: Scene, op: CardOp, anchor: { x: number; y: number }): CanvasOpOutcome {
  const bad = wrongKind(scene, op.key, "card");
  if (bad) return { key: op.key, op: "card", result: "skipped", reason: bad };
  const id = agentId(op.key);
  const textId = `${id}:text`;
  const text = cardText(op);
  const color = COLORS[op.color ?? "blue"];
  const height = cardHeight(text);
  const existing = scene.get(id);

  if (!existing) {
    const at = op.x !== undefined ? { x: op.x, y: op.y! } : freeSpot(scene.elements, anchor, CARD_WIDTH, height);
    let rect = shapeElement(id, "rectangle", { x: at.x, y: at.y, width: CARD_WIDTH, height }, { strokeColor: color.stroke, backgroundColor: color.background, roundness: { type: 3 }, now: scene.now });
    rect = addBound(rect, { id: textId, type: "text" });
    const laid = layoutBoundText(rect, text, CARD_FONT_SIZE, CARD_TEXT_ALIGN);
    const label = { ...textElement(textId, text, laid, { fontSize: CARD_FONT_SIZE, ...CARD_TEXT_ALIGN, containerId: id, now: scene.now }, laid.text), width: laid.width, height: laid.height };
    scene.put(tag(rect, op.key, "card", trackedFields("card", "rectangle"), scene.byId), true);
    scene.put(tag(label, op.key, "card-text", ["originalText"], scene.byId), true);
    return { key: op.key, op: "card", result: "created" };
  }
  if (existing.isDeleted) return { key: op.key, op: "card", result: "skipped", reason: "deleted on the board; left deleted" };

  const bd = breakdownOf(existing)!;
  const rectMerge = mergeOwned(
    existing,
    {
      x: op.x ?? bd.wrote["x"],
      y: op.y ?? bd.wrote["y"],
      width: CARD_WIDTH,
      height,
      strokeColor: color.stroke,
      backgroundColor: color.background,
    },
    scene.byId,
  );
  const kept: Field[] = [...rectMerge.kept];
  let changed = rectMerge.changed;
  if (rectMerge.changed) scene.put(rectMerge.el, false);

  const label = scene.get(textId);
  if (!label || label.isDeleted) {
    kept.push("originalText");
  } else {
    const textMerge = mergeOwned(label, { originalText: text }, scene.byId);
    kept.push(...textMerge.kept);
    if (textMerge.changed) {
      scene.put(textMerge.el, false);
      changed = true;
    }
  }
  if (changed) placeBoundText(scene, scene.get(id)!, textId);
  if (kept.length > 0) return { key: op.key, op: "card", result: "kept", fields: fieldLabels(kept), ...(changed ? { note: "other fields updated" } : {}) };
  return { key: op.key, op: "card", result: changed ? "updated" : "unchanged" };
}

function applySpec(scene: Scene, op: SpecOp, anchor: { x: number; y: number }): CanvasOpOutcome {
  const bad = wrongKind(scene, op.key, "spec");
  if (bad) return { key: op.key, op: "spec", result: "skipped", reason: bad };
  const id = agentId(op.key);
  const existing = scene.get(id);
  const width = op.width ?? SPEC_DEFAULT.width;
  const height = op.height ?? SPEC_DEFAULT.height;
  if (!existing) {
    const at = op.x !== undefined ? { x: op.x, y: op.y! } : freeSpot(scene.elements, anchor, width, height);
    const el = embeddableElement(id, `${SPEC_LINK_PREFIX}${encodeURIComponent(op.key)}`, { x: at.x, y: at.y, width, height }, { now: scene.now });
    scene.put(tag(el, op.key, "spec", trackedFields("spec", "embeddable"), scene.byId, { spec: { title: op.title, markdown: op.markdown } }), true);
    return { key: op.key, op: "spec", result: "created" };
  }
  if (existing.isDeleted) return { key: op.key, op: "spec", result: "skipped", reason: "deleted on the board; left deleted" };
  const bd = breakdownOf(existing)!;
  const merge = mergeOwned(
    existing,
    {
      x: op.x ?? bd.wrote["x"],
      y: op.y ?? bd.wrote["y"],
      width: op.width ?? bd.wrote["width"],
      height: op.height ?? bd.wrote["height"],
      "spec.title": op.title,
      "spec.markdown": op.markdown,
    },
    scene.byId,
  );
  if (merge.changed) scene.put(merge.el, false);
  if (merge.kept.length > 0) return { key: op.key, op: "spec", result: "kept", fields: fieldLabels(merge.kept), ...(merge.changed ? { note: "other fields updated" } : {}) };
  return { key: op.key, op: "spec", result: merge.changed ? "updated" : "unchanged" };
}

/** Where a segment from the center of `a` toward the center of `b` leaves `a`'s box, pushed out by `gap`. */
function edgePoint(a: CanvasElement, toward: { x: number; y: number }, gap: number): { x: number; y: number } {
  const cx = a.x + a.width / 2;
  const cy = a.y + a.height / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const sx = dx === 0 ? Infinity : (a.width / 2 + gap) / Math.abs(dx);
  const sy = dy === 0 ? Infinity : (a.height / 2 + gap) / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: cx + dx * s, y: cy + dy * s };
}

function connectorGeometry(from: CanvasElement, to: CanvasElement) {
  const fc = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const tc = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
  const start = edgePoint(from, tc, 8);
  const end = edgePoint(to, fc, 8);
  return { x: Math.round(start.x), y: Math.round(start.y), points: [[0, 0], [Math.round(end.x - start.x), Math.round(end.y - start.y)]] as [number, number][] };
}

function applyConnect(scene: Scene, op: ConnectOp): CanvasOpOutcome {
  const bad = wrongKind(scene, op.key, "connector");
  if (bad) return { key: op.key, op: "connect", result: "skipped", reason: bad };
  const from = scene.get(agentId(op.from));
  const to = scene.get(agentId(op.to));
  for (const [name, el] of [
    [op.from, from],
    [op.to, to],
  ] as const) {
    if (!el) return { key: op.key, op: "connect", result: "skipped", reason: `no item with key ${JSON.stringify(name)}` };
    if (el.isDeleted) return { key: op.key, op: "connect", result: "skipped", reason: `item ${JSON.stringify(name)} was deleted on the board` };
  }
  const id = agentId(op.key);
  const labelId = `${id}:label`;
  const geom = connectorGeometry(from!, to!);
  const existing = scene.get(id);
  if (!existing) {
    let arrow = linearElement(id, "arrow", { x: geom.x, y: geom.y }, geom.points, { start: from!.id, end: to!.id, now: scene.now });
    if (op.label) arrow = addBound(arrow, { id: labelId, type: "text" });
    scene.put(tag(arrow, op.key, "connector", trackedFields("connector", "arrow"), scene.byId, { from: op.from, to: op.to }), true);
    scene.put(addBound(from!, { id, type: "arrow" }), false);
    scene.put(addBound(to!, { id, type: "arrow" }), false);
    if (op.label) {
      const [dx, dy] = geom.points[1]!;
      const mid = { x: geom.x + dx / 2, y: geom.y + dy / 2 };
      const size = measureText(op.label, 16);
      const label = textElement(labelId, op.label, { x: mid.x - size.width / 2, y: mid.y - size.height / 2 }, { fontSize: 16, textAlign: "center", verticalAlign: "middle", containerId: id, now: scene.now });
      scene.put(tag(label, op.key, "connector-label", ["originalText"], scene.byId), true);
    }
    return { key: op.key, op: "connect", result: "created" };
  }
  if (existing.isDeleted) return { key: op.key, op: "connect", result: "skipped", reason: "deleted on the board; left deleted" };
  const merge = mergeOwned(existing, { x: geom.x, y: geom.y, points: geom.points }, scene.byId);
  const kept = [...merge.kept];
  let changed = merge.changed;
  if (merge.changed) scene.put(merge.el, false);
  const label = scene.get(labelId);
  if (op.label && label && !label.isDeleted) {
    const lm = mergeOwned(label, { originalText: op.label }, scene.byId);
    kept.push(...lm.kept);
    if (lm.changed) {
      scene.put({ ...lm.el, text: lm.el["originalText"] }, false);
      changed = true;
    }
  }
  if (kept.length > 0) return { key: op.key, op: "connect", result: "kept", fields: fieldLabels(kept) };
  return { key: op.key, op: "connect", result: changed ? "updated" : "unchanged" };
}

function applyRemove(scene: Scene, op: RemoveOp): CanvasOpOutcome {
  const els = scene.ofKey(op.key).filter((e) => !e.isDeleted);
  if (els.length === 0) {
    const any = scene.ofKey(op.key).length > 0;
    return { key: op.key, op: "remove", result: "skipped", reason: any ? "already deleted" : `no item with key ${JSON.stringify(op.key)}` };
  }
  const edited = els.flatMap((e) => editedFields(e, scene.byId));
  const personInside = scene.elements.some((e) => !e.isDeleted && !breakdownOf(e) && e.frameId === agentId(op.key));
  if ((edited.length > 0 || personInside) && !op.force) {
    return {
      key: op.key,
      op: "remove",
      result: "kept",
      fields: personInside ? [...fieldLabels(edited), "person-added elements"] : fieldLabels(edited),
      note: "the person edited this item; pass force: true to remove it anyway",
    };
  }
  for (const e of els) scene.put({ ...e, isDeleted: true }, false);
  return { key: op.key, op: "remove", result: "removed" };
}

// --- Diagrams ----------------------------------------------------------------------

/** The element id for a skeleton: stable across re-renders because pele keeps mermaid's node and edge ids. */
function childId(key: string, skeletonId: string): string {
  return `${agentId(key)}:${skeletonId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80)}`;
}

interface DesiredChild {
  id: string;
  build: (frame: CanvasElement) => CanvasElement;
  fields: Partial<Record<Field, unknown>>;
  part: CardPart;
  /** For a bound label: its container's id. */
  containerId?: string;
}

function diagramChildren(key: string, skeletons: readonly DiagramSkeleton[], now: number): { children: DesiredChild[]; width: number; height: number } {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const s of skeletons) {
    xs.push(s.x, s.x + (s.width ?? 0));
    ys.push(s.y, s.y + (s.height ?? 0));
    for (const p of s.points ?? []) {
      xs.push(s.x + p[0]);
      ys.push(s.y + p[1]);
    }
  }
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const ox = DIAGRAM_PADDING - minX;
  const oy = DIAGRAM_PADDING - minY;
  const width = Math.ceil(Math.max(...xs) - minX + DIAGRAM_PADDING * 2);
  const height = Math.ceil(Math.max(...ys) - minY + DIAGRAM_PADDING * 2);
  const idOf = new Map<string, string>();
  skeletons.forEach((s, i) => idOf.set(s.id ?? `i${i}`, childId(key, s.id ?? `i${i}`)));

  const children: DesiredChild[] = [];
  skeletons.forEach((s, i) => {
    const id = idOf.get(s.id ?? `i${i}`)!;
    const rx = Math.round(s.x + ox);
    const ry = Math.round(s.y + oy);
    const style = {
      strokeColor: s.strokeColor ?? undefined,
      backgroundColor: s.backgroundColor ?? undefined,
      strokeStyle: s.strokeStyle ?? undefined,
      now,
    };
    const labelId = `${id}:label`;
    if (s.type === "rectangle" || s.type === "ellipse" || s.type === "diamond") {
      const w = Math.round(s.width ?? 100);
      const h = Math.round(s.height ?? 50);
      children.push({
        id,
        part: "node",
        fields: { rx, ry, width: w, height: h },
        build: (frame) => {
          let el = shapeElement(id, s.type as "rectangle", { x: frame.x + rx, y: frame.y + ry, width: w, height: h }, { ...style, roundness: s.roundness ?? null, frameId: frame.id });
          if (s.label?.text) el = addBound(el, { id: labelId, type: "text" });
          return el;
        },
      });
      if (s.label?.text) {
        const text = s.label.text;
        children.push({
          id: labelId,
          part: "node-label",
          containerId: id,
          fields: { originalText: text },
          build: (frame) => {
            const container = { x: frame.x + rx, y: frame.y + ry, width: w, height: h, type: s.type } as CanvasElement;
            const laid = layoutBoundText(container, text, s.label?.fontSize ?? 20, { textAlign: "center", verticalAlign: "middle" });
            return {
              ...textElement(labelId, text, laid, { fontSize: s.label?.fontSize ?? 20, textAlign: "center", verticalAlign: "middle", containerId: id, frameId: frame.id, strokeColor: s.label?.strokeColor ?? undefined, now }, laid.text),
              width: laid.width,
              height: laid.height,
            };
          },
        });
      }
      return;
    }
    if (s.type === "arrow" || s.type === "line") {
      const points = (s.points ?? [[0, 0], [100, 0]]).map((p) => [Math.round(p[0]), Math.round(p[1])] as [number, number]);
      const start = s.start?.id ? idOf.get(s.start.id) : undefined;
      const end = s.end?.id ? idOf.get(s.end.id) : undefined;
      children.push({
        id,
        part: "node",
        fields: { rx, ry, points },
        build: (frame) => {
          let el = linearElement(id, s.type as "arrow", { x: frame.x + rx, y: frame.y + ry }, points, {
            ...style,
            strokeWidth: s.strokeWidth ?? 2,
            start: start ?? null,
            end: end ?? null,
            frameId: frame.id,
            ...(s.type === "arrow" ? { startArrowhead: s.startArrowhead ?? null, endArrowhead: s.endArrowhead === undefined ? "arrow" : s.endArrowhead } : {}),
          });
          if (s.label?.text) el = addBound(el, { id: labelId, type: "text" });
          return el;
        },
      });
      if (s.label?.text) {
        const text = s.label.text;
        const t = Math.min(1, Math.max(0, s.label.labelPosition ?? 0.5));
        const along = pointAlong(points, t);
        children.push({
          id: labelId,
          part: "node-label",
          containerId: id,
          fields: { originalText: text },
          build: (frame) => {
            const size = measureText(text, s.label?.fontSize ?? 16);
            return textElement(
              labelId,
              text,
              { x: frame.x + rx + along[0] - size.width / 2, y: frame.y + ry + along[1] - size.height / 2 },
              { fontSize: s.label?.fontSize ?? 16, textAlign: "center", verticalAlign: "middle", containerId: id, frameId: frame.id, now },
            );
          },
        });
      }
      return;
    }
    if (s.type === "text" && typeof s.text === "string") {
      const text = s.text;
      children.push({
        id,
        part: "node",
        fields: { rx, ry, originalText: text },
        build: (frame) => textElement(id, text, { x: frame.x + rx, y: frame.y + ry }, { fontSize: s.fontSize ?? 16, frameId: frame.id, strokeColor: s.strokeColor ?? undefined, now }),
      });
    }
  });
  return { children, width, height };
}

function pointAlong(points: readonly [number, number][], t: number): [number, number] {
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const l = Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![1] - points[i - 1]![1]);
    lengths.push(l);
    total += l;
  }
  let target = total * t;
  for (let i = 1; i < points.length; i++) {
    const l = lengths[i - 1]!;
    if (target <= l || i === points.length - 1) {
      const f = l === 0 ? 0 : Math.min(1, target / l);
      return [points[i - 1]![0] + (points[i]![0] - points[i - 1]![0]) * f, points[i - 1]![1] + (points[i]![1] - points[i - 1]![1]) * f];
    }
    target -= l;
  }
  return points[0] ?? [0, 0];
}

function applyDiagram(scene: Scene, op: DiagramOp, skeletons: readonly DiagramSkeleton[], anchor: { x: number; y: number }): CanvasOpOutcome {
  const bad = wrongKind(scene, op.key, "frame");
  if (bad) return { key: op.key, op: "diagram", result: "skipped", reason: bad };
  const frameId = agentId(op.key);
  const { children, width, height } = diagramChildren(op.key, skeletons, scene.now);
  const existing = scene.get(frameId);

  if (!existing) {
    const at = op.x !== undefined ? { x: op.x, y: op.y! } : freeSpot(scene.elements, anchor, width, height);
    const frame = frameElement(frameId, op.title, { x: at.x, y: at.y, width, height }, { now: scene.now });
    const lookup = new Map(scene.byId);
    lookup.set(frameId, frame);
    for (const c of children) scene.put(tag(c.build(frame), op.key, c.part, Object.keys(c.fields) as Field[], lookup), true);
    scene.put(tag(frame, op.key, "frame", trackedFields("frame", "frame"), scene.byId, { mermaid: op.mermaid }), true);
    return { key: op.key, op: "diagram", result: "created" };
  }
  if (existing.isDeleted) return { key: op.key, op: "diagram", result: "skipped", reason: "deleted on the board; left deleted" };

  const bd = breakdownOf(existing)!;
  const kept: Field[] = [];
  let changed = false;
  let detachRisk = false;

  // The frame first: children are positioned relative to where it is now.
  const frameMerge = mergeOwned(existing, { x: op.x ?? bd.wrote["x"], y: op.y ?? bd.wrote["y"], name: op.title, width, height }, scene.byId);
  kept.push(...frameMerge.kept);
  let frame = frameMerge.el;
  if (bd.mermaid !== op.mermaid) {
    frame = withBreakdown(frame, { ...breakdownOf(frame)!, mermaid: op.mermaid });
  }
  if (frameMerge.changed || bd.mermaid !== op.mermaid) {
    const dx = frame.x - existing.x;
    const dy = frame.y - existing.y;
    scene.put(frame, false);
    frame = scene.get(frameId)!;
    changed = true;
    // The agent moved the frame: everything inside moves with it, as a drag would.
    if (dx !== 0 || dy !== 0) {
      for (const el of scene.elements.filter((e) => e.frameId === frameId && !e.isDeleted)) scene.put({ ...el, x: el.x + dx, y: el.y + dy }, false);
    }
  }

  const wanted = new Set(children.map((c) => c.id));
  for (const c of children) {
    const current = scene.get(c.id);
    if (!current) {
      scene.put(tag(c.build(frame), op.key, c.part, Object.keys(c.fields) as Field[], scene.byId), true);
      changed = true;
      continue;
    }
    if (current.isDeleted) continue;
    const merge = mergeOwned(current, c.fields, scene.byId);
    if (merge.kept.length > 0) {
      kept.push(...merge.kept);
      if (merge.kept.some((f) => f === "rx" || f === "ry")) detachRisk = true;
    }
    if (merge.changed) {
      let el = merge.el;
      // Keep the element's structure in step with the new render (bindings, bound labels).
      const fresh = c.build(frame);
      if (fresh["startBinding"] !== undefined) el = { ...el, startBinding: fresh["startBinding"], endBinding: fresh["endBinding"] };
      if (fresh.boundElements) for (const b of fresh.boundElements) el = addBound(el, b);
      if (el.type === "text" && !el.containerId) el = { ...el, text: el["originalText"] };
      scene.put(el, false);
      changed = true;
    }
  }
  // Labels follow their containers.
  for (const c of children) {
    if (c.containerId) {
      const container = scene.get(c.containerId);
      if (container && !container.isDeleted && container.type !== "arrow") placeBoundText(scene, container, c.id);
    }
  }
  // Stale agent children: gone from the source. Removed if untouched, kept if the person edited them.
  for (const el of scene.ofKey(op.key)) {
    if (el.id === frameId || wanted.has(el.id) || el.isDeleted) continue;
    const edited = editedFields(el, scene.byId);
    if (edited.length > 0) {
      kept.push(...edited);
      continue;
    }
    scene.put({ ...el, isDeleted: true }, false);
    changed = true;
  }
  if (kept.length > 0) {
    return {
      key: op.key,
      op: "diagram",
      result: "kept",
      fields: fieldLabels(kept),
      note: `the person's edits inside the diagram were kept${changed ? "; the rest was updated" : ""}${detachRisk ? "; an arrow to a moved box may need a nudge" : ""}`,
    };
  }
  return { key: op.key, op: "diagram", result: changed ? "updated" : "unchanged" };
}

/**
 * Applies `ops` in order to `elements` (deleted ones included) and returns
 * the next scene. `diagrams` holds each diagram op's converted skeletons by
 * key (mermaid.ts), converted before the caller's transaction. Pure apart
 * from fresh random nonces.
 */
export function applyCanvasOps(elements: readonly CanvasElement[], ops: readonly CanvasOp[], diagrams: ReadonlyMap<string, readonly DiagramSkeleton[]>, now: number = Date.now()): ApplyResult {
  const scene = new Scene(elements, now);
  const anchor = rightOfContent(scene.elements);
  const outcomes = ops.map((op): CanvasOpOutcome => {
    switch (op.op) {
      case "card":
        return applyCard(scene, op, anchor);
      case "spec":
        return applySpec(scene, op, anchor);
      case "diagram": {
        const skeletons = diagrams.get(op.key);
        if (!skeletons) throw new InvalidCanvasOpError(ops.indexOf(op), op.key, "mermaid", "was not converted before apply");
        return applyDiagram(scene, op, skeletons, anchor);
      }
      case "connect":
        return applyConnect(scene, op);
      case "remove":
        return applyRemove(scene, op);
    }
  });
  return { elements: assignMissingIndices(scene.elements), outcomes, touched: [...scene.touched] };
}
