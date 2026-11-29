// Live canvas procedures (add-live-canvas, design.md decision 6):
//
//   canvasOpen    resolve a board — the id given, else the latest recorder
//                 meeting's (created under a human run if missing), else
//                 scratch — and return its scene
//   canvasEvents  subscription: the scene now, then again after every write
//                 to it from any process (canvas-live.ts)
//   canvasSave    the person's edits, merged per element by version
//                 (saveCanvasScene); refused when read-only
//
// Thin over @breakdown/core's canvas store. The subscription ends on the
// request's own signal or the server-wide shutdown signal, as boardEvents
// does.

import { on } from "node:events";
import { openCanvas, readCanvas, saveCanvasScene, type CanvasElement, type CanvasInfo } from "@breakdown/core";
import { z } from "zod";
import { CANVAS_SCENE_EVENT, type CanvasLive, type CanvasSceneSignal } from "../canvas-live.js";
import { mapCoreError } from "../errors.js";
import { humanProcedure, router, TRPCError } from "../trpc.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidField = z.string().regex(UUID_RE, "must be a valid uuid");

export interface CanvasSceneEvent {
  canvasId: string;
  version: number;
  elements: CanvasElement[];
}

export interface CanvasOpenResult {
  canvas: CanvasInfo;
  exists: boolean;
  version: number;
  elements: CanvasElement[];
}

function requireLive(live: CanvasLive | undefined): CanvasLive {
  if (!live) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Live canvas updates are not running on this server." });
  return live;
}

export const canvasRouter = router({
  canvasOpen: humanProcedure.input(z.object({ canvasId: uuidField.optional() })).query(async ({ ctx, input }): Promise<CanvasOpenResult> => {
    try {
      const target = input.canvasId ? { canvasId: input.canvasId } : {};
      const read = ctx.readOnly ? await readCanvas(ctx.db, target, ctx.canvasScope ?? {}) : await openCanvas(ctx.db, target, ctx.canvasScope ?? {});
      return { canvas: read.canvas, exists: read.exists, version: read.version, elements: read.elements };
    } catch (err) {
      throw mapCoreError("canvasOpen", err);
    }
  }),

  canvasEvents: humanProcedure.input(z.object({ canvasId: uuidField })).subscription(async function* (opts): AsyncGenerator<CanvasSceneEvent> {
    const live = requireLive(opts.ctx.canvasLive);
    const signals = [opts.signal, opts.ctx.shutdownSignal].filter((s): s is AbortSignal => s !== undefined);
    const signal = AbortSignal.any(signals);
    if (signal.aborted) return;
    // Listen before the first read, so a write landing during it is not missed.
    const signalsIn = on(live.events, CANVAS_SCENE_EVENT, { signal });
    const read = async () => readCanvas(opts.ctx.db, { canvasId: opts.input.canvasId }, opts.ctx.canvasScope ?? {});
    let last = -1;
    try {
      const first = await read();
      last = first.version;
      yield { canvasId: opts.input.canvasId, version: first.version, elements: first.elements };
      for await (const [raw] of signalsIn) {
        const sig = raw as CanvasSceneSignal;
        if (sig.id !== null && (sig.id !== opts.input.canvasId || sig.version <= last)) continue;
        const next = await read();
        if (next.version === last && sig.id !== null) continue;
        last = next.version;
        yield { canvasId: opts.input.canvasId, version: next.version, elements: next.elements };
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      throw mapCoreError("canvasEvents", err);
    }
  }),

  canvasSave: humanProcedure
    .input(z.object({ canvasId: uuidField, elements: z.array(z.record(z.string(), z.unknown())) }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.readOnly) throw new TRPCError({ code: "FORBIDDEN", message: "The server is read-only (BRAIN_READ_ONLY); board edits are not saved." });
      try {
        return await saveCanvasScene(ctx.db, input.canvasId, input.elements, ctx.canvasScope ?? {}, { actor: ctx.client ?? undefined });
      } catch (err) {
        throw mapCoreError("canvasSave", err);
      }
    }),
});
