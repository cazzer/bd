// Caller tests for the canvas procedures (add-live-canvas). Real database,
// rows under per-suite source systems; the LISTEN connection is replaced by
// a bare emitter, so a test drives the signal itself, plus one test against
// the real createCanvasLive to prove the trigger reaches it.

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyCanvasOpsToBoard, closeIngestRun, openIngestRun, writeRecorderBatch } from "@breakdown/core";
import { createDb, createPool, edges, ingestRuns, nodes, resolveDatabaseUrl, type Database } from "@breakdown/db";
import { eq, inArray } from "drizzle-orm";
import { CANVAS_SCENE_EVENT, createCanvasLive, type CanvasLive } from "../canvas-live.js";
import type { Context } from "../context.js";
import { appRouter } from "../router.js";
import { createCallerFactory } from "../trpc.js";

const createCaller = createCallerFactory(appRouter);
let pool: ReturnType<typeof createPool>;
let db: Database;
const suffix = randomUUID().replace(/-/g, "");
const scope = { canvasSourceSystem: `web-canvas-${suffix}`, recorderSourceSystem: `web-rec-${suffix}`, humanSourceSystem: `web-human-${suffix}` };
const AGENT = `web-agent-${suffix}`;

beforeAll(() => {
  pool = createPool(resolveDatabaseUrl());
  db = createDb(pool);
});

afterAll(async () => {
  for (const src of [scope.canvasSourceSystem, scope.recorderSourceSystem]) {
    await db.delete(edges).where(eq(edges.sourceSystem, src));
    await db.delete(nodes).where(eq(nodes.sourceSystem, src));
  }
  await db.delete(ingestRuns).where(inArray(ingestRuns.sourceSystem, [scope.recorderSourceSystem, scope.humanSourceSystem, AGENT]));
  await pool.end();
});

function fakeLive(): CanvasLive {
  return { events: new EventEmitter(), start: async () => {}, stop: async () => {} };
}

async function meeting(occurredAt: string) {
  const id = randomUUID();
  return writeRecorderBatch(db, { meeting: { id, mode: "solo", status: "recording", occurred_at: occurredAt }, utterances: [] }, { sourceSystem: scope.recorderSourceSystem });
}

async function agentCard(canvasId: string, key: string, title: string) {
  const run = await openIngestRun(db, AGENT);
  try {
    return await applyCanvasOpsToBoard(db, run, { canvasId }, [{ op: "card", key, title }], scope);
  } finally {
    await closeIngestRun(db, run);
  }
}

describe("canvas procedures", () => {
  it("opens the latest meeting's board, streams agent writes, and saves the person's edits", async () => {
    const m = await meeting("2097-01-01T10:00:00Z");
    const live = fakeLive();
    const abort = new AbortController();
    const caller = createCaller({ db, canvasLive: live, canvasScope: scope } satisfies Context, { signal: abort.signal });

    const opened = await caller.canvasOpen({});
    expect(opened.exists).toBe(true);
    expect(opened.canvas.meetingId).toBe(m.meetingId);
    const canvasId = opened.canvas.id!;

    const iterator = (await caller.canvasEvents({ canvasId }))[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({ canvasId, version: opened.version, elements: [] });

    const out = await agentCard(canvasId, "auth-flow", "Login flow");
    const pending = iterator.next();
    live.events.emit(CANVAS_SCENE_EVENT, { id: randomUUID(), version: 99 }); // another board: ignored
    live.events.emit(CANVAS_SCENE_EVENT, { id: canvasId, version: out.version });
    const second = await pending;
    expect(second.value.version).toBe(out.version);
    expect(second.value.elements.map((e: { id: string }) => e.id)).toContain("bd:auth-flow");

    const edited = second.value.elements.map((e: { id: string; version: number }) => (e.id === "bd:auth-flow" ? { ...e, x: 4242, version: e.version + 1 } : e));
    const saved = await caller.canvasSave({ canvasId, elements: edited });
    expect(saved.version).toBe(out.version + 1);

    const ended = iterator.next();
    abort.abort();
    expect((await ended).done).toBe(true);
  });

  it("refuses saves read-only and subscriptions without a live connection", async () => {
    const m = await meeting("2098-01-01T10:00:00Z");
    void m;
    const opened = await createCaller({ db, canvasScope: scope }).canvasOpen({});
    await expect(createCaller({ db, canvasScope: scope, readOnly: true }).canvasSave({ canvasId: opened.canvas.id!, elements: [] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      (async () => {
        const it = (await createCaller({ db, canvasScope: scope }).canvasEvents({ canvasId: opened.canvas.id! }))[Symbol.asyncIterator]();
        await it.next();
      })(),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("createCanvasLive hears a scene write from another connection", async () => {
    const m = await meeting("2099-01-01T10:00:00Z");
    void m;
    const live = createCanvasLive({ pool, log: () => {} });
    await live.start();
    try {
      const opened = await createCaller({ db, canvasScope: scope }).canvasOpen({});
      const heard = new Promise<{ id: string; version: number }>((resolve) => {
        live.events.on(CANVAS_SCENE_EVENT, (sig: { id: string; version: number }) => {
          if (sig.id === opened.canvas.id) resolve(sig);
        });
      });
      const out = await agentCard(opened.canvas.id!, "a", "A");
      expect(await heard).toEqual({ id: opened.canvas.id, version: out.version });
    } finally {
      await live.stop();
    }
  });
});
