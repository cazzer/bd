// Scene-change signal for live boards (add-live-canvas, design.md decision
// 6). Agent ops are applied by the MCP server, a different process; the
// only thing the two share is Postgres, so the signal is Postgres too: a
// trigger on canvas_scenes runs pg_notify('canvas_scene', {id, version})
// on every write (migration 0012). This holds one dedicated connection
// LISTENing on that channel and re-emits each payload on an in-process
// emitter, which the canvasEvents subscription (routers/canvas.ts) reads —
// the board-live.ts pattern with a database-fed emitter.
//
// A dropped connection is reconnected with backoff (1 s doubling to 30 s);
// notifications sent while disconnected are lost, so on reconnect a
// `resync` event tells every subscriber to re-read its scene.

import { EventEmitter } from "node:events";

/** The slice of a node-postgres pool client this needs (a pg `Pool` satisfies `ListenPool`). */
interface PoolClient {
  on(event: "notification", listener: (msg: { channel: string; payload?: string }) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  removeAllListeners(event?: string): unknown;
  query(text: string): Promise<unknown>;
  release(destroy?: boolean): void;
}
interface ListenPool {
  connect(): Promise<PoolClient>;
}

export const CANVAS_CHANNEL = "canvas_scene";
export const CANVAS_SCENE_EVENT = "scene";

export interface CanvasSceneSignal {
  /** The canvas node id, or null for a resync (re-read everything). */
  id: string | null;
  version: number;
}

export interface CanvasLive {
  events: EventEmitter;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createCanvasLive(options: { pool: ListenPool; log?: (message: string) => void }): CanvasLive {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const log = options.log ?? ((m: string) => console.error(`[breakdown-web] ${m}`));
  let client: PoolClient | null = null;
  let stopped = false;
  let backoff = 1000;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onNotification = (msg: { channel: string; payload?: string }) => {
    if (msg.channel !== CANVAS_CHANNEL || !msg.payload) return;
    try {
      const parsed = JSON.parse(msg.payload) as { id?: unknown; version?: unknown };
      if (typeof parsed.id === "string") events.emit(CANVAS_SCENE_EVENT, { id: parsed.id, version: Number(parsed.version ?? 0) } satisfies CanvasSceneSignal);
    } catch {
      // Not ours; ignore.
    }
  };

  async function connect(isReconnect: boolean): Promise<void> {
    if (stopped) return;
    try {
      const c = await options.pool.connect();
      c.on("notification", onNotification);
      c.on("error", (err: Error) => {
        log(`canvas listener connection failed (${err.message}); reconnecting`);
        drop(c);
      });
      await c.query(`LISTEN ${CANVAS_CHANNEL}`);
      client = c;
      backoff = 1000;
      if (isReconnect) events.emit(CANVAS_SCENE_EVENT, { id: null, version: 0 } satisfies CanvasSceneSignal);
    } catch (err) {
      log(`canvas listener could not connect (${err instanceof Error ? err.message : String(err)}); retrying in ${backoff / 1000}s`);
      schedule();
    }
  }

  function drop(c: PoolClient): void {
    if (client === c) client = null;
    c.removeAllListeners("notification");
    try {
      c.release(true);
    } catch {
      // Already released.
    }
    schedule();
  }

  function schedule(): void {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void connect(true);
    }, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  }

  return {
    events,
    start: () => connect(false),
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      const c = client;
      client = null;
      if (c) {
        c.removeAllListeners("notification");
        await c.query(`UNLISTEN ${CANVAS_CHANNEL}`).catch(() => undefined);
        c.release();
      }
    },
  };
}
