// Boards in the store (add-live-canvas, design.md decisions 1, 6, 8).
//
//   canvas   node_type 'canvas', source_system 'canvas' whoever writes it
//            (the writing run, agent or human, is in ingest_run_id), so a
//            board's identity never depends on who created it
//            external_id 'meeting:<recorder uuid>' — one board per meeting —
//            or 'scratch' when no meeting exists
//            title 'Board · <meeting title>' / 'Scratch board'
//            content = the board summary's markdown (summary.ts), written
//            only when it changes: revisions record content, never a drag
//            metadata { meeting_id?, occurred_at? }
//            one `about` edge canvas -> meeting
//   canvas_scenes  the Excalidraw elements and a version that increases on
//            every write; a trigger announces each write on the
//            'canvas_scene' channel (migration 0012)
//
// Every scene write runs in one transaction: lock the scene row, compute
// the next elements in TypeScript, write them with version + 1, and write
// the summary when it differs. Creating a board takes an advisory lock on
// its external id, so two first writes make one board.
//
// Resolution (both MCP tools and the web's canvasOpen): `canvasId`, else
// `meetingId` (recorder uuid or node id), else the latest recorder meeting
// by occurred_at — the default brain_transcript uses — else scratch. Reads
// never create.
//
// Saving the person's edits merges per element exactly as Excalidraw does:
// an incoming element replaces the stored one only when its version is
// greater, or equal with a smaller versionNonce. Elements the client did
// not send are kept.

import type { Database } from "@breakdown/db";
import { sql } from "drizzle-orm";
import { unsafeBuildUpsertEdgesQuery, unsafePrepareEdges, unsafeWrapEdgeWriteError } from "../edges.js";
import { InvalidCanvasRequestError, NodeUpsertFailedError } from "../errors.js";
import { closeIngestRun, openIngestRun, type IngestRunHandle } from "../ingest-runs.js";
import { resolveRecorderMeeting } from "../meeting-context.js";
import {
  DEFAULT_MAX_CONTENT_LENGTH,
  DEFAULT_MAX_METADATA_LENGTH,
  DEFAULT_MAX_TITLE_LENGTH,
  unsafeBuildUpsertNodesQuery,
  unsafePrepareNodes,
  unsafeWrapNodeWriteError,
  type UpsertNodeRow,
} from "../nodes.js";
import { ABOUT_EDGE_TYPE } from "../work-context.js";
import type { CanvasElement } from "./elements.js";
import { convertMermaid, type DiagramSkeleton } from "./mermaid.js";
import { applyCanvasOps, validateCanvasOps, type CanvasOpOutcome } from "./ops.js";
import { summarizeScene, summaryMarkdown, type CanvasSummary } from "./summary.js";

export const CANVAS_NODE_TYPE = "canvas";
export const CANVAS_SOURCE_SYSTEM = "canvas";
export const SCRATCH_CANVAS_EXTERNAL_ID = "scratch";
export const MAX_SCENE_ELEMENTS = 10_000;
export const MAX_SCENE_BYTES = 8_000_000;
/** Where the web client serves boards (vite.config.ts pins the port). */
export const CANVAS_WEB_ORIGIN = "http://localhost:5310";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUMAN_SOURCE_SYSTEM = "human";

export interface CanvasTarget {
  /** A canvas node id. */
  canvasId?: string;
  /** A recorder meeting: its uuid or its node id. */
  meetingId?: string;
}

export interface CanvasStoreOptions {
  /** Test seam: the source system boards are written under. Default `canvas`. */
  canvasSourceSystem?: string;
  /** Test seam: where "latest meeting" looks. Default `recorder`. */
  recorderSourceSystem?: string;
  /** Test seam: the run source system for the web's writes (board creation, hand-edit summaries). Default `human`. */
  humanSourceSystem?: string;
}

export interface CanvasInfo {
  /** Null when the board does not exist yet. */
  id: string | null;
  externalId: string;
  title: string;
  meetingId: string | null;
  url: string | null;
}

interface Resolved {
  info: CanvasInfo;
  meetingOccurredAt: string | null;
}

export function canvasUrl(id: string): string {
  return `${CANVAS_WEB_ORIGIN}/canvas?canvas=${id}`;
}

async function findCanvasId(db: Pick<Database, "execute">, sourceSystem: string, externalId: string): Promise<{ id: string; title: string; metadata: Record<string, unknown> } | null> {
  const found = await db.execute<{ id: string; title: string; metadata: Record<string, unknown> }>(sql`
    SELECT r.id, r.title, r.metadata FROM resolved_nodes r
    WHERE r.id = (
      SELECT coalesce(n.merged_into, n.id) FROM nodes n
      WHERE n.source_system = ${sourceSystem} AND n.external_id = ${externalId}
    )
  `);
  return found.rows[0] ?? null;
}

async function resolveTarget(db: Database, target: CanvasTarget, options: CanvasStoreOptions): Promise<Resolved> {
  const source = options.canvasSourceSystem ?? CANVAS_SOURCE_SYSTEM;
  if (target.canvasId !== undefined) {
    const id = target.canvasId.trim();
    if (!UUID_RE.test(id)) throw new InvalidCanvasRequestError("canvasId", target.canvasId, "must be a node id (uuid)");
    const found = await db.execute<{ id: string; node_type: string; external_id: string; title: string; metadata: Record<string, unknown> }>(sql`
      SELECT r.id, r.node_type, r.external_id, r.title, r.metadata
      FROM nodes n JOIN resolved_nodes r ON r.id = coalesce(n.merged_into, n.id)
      WHERE n.id = ${id}::uuid
    `);
    const row = found.rows[0];
    if (!row) throw new InvalidCanvasRequestError("canvasId", target.canvasId, "names no node");
    if (row.node_type !== CANVAS_NODE_TYPE) throw new InvalidCanvasRequestError("canvasId", target.canvasId, `names a ${JSON.stringify(row.node_type)} node, not a canvas`);
    const meetingId = typeof row.metadata["meeting_id"] === "string" ? row.metadata["meeting_id"] : null;
    return { info: { id: row.id, externalId: row.external_id, title: row.title, meetingId, url: canvasUrl(row.id) }, meetingOccurredAt: null };
  }

  let meeting: { id: string; title: string; recorderId: string; occurredAt: string | null } | null = null;
  if (target.meetingId !== undefined) {
    const found = await resolveRecorderMeeting(db, target.meetingId, options.recorderSourceSystem === undefined ? {} : { recorderSourceSystem: options.recorderSourceSystem });
    if (!found) throw new InvalidCanvasRequestError("meetingId", target.meetingId, "names no stored meeting");
    const meta = await db.execute<{ occurred_at: string | null }>(sql`SELECT metadata->>'occurred_at' AS occurred_at FROM nodes WHERE id = ${found.id}::uuid`);
    meeting = { ...found, occurredAt: meta.rows[0]?.occurred_at ?? null };
  } else {
    const latest = await db.execute<{ id: string; title: string; external_id: string; occurred_at: string | null }>(sql`
      SELECT id, title, external_id, metadata->>'occurred_at' AS occurred_at
      FROM resolved_nodes
      WHERE node_type = 'meeting' AND source_system = ${options.recorderSourceSystem ?? "recorder"}
      ORDER BY metadata->>'occurred_at' DESC NULLS LAST, id DESC
      LIMIT 1
    `);
    const row = latest.rows[0];
    if (row) {
      const match = /^meeting:([0-9a-f-]{36})$/i.exec(row.external_id);
      meeting = { id: row.id, title: row.title, recorderId: match ? match[1]!.toLowerCase() : row.id, occurredAt: row.occurred_at };
    }
  }

  const externalId = meeting ? `meeting:${meeting.recorderId}` : SCRATCH_CANVAS_EXTERNAL_ID;
  const title = (meeting ? `Board · ${meeting.title}` : "Scratch board").slice(0, DEFAULT_MAX_TITLE_LENGTH);
  const existing = await findCanvasId(db, source, externalId);
  return {
    info: { id: existing?.id ?? null, externalId, title: existing?.title ?? title, meetingId: meeting?.id ?? null, url: existing ? canvasUrl(existing.id) : null },
    meetingOccurredAt: meeting?.occurredAt ?? null,
  };
}

export interface CanvasRead {
  exists: boolean;
  canvas: CanvasInfo;
  version: number;
  elements: CanvasElement[];
}

/** The board a target names, or an empty one with `exists: false`. Never writes. */
export async function readCanvas(db: Database, target: CanvasTarget = {}, options: CanvasStoreOptions = {}): Promise<CanvasRead> {
  const { info } = await resolveTarget(db, target, options);
  if (info.id === null) return { exists: false, canvas: info, version: 0, elements: [] };
  const scene = await db.execute<{ elements: CanvasElement[]; version: string | number }>(sql`SELECT elements, version FROM canvas_scenes WHERE node_id = ${info.id}::uuid`);
  const row = scene.rows[0];
  return { exists: true, canvas: info, version: Number(row?.version ?? 0), elements: row?.elements ?? [] };
}

export interface CanvasSummaryRead {
  exists: boolean;
  canvas: CanvasInfo;
  version: number;
  summary: CanvasSummary;
}

export async function readCanvasSummary(db: Database, target: CanvasTarget = {}, options: CanvasStoreOptions = {}): Promise<CanvasSummaryRead> {
  const read = await readCanvas(db, target, options);
  return { exists: read.exists, canvas: read.canvas, version: read.version, summary: summarizeScene(read.elements) };
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Finds or creates the board inside `tx`, under the advisory lock on its external id. */
async function ensureCanvas(tx: Tx, run: IngestRunHandle, resolved: Resolved, options: CanvasStoreOptions): Promise<{ id: string; created: boolean }> {
  const source = options.canvasSourceSystem ?? CANVAS_SOURCE_SYSTEM;
  if (resolved.info.id !== null) return { id: resolved.info.id, created: false };
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`canvas:${source}:${resolved.info.externalId}`}))`);
  const again = await findCanvasId(tx, source, resolved.info.externalId);
  if (again) return { id: again.id, created: false };

  const metadata: Record<string, unknown> = {};
  if (resolved.info.meetingId) metadata["meeting_id"] = resolved.info.meetingId;
  if (resolved.meetingOccurredAt) metadata["occurred_at"] = resolved.meetingOccurredAt;
  const prepared = unsafePrepareNodes(
    [{ nodeType: CANVAS_NODE_TYPE, sourceSystem: source, externalId: resolved.info.externalId, title: resolved.info.title, content: `# ${resolved.info.title}\n`, metadata }],
    DEFAULT_MAX_CONTENT_LENGTH,
    DEFAULT_MAX_METADATA_LENGTH,
    DEFAULT_MAX_TITLE_LENGTH,
  );
  let rows: { rows: UpsertNodeRow[] };
  try {
    rows = await tx.execute<UpsertNodeRow>(unsafeBuildUpsertNodesQuery(prepared, run.id));
  } catch (err) {
    throw unsafeWrapNodeWriteError(err, prepared);
  }
  const node = rows.rows[0];
  if (!node) throw new NodeUpsertFailedError(`canvas: upsert returned no row for ${resolved.info.externalId}`, 0, 0);
  if (resolved.info.meetingId) {
    const edges = unsafePrepareEdges([{ srcId: node.id, dstId: resolved.info.meetingId, edgeType: ABOUT_EDGE_TYPE, sourceSystem: source }]);
    try {
      await tx.execute(unsafeBuildUpsertEdgesQuery(edges, run.id));
    } catch (err) {
      throw unsafeWrapEdgeWriteError(err, edges);
    }
  }
  await tx.execute(sql`INSERT INTO canvas_scenes (node_id) VALUES (${node.id}::uuid) ON CONFLICT (node_id) DO NOTHING`);
  return { id: node.id, created: true };
}

/** Writes the elements (version + 1) and, when it changed and a run is given, the summary. Inside `tx`, scene row already locked. */
async function writeScene(tx: Tx, run: IngestRunHandle | null, canvasId: string, elements: CanvasElement[]): Promise<{ version: number; summaryChanged: boolean }> {
  const updated = await tx.execute<{ version: string | number }>(sql`
    UPDATE canvas_scenes SET elements = ${JSON.stringify(elements)}::jsonb, version = version + 1, updated_at = now()
    WHERE node_id = ${canvasId}::uuid
    RETURNING version
  `);
  const version = Number(updated.rows[0]?.version ?? 0);
  const node = await tx.execute<{ node_type: string; source_system: string; external_id: string; title: string; content: string; metadata: Record<string, unknown> }>(sql`
    SELECT node_type, source_system, external_id, title, content, metadata FROM nodes WHERE id = ${canvasId}::uuid
  `);
  const row = node.rows[0];
  if (!row) return { version, summaryChanged: false };
  const content = summaryMarkdown(row.title, summarizeScene(elements), DEFAULT_MAX_CONTENT_LENGTH);
  if (content === row.content) return { version, summaryChanged: false };
  if (run === null) return { version, summaryChanged: true };
  const prepared = unsafePrepareNodes(
    [{ nodeType: row.node_type, sourceSystem: row.source_system, externalId: row.external_id, title: row.title, content, metadata: row.metadata }],
    DEFAULT_MAX_CONTENT_LENGTH,
    DEFAULT_MAX_METADATA_LENGTH,
    DEFAULT_MAX_TITLE_LENGTH,
  );
  try {
    await tx.execute(unsafeBuildUpsertNodesQuery(prepared, run.id));
  } catch (err) {
    throw unsafeWrapNodeWriteError(err, prepared);
  }
  return { version, summaryChanged: true };
}

async function lockScene(tx: Tx, canvasId: string): Promise<CanvasElement[]> {
  const locked = await tx.execute<{ elements: CanvasElement[] }>(sql`SELECT elements FROM canvas_scenes WHERE node_id = ${canvasId}::uuid FOR UPDATE`);
  const row = locked.rows[0];
  if (row) return row.elements;
  // A canvas node without a scene row (written by hand, say): give it one.
  await tx.execute(sql`INSERT INTO canvas_scenes (node_id) VALUES (${canvasId}::uuid) ON CONFLICT (node_id) DO NOTHING`);
  const again = await tx.execute<{ elements: CanvasElement[] }>(sql`SELECT elements FROM canvas_scenes WHERE node_id = ${canvasId}::uuid FOR UPDATE`);
  return again.rows[0]?.elements ?? [];
}

export interface ApplyCanvasResult {
  canvas: CanvasInfo & { id: string; url: string };
  created: boolean;
  version: number;
  outcomes: CanvasOpOutcome[];
}

/**
 * Validates `ops`, converts any diagrams, then applies the batch to the
 * board `target` names (creating it if needed) in one transaction. Nothing
 * is stored when validation or a conversion fails.
 */
export async function applyCanvasOpsToBoard(db: Database, run: IngestRunHandle, target: CanvasTarget, ops: unknown, options: CanvasStoreOptions = {}): Promise<ApplyCanvasResult> {
  const valid = validateCanvasOps(ops);
  const diagrams = new Map<string, DiagramSkeleton[]>();
  for (const [i, op] of valid.entries()) {
    if (op.op === "diagram") diagrams.set(op.key, await convertMermaid(op.mermaid, i, op.key));
  }
  const resolved = await resolveTarget(db, target, options);
  return db.transaction(async (tx) => {
    const { id, created } = await ensureCanvas(tx, run, resolved, options);
    const current = await lockScene(tx, id);
    const applied = applyCanvasOps(current, valid, diagrams);
    const { version } = await writeScene(tx, run, id, applied.elements);
    return { canvas: { ...resolved.info, id, url: canvasUrl(id) }, created, version, outcomes: applied.outcomes };
  });
}

/** Opens (creating under a human run when missing) the board a target names: what the web's /canvas does. */
export async function openCanvas(db: Database, target: CanvasTarget = {}, options: CanvasStoreOptions = {}): Promise<CanvasRead> {
  const resolved = await resolveTarget(db, target, options);
  if (resolved.info.id === null) {
    const run = await openIngestRun(db, options.humanSourceSystem ?? HUMAN_SOURCE_SYSTEM, { actor: "web" });
    try {
      await db.transaction((tx) => ensureCanvas(tx, run, resolved, options));
    } finally {
      await closeIngestRun(db, run);
    }
  }
  const id = resolved.info.id ?? (await findCanvasId(db, options.canvasSourceSystem ?? CANVAS_SOURCE_SYSTEM, resolved.info.externalId))!.id;
  return readCanvas(db, { canvasId: id }, options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks a scene sent by a browser: shape only, the person's content is stored as sent. */
export function validateSceneElements(input: unknown): CanvasElement[] {
  if (!Array.isArray(input)) throw new InvalidCanvasRequestError("elements", typeof input, "must be an array");
  if (input.length > MAX_SCENE_ELEMENTS) throw new InvalidCanvasRequestError("elements", input.length, `must hold at most ${MAX_SCENE_ELEMENTS} elements`);
  const bytes = JSON.stringify(input).length;
  if (bytes > MAX_SCENE_BYTES) throw new InvalidCanvasRequestError("elements", bytes, `must be at most ${MAX_SCENE_BYTES} bytes as JSON`);
  input.forEach((el, i) => {
    if (!isRecord(el)) throw new InvalidCanvasRequestError(`elements[${i}]`, el, "must be an object");
    if (typeof el["id"] !== "string" || el["id"].length === 0 || el["id"].length > 200) throw new InvalidCanvasRequestError(`elements[${i}].id`, el["id"], "must be a string of 1-200 characters");
    if (typeof el["type"] !== "string" || el["type"].length === 0 || el["type"].length > 50) throw new InvalidCanvasRequestError(`elements[${i}].type`, el["type"], "must be a string");
    if (!Number.isInteger(el["version"])) throw new InvalidCanvasRequestError(`elements[${i}].version`, el["version"], "must be an integer");
    if (typeof el["versionNonce"] !== "number") throw new InvalidCanvasRequestError(`elements[${i}].versionNonce`, el["versionNonce"], "must be a number");
  });
  return input as CanvasElement[];
}

/** Excalidraw's per-element merge (module header), ordered by fractional index; elements without one keep their order at the end. */
export function reconcileScene(stored: readonly CanvasElement[], incoming: readonly CanvasElement[]): CanvasElement[] {
  const merged = new Map(stored.map((e) => [e.id, e]));
  for (const inc of incoming) {
    const cur = merged.get(inc.id);
    if (!cur || inc.version > cur.version || (inc.version === cur.version && inc.versionNonce < cur.versionNonce)) merged.set(inc.id, inc);
  }
  const all = [...merged.values()];
  const indexed = all.filter((e) => typeof e.index === "string").sort((a, b) => (a.index! < b.index! ? -1 : a.index! > b.index! ? 1 : 0));
  return [...indexed, ...all.filter((e) => typeof e.index !== "string")];
}

export interface SaveCanvasResult {
  version: number;
  summaryChanged: boolean;
}

/**
 * Merges a browser's scene into the stored one (module header) and writes
 * it. The summary is written under a human ingest run, opened only when a
 * dry merge shows the summary will change, so a drag opens no run. The
 * run's actor is `write.actor` when a client token admitted the save
 * (tailnet-hosting decision 4), else "web"; a trailing option, never
 * browser input, like human-writes.ts `HumanWriteOptions`.
 */
export async function saveCanvasScene(
  db: Database,
  canvasId: string,
  elements: unknown,
  options: CanvasStoreOptions = {},
  write: { actor?: string } = {},
): Promise<SaveCanvasResult> {
  const incoming = validateSceneElements(elements);
  const read = await readCanvas(db, { canvasId }, options);
  const dry = reconcileScene(read.elements, incoming);
  const node = await db.execute<{ title: string; content: string }>(sql`SELECT title, content FROM nodes WHERE id = ${read.canvas.id}::uuid`);
  const willChange = node.rows[0] !== undefined && summaryMarkdown(node.rows[0].title, summarizeScene(dry), DEFAULT_MAX_CONTENT_LENGTH) !== node.rows[0].content;
  const run = willChange ? await openIngestRun(db, options.humanSourceSystem ?? HUMAN_SOURCE_SYSTEM, { actor: write.actor ?? "web" }) : null;
  try {
    return await db.transaction(async (tx) => {
      const current = await lockScene(tx, read.canvas.id!);
      return writeScene(tx, run, read.canvas.id!, reconcileScene(current, incoming));
    });
  } finally {
    if (run) await closeIngestRun(db, run);
  }
}
