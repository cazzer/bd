import { describe, expect, it } from "vitest";
import { InvalidCanvasOpError } from "../errors.js";
import { breakdownOf, type CanvasElement } from "./elements.js";
import { convertMermaid, type DiagramSkeleton } from "./mermaid.js";
import { agentId, applyCanvasOps, validateCanvasOps, type CanvasOp } from "./ops.js";
import { summarizeScene, summaryMarkdown } from "./summary.js";

const FLOW = `flowchart LR
  rec[Recorder] -->|utterances| mcp(MCP server)
  mcp --> db[(Postgres)]
  web[Web app] --> db`;

async function apply(elements: CanvasElement[], raw: unknown[]) {
  const ops = validateCanvasOps(raw);
  const diagrams = new Map<string, DiagramSkeleton[]>();
  for (const [i, op] of ops.entries()) if (op.op === "diagram") diagrams.set(op.key, await convertMermaid(op.mermaid, i, op.key));
  return applyCanvasOps(elements, ops, diagrams);
}

/** What a browser edit does: change fields and bump the version. */
function personEdit(elements: CanvasElement[], id: string, patch: Partial<CanvasElement>): CanvasElement[] {
  return elements.map((e) => (e.id === id ? { ...e, ...patch, version: e.version + 1, versionNonce: e.versionNonce + 1 } : e));
}

function get(elements: CanvasElement[], id: string): CanvasElement {
  const el = elements.find((e) => e.id === id);
  if (!el) throw new Error(`no element ${id}`);
  return el;
}

function box(e: CanvasElement) {
  return { x: e.x, y: e.y, w: e.width, h: e.height };
}

function overlap(a: ReturnType<typeof box>, b: ReturnType<typeof box>) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

const personNote: CanvasElement = {
  id: "person-note",
  type: "text",
  x: 0,
  y: 0,
  width: 200,
  height: 25,
  version: 3,
  versionNonce: 11,
  isDeleted: false,
  index: "a0",
  text: "remember the cache",
  originalText: "remember the cache",
  containerId: null,
};
const personStroke: CanvasElement = { id: "person-stroke", type: "freedraw", x: 20, y: 40, width: 120, height: 60, version: 2, versionNonce: 5, isDeleted: false, index: "a1", points: [[0, 0], [120, 60]] };

describe("validateCanvasOps", () => {
  it("accepts the five kinds and trims", () => {
    const ops = validateCanvasOps([
      { op: "card", key: "a", title: " Login ", body: "details\n", color: "green" },
      { op: "spec", key: "s", title: "Spec", markdown: "# Hi" },
      { op: "diagram", key: "d", title: "D", mermaid: "flowchart LR\n a-->b" },
      { op: "connect", key: "c", from: "a", to: "s" },
      { op: "remove", key: "old", force: true },
    ]);
    expect(ops[0]).toEqual({ op: "card", key: "a", title: "Login", body: "details", color: "green" });
    expect(ops).toHaveLength(5);
  });

  it.each([
    [[{ op: "card", key: "bad key", title: "x" }], "key"],
    [[{ op: "card", key: "a", title: "" }], "title"],
    [[{ op: "card", key: "a", title: "x", colour: "red" }], "colour"],
    [[{ op: "card", key: "a", title: "x", x: 4 }], "y"],
    [[{ op: "card", key: "a", title: "x" }, { op: "card", key: "a", title: "y" }], "key"],
    [[{ op: "connect", key: "c", from: "a", to: "a" }], "to"],
    [[{ op: "paint", key: "a" }], "op"],
    [[], "ops"],
  ])("refuses %j naming %s", (ops, field) => {
    try {
      validateCanvasOps(ops);
      throw new Error("expected a refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidCanvasOpError);
      expect((err as InvalidCanvasOpError).field).toBe(field);
    }
  });
});

describe("applyCanvasOps", () => {
  it("creates cards, a spec and a diagram without overlapping the person's drawings or each other", async () => {
    const { elements, outcomes } = await apply(
      [personNote, personStroke],
      [
        { op: "card", key: "auth-flow", title: "Sketch the login flow", body: "Magic link first, passwords later." },
        { op: "card", key: "rate-limit", title: "Rate-limit the API" },
        { op: "card", key: "audit-log", title: "Write an audit log", color: "yellow" },
        { op: "spec", key: "spec", title: "Board spec", markdown: "# Goals\n\n- live\n- editable" },
        { op: "diagram", key: "system", title: "System", mermaid: FLOW },
      ],
    );
    expect(outcomes.map((o) => o.result)).toEqual(["created", "created", "created", "created", "created"]);

    const card = get(elements, agentId("auth-flow"));
    expect(card.type).toBe("rectangle");
    const text = get(elements, `${agentId("auth-flow")}:text`);
    expect(text.containerId).toBe(card.id);
    expect(text["originalText"]).toBe("Sketch the login flow\n\nMagic link first, passwords later.");
    expect(card.boundElements).toEqual([{ id: text.id, type: "text" }]);

    expect(get(elements, agentId("spec")).type).toBe("embeddable");
    const frame = get(elements, agentId("system"));
    expect(frame.type).toBe("frame");
    expect(frame["name"]).toBe("System");
    const kids = elements.filter((e) => e.frameId === frame.id);
    expect(kids.filter((e) => e.type === "rectangle")).toHaveLength(4);
    expect(kids.filter((e) => e.type === "arrow")).toHaveLength(3);
    expect(get(elements, `${frame.id}:rec_mcp`).startBinding).toMatchObject({ elementId: `${frame.id}:rec` });

    // Top-level items (cards, spec, frame) overlap neither the person's elements nor each other.
    const tops = ["auth-flow", "rate-limit", "audit-log", "spec", "system"].map((k) => box(get(elements, agentId(k))));
    for (const t of tops) for (const p of [personNote, personStroke]) expect(overlap(t, box(p))).toBe(false);
    for (let i = 0; i < tops.length; i++) for (let j = i + 1; j < tops.length; j++) expect(overlap(tops[i]!, tops[j]!)).toBe(false);

    // Untouched, with indices after the person's.
    expect(get(elements, "person-note")).toEqual(personNote);
    expect(get(elements, "person-stroke")).toEqual(personStroke);
    for (const e of elements.filter((e) => breakdownOf(e))) expect(e.index! > "a1").toBe(true);
  });

  it("keeps a hand-edited card's text, updates a moved card's text in place", async () => {
    const first = await apply([], [
      { op: "card", key: "auth-flow", title: "Login flow" },
      { op: "card", key: "rate-limit", title: "Rate limit" },
    ]);
    let scene = personEdit(first.elements, `${agentId("auth-flow")}:text`, { originalText: "Login flow (passkeys!)", text: "Login flow (passkeys!)" });
    const moved = get(scene, agentId("rate-limit"));
    scene = personEdit(scene, moved.id, { x: moved.x + 500, y: moved.y - 300 });

    const second = await apply(scene, [
      { op: "card", key: "auth-flow", title: "Login flow v2" },
      { op: "card", key: "rate-limit", title: "Rate limit per token" },
    ]);
    expect(second.outcomes[0]).toMatchObject({ result: "kept", fields: ["text"] });
    expect(get(second.elements, `${agentId("auth-flow")}:text`)["originalText"]).toBe("Login flow (passkeys!)");
    expect(second.outcomes[1]).toMatchObject({ result: "updated" });
    const rl = get(second.elements, agentId("rate-limit"));
    expect([rl.x, rl.y]).toEqual([moved.x + 500, moved.y - 300]);
    const rlText = get(second.elements, `${agentId("rate-limit")}:text`);
    expect(rlText["originalText"]).toBe("Rate limit per token");
    expect(rlText.x).toBeGreaterThan(rl.x); // follows the moved container
    expect(rlText.version).toBeGreaterThan(get(scene, rlText.id).version);

    const third = await apply(second.elements, [{ op: "card", key: "rate-limit", title: "Rate limit per token" }]);
    expect(third.outcomes[0]).toMatchObject({ result: "unchanged" });
  });

  it("leaves an item the person deleted deleted", async () => {
    const first = await apply([], [{ op: "card", key: "a", title: "A" }]);
    const scene = personEdit(first.elements, agentId("a"), { isDeleted: true });
    const second = await apply(scene, [{ op: "card", key: "a", title: "A again" }]);
    expect(second.outcomes[0]).toMatchObject({ result: "skipped" });
    expect(get(second.elements, agentId("a")).isDeleted).toBe(true);
  });

  it("remove respects the person's edits unless forced", async () => {
    const first = await apply([], [
      { op: "card", key: "a", title: "A" },
      { op: "card", key: "b", title: "B" },
    ]);
    const scene = personEdit(first.elements, `${agentId("a")}:text`, { originalText: "A, mine" });
    const second = await apply(scene, [
      { op: "remove", key: "a" },
      { op: "remove", key: "b" },
      { op: "remove", key: "nope" },
    ]);
    expect(second.outcomes.map((o) => o.result)).toEqual(["kept", "removed", "skipped"]);
    expect(get(second.elements, agentId("a")).isDeleted).toBe(false);
    expect(get(second.elements, agentId("b")).isDeleted).toBe(true);
    const third = await apply(second.elements, [{ op: "remove", key: "a", force: true }]);
    expect(third.outcomes[0]).toMatchObject({ result: "removed" });
  });

  it("a dragged diagram still takes updates, positioned relative to its frame", async () => {
    const first = await apply([], [{ op: "diagram", key: "system", title: "System", mermaid: FLOW }]);
    const frameId = agentId("system");
    const frame = get(first.elements, frameId);
    // Excalidraw moves a frame's children with it.
    const dragged = first.elements.map((e) =>
      e.id === frameId || e.frameId === frameId ? { ...e, x: e.x + 1000, y: e.y + 400, version: e.version + 1 } : e,
    );
    const second = await apply(dragged, [{ op: "diagram", key: "system", title: "System", mermaid: `${FLOW}\n  web --> cache[Cache]` }]);
    expect(second.outcomes[0]).toMatchObject({ result: "updated" });
    const cache = get(second.elements, `${frameId}:cache`);
    const movedFrame = get(second.elements, frameId);
    expect(movedFrame.x).toBe(frame.x + 1000);
    expect(cache.frameId).toBe(frameId);
    expect(cache.x).toBeGreaterThanOrEqual(movedFrame.x);
    expect(cache.x + cache.width).toBeLessThanOrEqual(movedFrame.x + movedFrame.width);
    expect(get(second.elements, `${frameId}:cache:label`)["originalText"]).toBe("Cache");
  });

  it("keeps a relabeled diagram node, removes an untouched node the source dropped", async () => {
    const first = await apply([], [{ op: "diagram", key: "system", title: "System", mermaid: FLOW }]);
    const frameId = agentId("system");
    const scene = personEdit(first.elements, `${frameId}:mcp:label`, { originalText: "Brain server", text: "Brain server" });
    const second = await apply(scene, [{ op: "diagram", key: "system", title: "System", mermaid: "flowchart LR\n  rec[Recorder] --> mcp(MCP)\n  mcp --> db[(Postgres)]" }]);
    expect(second.outcomes[0]).toMatchObject({ result: "kept", fields: ["text"] });
    expect(get(second.elements, `${frameId}:mcp:label`)["originalText"]).toBe("Brain server");
    expect(get(second.elements, `${frameId}:web`).isDeleted).toBe(true);
    expect(get(second.elements, `${frameId}:rec_mcp:label`).isDeleted).toBe(true);
  });

  it("connects two cards with a bound arrow", async () => {
    const { elements, outcomes } = await apply([], [
      { op: "card", key: "a", title: "A" },
      { op: "card", key: "b", title: "B", x: 900, y: 0 },
      { op: "connect", key: "a-b", from: "a", to: "b", label: "blocks" },
      { op: "connect", key: "a-z", from: "a", to: "z" },
    ]);
    expect(outcomes.map((o) => o.result)).toEqual(["created", "created", "created", "skipped"]);
    const arrow = get(elements, agentId("a-b"));
    expect(arrow.startBinding).toMatchObject({ elementId: agentId("a") });
    expect(arrow.endBinding).toMatchObject({ elementId: agentId("b") });
    expect(get(elements, agentId("a")).boundElements).toContainEqual({ id: arrow.id, type: "arrow" });
  });

  it("refuses mermaid it cannot draw, naming the op", async () => {
    await expect(apply([], [{ op: "card", key: "ok", title: "fine" }, { op: "diagram", key: "broken", title: "B", mermaid: "flowchart LR\n  a --> [[[" }])).rejects.toMatchObject({
      name: "InvalidCanvasOpError",
      key: "broken",
      field: "mermaid",
    });
  });
});

describe("summarizeScene", () => {
  it("reports the person's edits and drawings", async () => {
    const first = await apply([personNote], [
      { op: "card", key: "auth-flow", title: "Login flow" },
      { op: "card", key: "rate-limit", title: "Rate limit" },
    ]);
    const scene = personEdit(first.elements, `${agentId("auth-flow")}:text`, { originalText: "Login flow (passkeys!)" });
    const arrow: CanvasElement = {
      id: "person-arrow",
      type: "arrow",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      points: [[0, 0], [10, 10]],
      startBinding: { elementId: agentId("auth-flow"), focus: 0, gap: 4 },
      endBinding: { elementId: agentId("rate-limit"), focus: 0, gap: 4 },
    };
    const summary = summarizeScene([...scene, arrow]);
    expect(summary.items.find((i) => i.key === "auth-flow")).toMatchObject({ kind: "card", text: "Login flow (passkeys!)", edited: ["text"] });
    expect(summary.items.find((i) => i.key === "rate-limit")).toMatchObject({ edited: [] });
    expect(summary.person).toContainEqual(expect.objectContaining({ id: "person-note", type: "text", text: "remember the cache" }));
    expect(summary.person).toContainEqual(expect.objectContaining({ id: "person-arrow", from: "auth-flow", to: "rate-limit" }));
    const md = summaryMarkdown("Board · Test", summary, 10_000);
    expect(md).toContain("Login flow (passkeys!)");
    expect(md).toContain("remember the cache");
  });
});
