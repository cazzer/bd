// store.ts against a real database. Boards, meetings and runs are written
// under per-suite source systems, deleted afterwards.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@breakdown/db";
import { edges, ingestRuns, nodeRevisions, nodes } from "@breakdown/db";
import { and, eq, inArray } from "drizzle-orm";
import { InvalidCanvasOpError, InvalidCanvasRequestError } from "../errors.js";
import { closeIngestRun, openIngestRun } from "../ingest-runs.js";
import { writeRecorderBatch } from "../meetings.js";
import { connectTestDb, uniqueSuffix, type TestPool } from "../test-helpers.js";
import type { CanvasElement } from "./elements.js";
import { agentId } from "./ops.js";
import { applyCanvasOpsToBoard, openCanvas, readCanvas, readCanvasSummary, reconcileScene, saveCanvasScene } from "./store.js";

let pool: TestPool;
let db: Database;
const suffix = uniqueSuffix();
const REC = `test-recorder-${suffix}`;
const CANVAS = `test-canvas-${suffix}`;
const AGENT = `test-agent-${suffix}`;
const HUMAN = `test-human-${suffix}`;
const opts = { canvasSourceSystem: CANVAS, recorderSourceSystem: REC, humanSourceSystem: HUMAN };

beforeAll(() => {
  ({ pool, db } = connectTestDb());
});

afterAll(async () => {
  for (const src of [CANVAS, REC]) {
    await db.delete(edges).where(eq(edges.sourceSystem, src));
    await db.delete(nodes).where(eq(nodes.sourceSystem, src));
  }
  await db.delete(ingestRuns).where(inArray(ingestRuns.sourceSystem, [REC, AGENT, HUMAN]));
  await pool.end();
});

async function meeting(occurredAt: string, title = "Solo brainstorm") {
  const id = randomUUID();
  const out = await writeRecorderBatch(db, { meeting: { id, title, mode: "solo", status: "recording", occurred_at: occurredAt }, utterances: [] }, { sourceSystem: REC });
  return { uuid: id, nodeId: out.meetingId };
}

async function agentApply(target: { canvasId?: string; meetingId?: string }, ops: unknown[]) {
  const run = await openIngestRun(db, AGENT, { actor: "test" });
  try {
    return await applyCanvasOpsToBoard(db, run, target, ops, opts);
  } finally {
    await closeIngestRun(db, run);
  }
}

async function revisions(nodeId: string): Promise<number> {
  const rows = await db.select().from(nodeRevisions).where(eq(nodeRevisions.nodeId, nodeId));
  return rows.length;
}

function edit(elements: CanvasElement[], id: string, patch: Partial<CanvasElement>): CanvasElement[] {
  return elements.map((e) => (e.id === id ? { ...e, ...patch, version: e.version + 1, versionNonce: 7 } : e));
}

describe("canvas store", () => {
  it("first apply creates the latest meeting's board; reads before that never create", async () => {
    const m = await meeting("2091-01-01T10:00:00Z", "Solo brainstorm A");
    const before = await readCanvas(db, {}, opts);
    expect(before).toMatchObject({ exists: false, version: 0, elements: [] });
    expect(before.canvas.meetingId).toBe(m.nodeId);

    const out = await agentApply({}, [{ op: "card", key: "auth-flow", title: "Login flow" }]);
    expect(out.created).toBe(true);
    expect(out.outcomes).toEqual([{ key: "auth-flow", op: "card", result: "created" }]);
    expect(out.canvas.url).toContain(`/canvas?canvas=${out.canvas.id}`);

    const [node] = await db.select().from(nodes).where(eq(nodes.id, out.canvas.id));
    expect(node).toMatchObject({ nodeType: "canvas", sourceSystem: CANVAS, externalId: `meeting:${m.uuid}`, title: "Board · Solo brainstorm A" });
    expect(node!.content).toContain("Login flow");
    const about = await db.select().from(edges).where(and(eq(edges.srcId, out.canvas.id), eq(edges.edgeType, "about")));
    expect(about.map((e) => e.dstId)).toEqual([m.nodeId]);

    const again = await agentApply({ meetingId: m.uuid }, [{ op: "card", key: "rate-limit", title: "Rate limit" }]);
    expect(again.created).toBe(false);
    expect(again.canvas.id).toBe(out.canvas.id);
    expect(again.version).toBeGreaterThan(out.version);
  });

  it("concurrent first applies make one board", async () => {
    const m = await meeting("2092-01-01T10:00:00Z");
    const results = await Promise.all([1, 2, 3].map((i) => agentApply({ meetingId: m.nodeId }, [{ op: "card", key: `c${i}`, title: `Card ${i}` }])));
    expect(new Set(results.map((r) => r.canvas.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const read = await readCanvas(db, { canvasId: results[0]!.canvas.id }, opts);
    expect(read.elements.filter((e) => e.type === "rectangle")).toHaveLength(3);
  });

  it("a drag writes no revision, a text edit writes one, and an agent update keeps the edit", async () => {
    const m = await meeting("2093-01-01T10:00:00Z");
    const out = await agentApply({ meetingId: m.nodeId }, [
      { op: "card", key: "auth-flow", title: "Login flow" },
      { op: "card", key: "rate-limit", title: "Rate limit" },
    ]);
    const id = out.canvas.id;
    const revs = await revisions(id);
    let scene = (await readCanvas(db, { canvasId: id }, opts)).elements;

    const rl = scene.find((e) => e.id === agentId("rate-limit"))!;
    scene = edit(scene, rl.id, { x: rl.x + 300 });
    const dragged = await saveCanvasScene(db, id, scene, opts);
    expect(dragged.summaryChanged).toBe(false);
    expect(await revisions(id)).toBe(revs);

    scene = edit(scene, `${agentId("auth-flow")}:text`, { originalText: "Login flow (passkeys)", text: "Login flow (passkeys)" });
    const typed = await saveCanvasScene(db, id, scene, opts);
    expect(typed.summaryChanged).toBe(true);
    expect(await revisions(id)).toBe(revs + 1);
    const [node] = await db.select().from(nodes).where(eq(nodes.id, id));
    expect(node!.content).toContain("Login flow (passkeys)");

    const update = await agentApply({ canvasId: id }, [
      { op: "card", key: "auth-flow", title: "Login flow, v2" },
      { op: "card", key: "rate-limit", title: "Rate limit per token" },
    ]);
    expect(update.outcomes.map((o) => o.result)).toEqual(["kept", "updated"]);
    const summary = await readCanvasSummary(db, { canvasId: id }, opts);
    expect(summary.summary.items.find((i) => i.key === "auth-flow")).toMatchObject({ text: "Login flow (passkeys)", edited: ["text"] });
    expect(summary.summary.items.find((i) => i.key === "rate-limit")).toMatchObject({ text: "Rate limit per token", x: Math.round(rl.x + 300) });
  });

  it("a stale browser save never undoes an agent write", async () => {
    const m = await meeting("2094-01-01T10:00:00Z");
    const out = await agentApply({ meetingId: m.nodeId }, [{ op: "card", key: "a", title: "A" }]);
    const stale = (await readCanvas(db, { canvasId: out.canvas.id }, opts)).elements;
    await agentApply({ canvasId: out.canvas.id }, [{ op: "card", key: "a", title: "A updated" }]);
    // The browser saves what it had (older versions) plus a new note of its own.
    const note: CanvasElement = { id: "note-1", type: "text", x: 0, y: 900, width: 50, height: 20, version: 1, versionNonce: 3, isDeleted: false, text: "hello", originalText: "hello" };
    await saveCanvasScene(db, out.canvas.id, [...stale, note], opts);
    const summary = await readCanvasSummary(db, { canvasId: out.canvas.id }, opts);
    expect(summary.summary.items[0]).toMatchObject({ key: "a", text: "A updated" });
    expect(summary.summary.person).toContainEqual(expect.objectContaining({ id: "note-1", text: "hello" }));
  });

  it("openCanvas creates the board under the web's run; bad ids and ops are refused without writing", async () => {
    const m = await meeting("2095-01-01T10:00:00Z");
    const opened = await openCanvas(db, { meetingId: m.nodeId }, opts);
    expect(opened.exists).toBe(true);
    expect(opened.canvas.meetingId).toBe(m.nodeId);
    const runs = await db.select().from(ingestRuns).where(eq(ingestRuns.sourceSystem, HUMAN));
    expect(runs.length).toBeGreaterThan(0);

    await expect(readCanvas(db, { canvasId: m.nodeId }, opts)).rejects.toBeInstanceOf(InvalidCanvasRequestError);
    await expect(readCanvas(db, { meetingId: randomUUID() }, opts)).rejects.toBeInstanceOf(InvalidCanvasRequestError);
    const id = opened.canvas.id!;
    await expect(agentApply({ canvasId: id }, [{ op: "diagram", key: "d", title: "D", mermaid: "flowchart LR\n a --> [[[" }])).rejects.toBeInstanceOf(InvalidCanvasOpError);
    expect((await readCanvas(db, { canvasId: id }, opts)).version).toBe(opened.version);
    await expect(saveCanvasScene(db, id, [{ id: "x" }], opts)).rejects.toBeInstanceOf(InvalidCanvasRequestError);
  });

  it("notifies the canvas_scene channel on every write", async () => {
    const m = await meeting("2096-01-01T10:00:00Z");
    const client = await pool.connect();
    const seen: string[] = [];
    client.on("notification", (msg) => {
      if (msg.channel === "canvas_scene" && msg.payload) seen.push(msg.payload);
    });
    await client.query("LISTEN canvas_scene");
    try {
      const out = await agentApply({ meetingId: m.nodeId }, [{ op: "card", key: "a", title: "A" }]);
      await new Promise((r) => setTimeout(r, 200));
      const mine = seen.map((p) => JSON.parse(p) as { id: string; version: number }).filter((p) => p.id === out.canvas.id);
      expect(mine.at(-1)?.version).toBe(out.version);
    } finally {
      await client.query("UNLISTEN canvas_scene");
      client.release();
    }
  });
});

describe("reconcileScene", () => {
  const el = (id: string, version: number, versionNonce: number, index: string | null = null): CanvasElement => ({ id, type: "rectangle", x: 0, y: 0, width: 1, height: 1, version, versionNonce, isDeleted: false, index });
  it("takes the higher version, then the lower nonce, keeps unsent ids, orders by index", () => {
    const stored = [el("a", 2, 50, "a1"), el("b", 3, 10, "a0"), el("c", 1, 1, "a2")];
    const incoming = [el("a", 3, 99, "a1"), el("b", 3, 20, "a0"), el("d", 1, 1, "a3")];
    const out = reconcileScene(stored, incoming);
    expect(out.map((e) => [e.id, e.version, e.versionNonce])).toEqual([
      ["b", 3, 10],
      ["a", 3, 99],
      ["c", 1, 1],
      ["d", 1, 1],
    ]);
  });
});

