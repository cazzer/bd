// Meeting transcripts (add-meeting-recorder; meeting-transcripts spec,
// design.md decisions 4, 7, 8). The contract a live recorder writes and
// every reader (brain_transcript, the whiteboard) relies on:
//
//   meeting    node_type 'meeting', source_system 'recorder',
//              external_id 'meeting:<uuid>' (uuid chosen by the recorder)
//              metadata { occurred_at, ended_at?, mode: call|solo,
//                         status: recording|ended }
//   utterance  node_type 'utterance', same source system,
//              external_id 'meeting:<uuid>/<segment key>'
//              content = the text; title = '<speaker>: <first 80 chars>'
//              metadata { speaker, stream: mic|system, occurred_at,
//                         ended_at?, final: boolean }
//              speaker is free text to the store. The recorder writes
//              'me' on mic, and on system 'speaker-<n>' (one label per
//              voice, numbered from 1 in first-heard order, stable for the
//              meeting) or 'others' when no voice label was available
//              (add-speaker-diarization). A final may carry a different
//              speaker than its partial; the upsert updates it and the title.
//              optional `uncertain` (transcript-word-confidence): up to
//              MAX_UNCERTAIN_WORDS words the engine scored low, each
//              { index, word, offset, duration, score, clip? } — index
//              among the text's whitespace-split words, offset/duration in
//              seconds within the utterance, score 0-1, clip an absolute
//              path to a short local audio file the recorder deletes after
//              7 days. Stored only when non-empty, so a final posted
//              without it clears a stored list. The content stays the
//              plain text: readers mark the words, the store never does.
//              one `child_of` edge utterance -> meeting, same source system
//
// The wire format the recorder posts (`RecorderBatch`) uses the metadata's
// own snake_case keys, so nothing is renamed between Swift and the store.
// Every batch carries its meeting, so a batch is self-contained and an
// utterance can never arrive before the node its edge points at.
//
// Two guarantees need a read before the write, done in one statement:
//   - a partial never replaces a final: an incoming `final: false`
//     utterance whose stored row is `final: true` is dropped and counted
//     `skipped` (the recorder sends serially, so this only fires on a
//     retried or duplicated batch);
//   - an ended meeting stays ended: an incoming `status: recording` for a
//     meeting stored as `ended` keeps the stored status and `ended_at`.
// The read and the write are not one transaction. One recorder writes one
// meeting, serially, so nothing races them.
//
// One ingest run per batch (actor 'recorder'), nodes and edges in one
// transaction composed from the same unsafe kit `loadGitRepoTree` uses —
// `upsertNodes` + `upsertEdges` back to back would be two transactions, and
// an utterance without its `child_of` edge is invisible to the transcript
// read. A failure closes the run with the error before rethrowing.
//
// `sourceSystem` is overridable only so tests can write and delete their
// own rows in a shared database without touching real transcripts.
//
// The transcript read (`getTranscript`) answers one meeting's utterances in
// spoken order, either the newest N or those changed after a cursor. The
// cursor is `(updated_at, id)` as text with microseconds (a JS Date would
// drop them and re-return rows). `updated_at` is the writing transaction's
// start time; because the recorder writes one batch at a time, a later
// batch always carries a later `updated_at`, so a cursor never skips a
// committed row. A second concurrent writer to one meeting could break
// that. Utterances are found through `child_of` edges into the meeting or
// any node merged into it, and each is folded to its survivor
// (`coalesce(merged_into, id)`), as lookup.ts folds endpoints.

import type { Database } from "@breakdown/db";
import { sql } from "drizzle-orm";
import {
  DEFAULT_EDGE_CHUNK_SIZE,
  unsafeBuildUpsertEdgesQuery,
  unsafePrepareEdges,
  unsafeWrapEdgeWriteError,
  type EdgeInput,
  type UpsertEdgeRow,
} from "./edges.js";
import { InvalidEventTimeError, InvalidRecorderBatchError, InvalidTranscriptQueryError } from "./errors.js";
import { normalizeOccurredAt } from "./event-time.js";
import { closeIngestRun, openIngestRun } from "./ingest-runs.js";
import {
  DEFAULT_MAX_CONTENT_LENGTH,
  DEFAULT_MAX_METADATA_LENGTH,
  DEFAULT_MAX_TITLE_LENGTH,
  DEFAULT_NODE_CHUNK_SIZE,
  unsafeBuildUpsertNodesQuery,
  unsafePrepareNodes,
  unsafeWrapNodeWriteError,
  type NodeInput,
  type UpsertNodeRow,
} from "./nodes.js";
import { chunk, sqlArray } from "./sql-helpers.js";
import { CHILD_OF_EDGE_TYPE } from "./work-items.js";

export const MEETING_NODE_TYPE = "meeting";
export const UTTERANCE_NODE_TYPE = "utterance";
export const RECORDER_SOURCE_SYSTEM = "recorder";
export const RECORDER_ACTOR = "recorder";

export const MEETING_MODES = ["call", "solo"] as const;
export const MEETING_STATUSES = ["recording", "ended"] as const;
export const UTTERANCE_STREAMS = ["mic", "system"] as const;
export type MeetingMode = (typeof MEETING_MODES)[number];
export type MeetingStatus = (typeof MEETING_STATUSES)[number];
export type UtteranceStream = (typeof UTTERANCE_STREAMS)[number];

export const MAX_RECORDER_BATCH_UTTERANCES = 500;
export const MAX_UTTERANCE_TEXT_LENGTH = 20_000;
export const MAX_SPEAKER_LENGTH = 100;
export const MAX_UNCERTAIN_WORDS = 8;
export const MAX_UNCERTAIN_WORD_LENGTH = 100;
export const MAX_CLIP_PATH_LENGTH = 1000;
const MAX_MEETING_TITLE_LENGTH = 200;
const UTTERANCE_TITLE_TEXT_CHARS = 80;
export const SEGMENT_KEY_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_TRANSCRIPT_LIMIT = 200;
export const MAX_TRANSCRIPT_LIMIT = 500;

/** The meeting half of a posted batch, in the wire format (metadata keys). */
export interface RecorderMeetingInput {
  id: string;
  title?: string;
  mode: MeetingMode;
  status: MeetingStatus;
  occurred_at: string;
  ended_at?: string | null;
}

/** One segment in a posted batch. `key` is stable for the life of the segment. */
export interface RecorderUtteranceInput {
  key: string;
  speaker: string;
  stream: UtteranceStream;
  text: string;
  occurred_at: string;
  ended_at?: string | null;
  final: boolean;
  uncertain?: UncertainWord[];
}

/** A word the engine scored low (transcript-word-confidence). */
export interface UncertainWord {
  /** Position among the text's whitespace-separated words, from 0. */
  index: number;
  word: string;
  /** Seconds from the utterance's start. */
  offset: number;
  duration: number;
  /** 0-1. */
  score: number;
  /** Absolute path of a local clip; the file expires after 7 days. */
  clip?: string;
}

export interface RecorderBatch {
  meeting: RecorderMeetingInput;
  utterances: RecorderUtteranceInput[];
}

interface NormalizedMeeting {
  id: string;
  title: string;
  mode: MeetingMode;
  status: MeetingStatus;
  occurred_at: string;
  ended_at: string | null;
}

interface NormalizedUtterance {
  key: string;
  speaker: string;
  stream: UtteranceStream;
  text: string;
  occurred_at: string;
  ended_at: string | null;
  final: boolean;
  uncertain: UncertainWord[];
}

interface NormalizedBatch {
  meeting: NormalizedMeeting;
  utterances: NormalizedUtterance[];
}

export function meetingExternalId(meetingUuid: string): string {
  return `meeting:${meetingUuid.toLowerCase()}`;
}

export function utteranceExternalId(meetingUuid: string, segmentKey: string): string {
  return `${meetingExternalId(meetingUuid)}/${segmentKey}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Canonical event time through the one event-time contract, renamed to the field it came from. */
function canonicalTime(item: string, field: string, value: unknown, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new InvalidRecorderBatchError(item, field, value, "is required");
    return null;
  }
  try {
    return normalizeOccurredAt({ occurred_at: value }, { itemLabel: item })["occurred_at"] as string;
  } catch (err) {
    if (err instanceof InvalidEventTimeError) {
      const reason = err.message.replace(/^.*?occurred_at \(got .*?\) /, "");
      throw new InvalidRecorderBatchError(item, field, value, reason);
    }
    throw err;
  }
}

function oneOf<T extends string>(item: string, field: string, value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new InvalidRecorderBatchError(item, field, value, `must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function checkEndAfterStart(item: string, start: string, end: string | null): void {
  if (end !== null && end < start) {
    throw new InvalidRecorderBatchError(item, "ended_at", end, `must not be before occurred_at (${start})`);
  }
}

function normalizeMeeting(input: unknown): NormalizedMeeting {
  const item = "meeting";
  if (!isRecord(input)) throw new InvalidRecorderBatchError(item, "(self)", input, "must be an object");
  const id = input["id"];
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    throw new InvalidRecorderBatchError(item, "id", id, "must be a uuid");
  }
  const mode = oneOf(item, "mode", input["mode"], MEETING_MODES);
  const status = oneOf(item, "status", input["status"], MEETING_STATUSES);
  const occurredAt = canonicalTime(item, "occurred_at", input["occurred_at"], true) as string;
  const endedAt = canonicalTime(item, "ended_at", input["ended_at"], false);
  if (status === "ended" && endedAt === null) {
    throw new InvalidRecorderBatchError(item, "ended_at", input["ended_at"], "is required when status is ended");
  }
  if (status === "recording" && endedAt !== null) {
    throw new InvalidRecorderBatchError(item, "ended_at", input["ended_at"], "must be absent while status is recording");
  }
  checkEndAfterStart(item, occurredAt, endedAt);
  const rawTitle = input["title"];
  if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== "string") {
    throw new InvalidRecorderBatchError(item, "title", rawTitle, "must be a string");
  }
  const trimmed = typeof rawTitle === "string" ? rawTitle.trim() : "";
  if (trimmed.length > MAX_MEETING_TITLE_LENGTH) {
    throw new InvalidRecorderBatchError(item, "title", rawTitle, `must be at most ${MAX_MEETING_TITLE_LENGTH} characters`);
  }
  const title = trimmed || `${mode === "call" ? "Call" : "Solo brainstorm"} ${occurredAt}`;
  return { id: id.toLowerCase(), title, mode, status, occurred_at: occurredAt, ended_at: endedAt };
}

function normalizeUtterance(input: unknown, index: number): NormalizedUtterance {
  const item = `utterances[${index}]`;
  if (!isRecord(input)) throw new InvalidRecorderBatchError(item, "(self)", input, "must be an object");
  const key = input["key"];
  if (typeof key !== "string" || !SEGMENT_KEY_PATTERN.test(key)) {
    throw new InvalidRecorderBatchError(item, "key", key, "must be 1 to 100 characters of letters, digits, '.', '_' or '-'");
  }
  const rawSpeaker = input["speaker"];
  const speaker = typeof rawSpeaker === "string" ? rawSpeaker.trim() : "";
  if (speaker.length === 0 || speaker.length > MAX_SPEAKER_LENGTH) {
    throw new InvalidRecorderBatchError(item, "speaker", rawSpeaker, `must be a non-empty string of at most ${MAX_SPEAKER_LENGTH} characters`);
  }
  const stream = oneOf(item, "stream", input["stream"], UTTERANCE_STREAMS);
  const text = input["text"];
  if (typeof text !== "string") throw new InvalidRecorderBatchError(item, "text", text, "must be a string");
  if (text.length > MAX_UTTERANCE_TEXT_LENGTH) {
    throw new InvalidRecorderBatchError(item, "text", `${text.slice(0, 40)}…`, `must be at most ${MAX_UTTERANCE_TEXT_LENGTH} characters`);
  }
  const final = input["final"];
  if (typeof final !== "boolean") throw new InvalidRecorderBatchError(item, "final", final, "must be a boolean");
  const occurredAt = canonicalTime(item, "occurred_at", input["occurred_at"], true) as string;
  const endedAt = canonicalTime(item, "ended_at", input["ended_at"], false);
  checkEndAfterStart(item, occurredAt, endedAt);
  const uncertain = normalizeUncertain(item, input["uncertain"]);
  return { key, speaker, stream, text: text.trim(), occurred_at: occurredAt, ended_at: endedAt, final, uncertain };
}

function normalizeUncertain(item: string, raw: unknown): UncertainWord[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InvalidRecorderBatchError(item, "uncertain", raw, "must be an array");
  if (raw.length > MAX_UNCERTAIN_WORDS) {
    throw new InvalidRecorderBatchError(item, "uncertain", `${raw.length} entries`, `must have at most ${MAX_UNCERTAIN_WORDS} entries`);
  }
  return raw.map((entry: unknown, j): UncertainWord => {
    const at = `uncertain[${j}]`;
    if (!isRecord(entry)) throw new InvalidRecorderBatchError(item, at, entry, "must be an object");
    const index = entry["index"];
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      throw new InvalidRecorderBatchError(item, `${at}.index`, index, "must be a non-negative integer");
    }
    const word = entry["word"];
    if (typeof word !== "string" || word.length === 0 || word.length > MAX_UNCERTAIN_WORD_LENGTH) {
      throw new InvalidRecorderBatchError(item, `${at}.word`, word, `must be a string of 1 to ${MAX_UNCERTAIN_WORD_LENGTH} characters`);
    }
    const seconds = (field: "offset" | "duration"): number => {
      const v = entry[field];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new InvalidRecorderBatchError(item, `${at}.${field}`, v, "must be a finite number of seconds, at least 0");
      }
      return v;
    };
    const offset = seconds("offset");
    const duration = seconds("duration");
    const score = entry["score"];
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
      throw new InvalidRecorderBatchError(item, `${at}.score`, score, "must be a number between 0 and 1");
    }
    const clip = entry["clip"];
    if (clip !== undefined && clip !== null && (typeof clip !== "string" || !clip.startsWith("/") || clip.length > MAX_CLIP_PATH_LENGTH)) {
      throw new InvalidRecorderBatchError(item, `${at}.clip`, clip, `must be an absolute path of at most ${MAX_CLIP_PATH_LENGTH} characters`);
    }
    return { index, word, offset, duration, score, ...(typeof clip === "string" ? { clip } : {}) };
  });
}

/**
 * Applies the meeting/utterance contract to a posted batch. Pure. Throws
 * `InvalidRecorderBatchError` naming `meeting` or `utterances[i]` and the
 * field; times go through `normalizeOccurredAt`.
 */
export function normalizeRecorderBatch(input: unknown): NormalizedBatch {
  if (!isRecord(input)) throw new InvalidRecorderBatchError("batch", "(self)", input, "must be an object");
  const meeting = normalizeMeeting(input["meeting"]);
  const rawUtterances = input["utterances"] ?? [];
  if (!Array.isArray(rawUtterances)) {
    throw new InvalidRecorderBatchError("batch", "utterances", rawUtterances, "must be an array");
  }
  if (rawUtterances.length > MAX_RECORDER_BATCH_UTTERANCES) {
    throw new InvalidRecorderBatchError("batch", "utterances", `${rawUtterances.length} items`, `must carry at most ${MAX_RECORDER_BATCH_UTTERANCES}`);
  }
  const utterances = rawUtterances.map((u, i) => normalizeUtterance(u, i));
  const seen = new Map<string, number>();
  utterances.forEach((u, i) => {
    const first = seen.get(u.key);
    if (first !== undefined) {
      throw new InvalidRecorderBatchError(`utterances[${i}]`, "key", u.key, `repeats utterances[${first}].key in the same batch`);
    }
    seen.set(u.key, i);
  });
  return { meeting, utterances };
}

function utteranceTitle(speaker: string, text: string): string {
  const chars = Array.from(text.replace(/\s+/g, " "));
  const head = chars.length > UTTERANCE_TITLE_TEXT_CHARS ? `${chars.slice(0, UTTERANCE_TITLE_TEXT_CHARS).join("")}…` : chars.join("");
  return `${speaker}: ${head}`;
}

export interface WriteRecorderBatchOptions {
  /** Default `recorder`. Tests only: lets a suite own and delete its rows in a shared database. */
  sourceSystem?: string;
  /**
   * The batch's ingest-run actor. Default `recorder`; a batch a client token
   * admitted names that client (`<client> via recorder`, http-server.ts), as
   * every other token-admitted write does (tailnet-hosting decision 4).
   */
  actor?: string;
}

export interface WriteRecorderBatchResult {
  /** The meeting's node id. */
  meetingId: string;
  created: number;
  updated: number;
  unchanged: number;
  /** Partials dropped because the stored segment is already final. */
  skipped: number;
  ingestRunId: string;
}

interface StoredRow extends Record<string, unknown> {
  external_id: string;
  final: string | null;
  status: string | null;
  ended_at: string | null;
}

/** Writes one recorder batch. See the module header. */
export async function writeRecorderBatch(db: Database, input: unknown, options: WriteRecorderBatchOptions = {}): Promise<WriteRecorderBatchResult> {
  const sourceSystem = options.sourceSystem ?? RECORDER_SOURCE_SYSTEM;
  const batch = normalizeRecorderBatch(input);
  const meetingExt = meetingExternalId(batch.meeting.id);

  const probeIds = [meetingExt, ...batch.utterances.filter((u) => !u.final).map((u) => utteranceExternalId(batch.meeting.id, u.key))];
  const stored = await db.execute<StoredRow>(sql`
    SELECT external_id,
           metadata->>'final' AS final,
           metadata->>'status' AS status,
           metadata->>'ended_at' AS ended_at
    FROM nodes
    WHERE source_system = ${sourceSystem}
      AND external_id = ANY(${sqlArray(probeIds, "text")})
  `);
  const storedFinal = new Set<string>();
  let storedMeeting: StoredRow | undefined;
  for (const row of stored.rows) {
    if (row.external_id === meetingExt) storedMeeting = row;
    else if (row.final === "true") storedFinal.add(row.external_id);
  }

  const meeting = { ...batch.meeting };
  if (storedMeeting?.status === "ended" && meeting.status === "recording") {
    meeting.status = "ended";
    meeting.ended_at = storedMeeting.ended_at;
  }

  const kept = batch.utterances.filter((u) => u.final || !storedFinal.has(utteranceExternalId(batch.meeting.id, u.key)));
  const skipped = batch.utterances.length - kept.length;

  const meetingMetadata: Record<string, unknown> = { occurred_at: meeting.occurred_at, mode: meeting.mode, status: meeting.status };
  if (meeting.ended_at !== null) meetingMetadata["ended_at"] = meeting.ended_at;
  const nodeInputs: NodeInput[] = [
    { nodeType: MEETING_NODE_TYPE, sourceSystem, externalId: meetingExt, title: meeting.title, content: "", metadata: meetingMetadata },
    ...kept.map((u): NodeInput => {
      const metadata: Record<string, unknown> = { speaker: u.speaker, stream: u.stream, occurred_at: u.occurred_at, final: u.final };
      if (u.ended_at !== null) metadata["ended_at"] = u.ended_at;
      if (u.uncertain.length > 0) metadata["uncertain"] = u.uncertain;
      return {
        nodeType: UTTERANCE_NODE_TYPE,
        sourceSystem,
        externalId: utteranceExternalId(batch.meeting.id, u.key),
        title: utteranceTitle(u.speaker, u.text),
        content: u.text,
        metadata,
      };
    }),
  ];
  const preparedNodes = unsafePrepareNodes(nodeInputs, DEFAULT_MAX_CONTENT_LENGTH, DEFAULT_MAX_METADATA_LENGTH, DEFAULT_MAX_TITLE_LENGTH);

  const stats = { meeting: meetingExt, utterances: batch.utterances.length, skipped };
  const run = await openIngestRun(db, sourceSystem, { actor: options.actor ?? RECORDER_ACTOR });
  try {
    const counts = await db.transaction(async (tx) => {
      const result = { created: 0, updated: 0, unchanged: 0 };
      const idByExternalId = new Map<string, string>();
      for (const rows of chunk(preparedNodes, DEFAULT_NODE_CHUNK_SIZE)) {
        let queryResult: { rows: UpsertNodeRow[] };
        try {
          queryResult = await tx.execute<UpsertNodeRow>(unsafeBuildUpsertNodesQuery(rows, run.id));
        } catch (err) {
          throw unsafeWrapNodeWriteError(err, rows);
        }
        for (const row of queryResult.rows) {
          idByExternalId.set(row.external_id, row.id);
          result[row.action] += 1;
        }
      }
      const meetingId = idByExternalId.get(meetingExt) as string;
      const edgeInputs: EdgeInput[] = kept.map((u) => ({
        srcId: idByExternalId.get(utteranceExternalId(batch.meeting.id, u.key)) as string,
        dstId: meetingId,
        edgeType: CHILD_OF_EDGE_TYPE,
        sourceSystem,
      }));
      for (const rows of chunk(unsafePrepareEdges(edgeInputs), DEFAULT_EDGE_CHUNK_SIZE)) {
        try {
          await tx.execute<UpsertEdgeRow>(unsafeBuildUpsertEdgesQuery(rows, run.id));
        } catch (err) {
          // Rethrown so the transaction rolls back the nodes above with it.
          throw unsafeWrapEdgeWriteError(err, rows);
        }
      }
      return { ...result, meetingId };
    });
    await closeIngestRun(db, run, { ...stats, created: counts.created, updated: counts.updated, unchanged: counts.unchanged });
    return { ...counts, skipped, ingestRunId: run.id };
  } catch (err) {
    await closeIngestRun(db, run, { ...stats, error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
    throw err;
  }
}

// --- Transcript read ----------------------------------------------------------

export interface TranscriptQuery {
  /** A meeting node id. Default: the meeting with the latest `occurred_at` under `sourceSystem`. */
  meetingId?: string;
  /** From a previous answer: return only utterances changed since it. */
  cursor?: string;
  /** 1 to MAX_TRANSCRIPT_LIMIT, default DEFAULT_TRANSCRIPT_LIMIT. */
  limit?: number;
  /** Which source system "latest meeting" looks in. Default `recorder`. */
  sourceSystem?: string;
}

export interface TranscriptMeeting {
  id: string;
  title: string;
  mode: string | null;
  status: string | null;
  occurred_at: string | null;
  ended_at: string | null;
}

export interface TranscriptUtterance {
  id: string;
  speaker: string | null;
  stream: string | null;
  text: string;
  occurred_at: string | null;
  ended_at: string | null;
  final: boolean;
  /** Present only when the recorder flagged words (transcript-word-confidence). */
  uncertain?: UncertainWord[];
}

export interface Transcript {
  meeting: TranscriptMeeting | null;
  /** Spoken order: `occurred_at`, then external id. */
  utterances: TranscriptUtterance[];
  /** Pass back as `cursor` to receive only what changed after this answer. */
  cursor: string;
  /** Tail: older utterances exist. Cursor: more changed rows than `limit`; call again with `cursor`. */
  hasMore: boolean;
}

interface Cursor {
  u: string;
  i: string;
}

const START_CURSOR: Cursor = { u: "1970-01-01T00:00:00.000000Z", i: "00000000-0000-0000-0000-000000000000" };
const CURSOR_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    parsed = null;
  }
  if (!isRecord(parsed) || typeof parsed["u"] !== "string" || typeof parsed["i"] !== "string" || !CURSOR_TIME_RE.test(parsed["u"]) || !UUID_RE.test(parsed["i"])) {
    throw new InvalidTranscriptQueryError("cursor", value, "is not a cursor this tool returned");
  }
  return { u: parsed["u"], i: parsed["i"] };
}

interface MeetingRow extends Record<string, unknown> {
  id: string;
  node_type: string;
  title: string;
  metadata: Record<string, unknown>;
}

interface UtteranceRow extends Record<string, unknown> {
  id: string;
  external_id: string;
  content: string;
  metadata: Record<string, unknown>;
  updated_at_text: string;
  newest_u: string;
  newest_i: string;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function compareSpoken(a: UtteranceRow, b: UtteranceRow): number {
  const ta = str(a.metadata["occurred_at"]) ?? "";
  const tb = str(b.metadata["occurred_at"]) ?? "";
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.external_id < b.external_id ? -1 : a.external_id > b.external_id ? 1 : 0;
}

function compareCursor(a: Cursor, b: Cursor): number {
  if (a.u !== b.u) return a.u < b.u ? -1 : 1;
  return a.i < b.i ? -1 : a.i > b.i ? 1 : 0;
}

/** One meeting's utterances, newest N or changed since a cursor. See the module header. */
export async function getTranscript(db: Database, query: TranscriptQuery = {}): Promise<Transcript> {
  const limit = query.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TRANSCRIPT_LIMIT) {
    throw new InvalidTranscriptQueryError("limit", query.limit, `must be an integer from 1 to ${MAX_TRANSCRIPT_LIMIT}`);
  }
  const since = query.cursor === undefined ? null : decodeCursor(query.cursor);
  const sourceSystem = query.sourceSystem ?? RECORDER_SOURCE_SYSTEM;

  let meetingRow: MeetingRow | undefined;
  if (query.meetingId !== undefined) {
    if (!UUID_RE.test(query.meetingId)) {
      throw new InvalidTranscriptQueryError("meetingId", query.meetingId, "must be a node id (uuid)");
    }
    const found = await db.execute<MeetingRow>(sql`
      SELECT r.id, r.node_type, r.title, r.metadata
      FROM nodes n
      JOIN resolved_nodes r ON r.id = coalesce(n.merged_into, n.id)
      WHERE n.id = ${query.meetingId}
    `);
    meetingRow = found.rows[0];
    if (meetingRow === undefined) {
      throw new InvalidTranscriptQueryError("meetingId", query.meetingId, "names no node");
    }
    if (meetingRow.node_type !== MEETING_NODE_TYPE) {
      throw new InvalidTranscriptQueryError("meetingId", query.meetingId, `names a ${JSON.stringify(meetingRow.node_type)} node, not a meeting`);
    }
  } else {
    const latest = await db.execute<MeetingRow>(sql`
      SELECT id, node_type, title, metadata
      FROM resolved_nodes
      WHERE node_type = ${MEETING_NODE_TYPE} AND source_system = ${sourceSystem}
      ORDER BY metadata->>'occurred_at' DESC NULLS LAST, id DESC
      LIMIT 1
    `);
    meetingRow = latest.rows[0];
  }

  if (meetingRow === undefined) {
    return { meeting: null, utterances: [], cursor: encodeCursor(since ?? START_CURSOR), hasMore: false };
  }

  const meetingId = meetingRow.id;
  const filter = since === null ? sql`` : sql`AND (r.updated_at, r.id) > (${since.u}::timestamptz, ${since.i}::uuid)`;
  const order = since === null
    ? sql`ORDER BY r.metadata->>'occurred_at' DESC, r.external_id DESC`
    : sql`ORDER BY r.updated_at ASC, r.id ASC`;
  const result = await db.execute<UtteranceRow>(sql`
    WITH kids AS (
      SELECT DISTINCT coalesce(s.merged_into, s.id) AS id
      FROM edges e
      JOIN nodes s ON s.id = e.src_id
      WHERE e.edge_type = ${CHILD_OF_EDGE_TYPE}
        AND e.dst_id IN (SELECT n.id FROM nodes n WHERE n.id = ${meetingId} OR n.merged_into = ${meetingId})
    )
    SELECT r.id, r.external_id, r.content, r.metadata,
           to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_text,
           first_value(to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) OVER newest AS newest_u,
           first_value(r.id) OVER newest AS newest_i
    FROM resolved_nodes r
    JOIN kids k ON k.id = r.id
    WHERE r.node_type = ${UTTERANCE_NODE_TYPE}
      ${filter}
    WINDOW newest AS (ORDER BY r.updated_at DESC, r.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    ${order}
    LIMIT ${limit + 1}
  `);

  const hasMore = result.rows.length > limit;
  const rows = result.rows.slice(0, limit);

  // Tail: the cursor is the newest change in the whole meeting, not just in
  // the rows returned — rows written in one batch share `updated_at`, so a
  // row left out of the tail could otherwise sort after the cursor and come
  // back on the next poll. Changed-since: the last row returned, so a
  // `hasMore` answer resumes exactly where it stopped.
  let next: Cursor = since ?? START_CURSOR;
  const first = result.rows[0];
  if (since === null && first !== undefined) {
    next = { u: first.newest_u, i: first.newest_i };
  } else {
    for (const row of rows) {
      const c = { u: row.updated_at_text, i: row.id };
      if (compareCursor(c, next) > 0) next = c;
    }
  }

  const meta = meetingRow.metadata;
  return {
    meeting: {
      id: meetingId,
      title: meetingRow.title,
      mode: str(meta["mode"]),
      status: str(meta["status"]),
      occurred_at: str(meta["occurred_at"]),
      ended_at: str(meta["ended_at"]),
    },
    utterances: [...rows].sort(compareSpoken).map((row) => ({
      id: row.id,
      speaker: str(row.metadata["speaker"]),
      stream: str(row.metadata["stream"]),
      text: row.content,
      occurred_at: str(row.metadata["occurred_at"]),
      ended_at: str(row.metadata["ended_at"]),
      final: row.metadata["final"] === true,
      ...(Array.isArray(row.metadata["uncertain"]) ? { uncertain: row.metadata["uncertain"] as UncertainWord[] } : {}),
    })),
    cursor: encodeCursor(next),
    hasMore,
  };
}
