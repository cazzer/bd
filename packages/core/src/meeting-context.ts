// Meeting context (transcription-vocabulary, design.md decision 7): the
// calendar facts about a recording, written by a Claude session that has its
// own calendar connector — the app never reads a calendar.
//
//   meeting_context  node_type 'meeting_context', the writing run's source
//                    system ('agent' from MCP), external_id
//                    'meeting-context:<recorder meeting uuid>' — one per
//                    meeting, so a re-match updates it in place
//                    title = calendar_title, else 'Context: <meeting title>'
//                    content = optional free text (the event description)
//                    metadata { calendar_title?, attendees?: [{ email, name? }],
//                               calendar_event_id?, occurred_at?,
//                               speakers?: { <speaker label>: { name, email? } } }
//                    one `about` edge context -> the recorder's meeting
//
// Why a node of its own and not keys on the meeting: the recorder re-posts
// its meeting with every batch (~0.5 s) and `upsertNodes` replaces metadata
// wholesale, so keys a session wrote there would vanish within a second. A
// separate node also keeps the calendar match — the agent's judgment —
// attributable apart from what the recorder captured.
//
// `speakers` is reserved for the speaker-names work: validated and stored,
// read by nothing in this change.
//
// `normalizeMeetingContextMetadata` is the contract, applied by every writer
// (`brain_write` for this node type, `setMeetingContext`), never by the
// database. `setMeetingContext` merges by field — omitted keeps the stored
// value, null removes it, a value replaces it — because two sessions write
// the same node (the calendar match, later the speaker names) and neither may
// erase the other's fields. The stored row is read FOR UPDATE inside the
// transaction that upserts it. `brain_write` stays whole-node replacement.

import type { Database } from "@breakdown/db";
import { sql } from "drizzle-orm";
import { unsafeBuildUpsertEdgesQuery, unsafePrepareEdges, unsafeWrapEdgeWriteError, type UpsertEdgeRow } from "./edges.js";
import { InvalidMeetingContextError, NodeUpsertFailedError } from "./errors.js";
import { normalizeOccurredAt } from "./event-time.js";
import type { IngestRunHandle } from "./ingest-runs.js";
import {
  DEFAULT_MAX_CONTENT_LENGTH,
  DEFAULT_MAX_METADATA_LENGTH,
  DEFAULT_MAX_TITLE_LENGTH,
  unsafeBuildUpsertNodesQuery,
  unsafePrepareNodes,
  unsafeWrapNodeWriteError,
  type NodeUpsertAction,
  type UpsertNodeRow,
} from "./nodes.js";
import { ABOUT_EDGE_TYPE } from "./work-context.js";

export const MEETING_CONTEXT_NODE_TYPE = "meeting_context";
export const MAX_CALENDAR_TITLE_LENGTH = 500;
export const MAX_ATTENDEES = 100;
export const MAX_ATTENDEE_NAME_LENGTH = 200;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_CALENDAR_EVENT_ID_LENGTH = 500;
export const MAX_SPEAKERS = 50;
export const MAX_SPEAKER_LABEL_LENGTH = 100;

/** The recorder's contract (add-meeting-recorder), named here by value only: this module imports nothing from it. */
const RECORDER_MEETING_NODE_TYPE = "meeting";
const RECORDER_SOURCE = "recorder";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface Attendee {
  email: string;
  name?: string;
}

export interface SpeakerName {
  name: string;
  email?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Lowercased, trimmed, and checked; throws through `fail` naming the field. */
export function normalizeEmail(value: unknown, fail: (reason: string) => never): string {
  if (typeof value !== "string") fail("must be an email address string");
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(email)) fail(`must be an email address of at most ${MAX_EMAIL_LENGTH} characters`);
  return email;
}

function boundedString(value: unknown, max: number, fail: (reason: string) => never): string {
  if (typeof value !== "string") fail("must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) fail(`must be 1-${max} characters`);
  return trimmed;
}

/** Validates `attendees` entries, dropping later duplicates by email. Shared with the slice's input contract. */
export function normalizeAttendees(value: unknown, fail: (reason: string) => never): Attendee[] {
  if (!Array.isArray(value)) fail("must be an array of { email, name? }");
  if (value.length > MAX_ATTENDEES) fail(`must hold at most ${MAX_ATTENDEES} entries`);
  const seen = new Set<string>();
  const out: Attendee[] = [];
  value.forEach((entry, i) => {
    if (!isPlainObject(entry)) fail(`[${i}] must be an object { email, name? }`);
    for (const key of Object.keys(entry)) if (key !== "email" && key !== "name") fail(`[${i}] has unknown key ${JSON.stringify(key)}`);
    const email = normalizeEmail(entry["email"], (reason) => fail(`[${i}].email ${reason}`));
    const attendee: Attendee = { email };
    if (entry["name"] !== undefined && entry["name"] !== null) attendee.name = boundedString(entry["name"], MAX_ATTENDEE_NAME_LENGTH, (reason) => fail(`[${i}].name ${reason}`));
    if (seen.has(email)) return;
    seen.add(email);
    out.push(attendee);
  });
  return out;
}

function normalizeSpeakers(value: unknown, fail: (reason: string) => never): Record<string, SpeakerName> {
  if (!isPlainObject(value)) fail("must be an object mapping a speaker label to { name, email? }");
  const entries = Object.entries(value);
  if (entries.length > MAX_SPEAKERS) fail(`must hold at most ${MAX_SPEAKERS} speakers`);
  const out: Record<string, SpeakerName> = {};
  for (const [label, entry] of entries) {
    if (label.trim().length === 0 || label.length > MAX_SPEAKER_LABEL_LENGTH) fail(`label ${JSON.stringify(label)} must be 1-${MAX_SPEAKER_LABEL_LENGTH} characters`);
    if (!isPlainObject(entry)) fail(`[${JSON.stringify(label)}] must be an object { name, email? }`);
    for (const key of Object.keys(entry)) if (key !== "email" && key !== "name") fail(`[${JSON.stringify(label)}] has unknown key ${JSON.stringify(key)}`);
    const speaker: SpeakerName = { name: boundedString(entry["name"], MAX_ATTENDEE_NAME_LENGTH, (reason) => fail(`[${JSON.stringify(label)}].name ${reason}`)) };
    if (entry["email"] !== undefined && entry["email"] !== null) speaker.email = normalizeEmail(entry["email"], (reason) => fail(`[${JSON.stringify(label)}].email ${reason}`));
    out[label] = speaker;
  }
  return out;
}

/**
 * The meeting-context contract (module header). Pure. `occurred_at` is
 * expected to have passed `normalizeOccurredAt` already (every writer runs it
 * first); other keys pass through untouched. Null or empty values delete
 * their key. At least one of `calendar_title`, `attendees`, `speakers` must
 * remain.
 */
export function normalizeMeetingContextMetadata(metadata: Record<string, unknown> | undefined, options: { itemLabel?: string } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(metadata ?? {}) };
  const failFor =
    (field: string) =>
    (reason: string): never => {
      throw new InvalidMeetingContextError(field, out[field], reason, options.itemLabel);
    };

  if (out["calendar_title"] === null || out["calendar_title"] === undefined) delete out["calendar_title"];
  else out["calendar_title"] = boundedString(out["calendar_title"], MAX_CALENDAR_TITLE_LENGTH, failFor("calendar_title"));

  if (out["attendees"] === null || out["attendees"] === undefined) delete out["attendees"];
  else {
    const attendees = normalizeAttendees(out["attendees"], failFor("attendees"));
    if (attendees.length === 0) delete out["attendees"];
    else out["attendees"] = attendees;
  }

  if (out["calendar_event_id"] === null || out["calendar_event_id"] === undefined) delete out["calendar_event_id"];
  else out["calendar_event_id"] = boundedString(out["calendar_event_id"], MAX_CALENDAR_EVENT_ID_LENGTH, failFor("calendar_event_id"));

  if (out["speakers"] === null || out["speakers"] === undefined) delete out["speakers"];
  else {
    const speakers = normalizeSpeakers(out["speakers"], failFor("speakers"));
    if (Object.keys(speakers).length === 0) delete out["speakers"];
    else out["speakers"] = speakers;
  }

  if (out["calendar_title"] === undefined && out["attendees"] === undefined && out["speakers"] === undefined) {
    throw new InvalidMeetingContextError("calendar_title", undefined, "is required unless attendees or speakers are given", options.itemLabel);
  }
  return out;
}

export interface ResolvedMeeting {
  /** Canonical node id. */
  id: string;
  title: string;
  /** The recorder's meeting uuid when the node's external id carries one, else the node id. */
  recorderId: string;
}

/**
 * A meeting named by the recorder's meeting uuid (external id
 * `meeting:<uuid>` under the recorder source system) or by its node id,
 * folded through `merged_into`. Null when neither names a meeting.
 */
export async function resolveRecorderMeeting(db: Database, meetingId: string, options: { recorderSourceSystem?: string } = {}): Promise<ResolvedMeeting | null> {
  const id = meetingId.trim().toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const recorder = options.recorderSourceSystem ?? RECORDER_SOURCE;
  const result = await db.execute<{ id: string; title: string; external_id: string; source_system: string }>(sql`
    SELECT m.id, m.title, m.external_id, m.source_system
    FROM resolved_nodes m
    WHERE m.id = (
      SELECT coalesce(n.merged_into, n.id) FROM nodes n
      WHERE n.node_type = ${RECORDER_MEETING_NODE_TYPE}
        AND ((n.source_system = ${recorder} AND n.external_id = ${`meeting:${id}`}) OR n.id = ${id}::uuid)
      ORDER BY (n.merged_into IS NULL) DESC
      LIMIT 1
    )
  `);
  const row = result.rows[0];
  if (!row) return null;
  const match = /^meeting:([0-9a-f-]{36})$/i.exec(row.external_id);
  return { id: row.id, title: row.title, recorderId: match && row.source_system === recorder ? match[1]!.toLowerCase() : row.id };
}

export interface SetMeetingContextInput {
  meetingId: string;
  calendarTitle?: string | null;
  attendees?: readonly Attendee[] | null;
  calendarEventId?: string | null;
  /** The event's start, any zone-carrying ISO time; stored as `occurred_at`. */
  startsAt?: string | null;
  description?: string | null;
  speakers?: Record<string, SpeakerName> | null;
}

export interface SetMeetingContextResult {
  id: string;
  externalId: string;
  action: NodeUpsertAction;
  meetingId: string;
  metadata: Record<string, unknown>;
}

const FIELD_KEYS: [keyof SetMeetingContextInput, string][] = [
  ["calendarTitle", "calendar_title"],
  ["attendees", "attendees"],
  ["calendarEventId", "calendar_event_id"],
  ["startsAt", "occurred_at"],
  ["speakers", "speakers"],
];

/**
 * Writes or merges one meeting's context node and its `about` edge in one
 * transaction (module header). Refuses a `meetingId` naming no meeting, and
 * any field breaking the contract, naming the field.
 */
export async function setMeetingContext(
  db: Database,
  run: IngestRunHandle,
  input: SetMeetingContextInput,
  options: { recorderSourceSystem?: string } = {},
): Promise<SetMeetingContextResult> {
  if (typeof input.meetingId !== "string" || !UUID_RE.test(input.meetingId.trim())) {
    throw new InvalidMeetingContextError("meetingId", input.meetingId, "must be a UUID: the recorder's meeting id or the meeting's node id");
  }
  const meeting = await resolveRecorderMeeting(db, input.meetingId, options);
  if (!meeting) throw new InvalidMeetingContextError("meetingId", input.meetingId, "names no stored meeting");

  const externalId = `meeting-context:${meeting.recorderId}`;

  return db.transaction(async (tx) => {
    const stored = await tx.execute<{ content: string; metadata: Record<string, unknown> }>(sql`
      SELECT content, metadata FROM nodes
      WHERE source_system = ${run.sourceSystem} AND external_id = ${externalId}
      FOR UPDATE
    `);
    const before = stored.rows[0];
    const merged: Record<string, unknown> = { ...(before?.metadata ?? {}) };
    for (const [field, key] of FIELD_KEYS) {
      const value = input[field];
      if (value === undefined) continue;
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    const metadata = normalizeMeetingContextMetadata(normalizeOccurredAt(merged, { itemLabel: "meeting context" }));
    const content = input.description === undefined ? (before?.content ?? "") : (input.description ?? "");
    const calendarTitle = metadata["calendar_title"];
    const title = (typeof calendarTitle === "string" ? calendarTitle : `Context: ${meeting.title}`).slice(0, DEFAULT_MAX_TITLE_LENGTH);

    const preparedNodes = unsafePrepareNodes(
      [{ nodeType: MEETING_CONTEXT_NODE_TYPE, sourceSystem: run.sourceSystem, externalId, title, content, metadata }],
      DEFAULT_MAX_CONTENT_LENGTH,
      DEFAULT_MAX_METADATA_LENGTH,
      DEFAULT_MAX_TITLE_LENGTH,
    );
    let nodeRows: { rows: UpsertNodeRow[] };
    try {
      nodeRows = await tx.execute<UpsertNodeRow>(unsafeBuildUpsertNodesQuery(preparedNodes, run.id));
    } catch (err) {
      throw unsafeWrapNodeWriteError(err, preparedNodes);
    }
    const node = nodeRows.rows[0];
    if (!node) throw new NodeUpsertFailedError(`setMeetingContext: upsert returned no row for ${externalId}`, 0, 0);

    const preparedEdges = unsafePrepareEdges([{ srcId: node.id, dstId: meeting.id, edgeType: ABOUT_EDGE_TYPE, sourceSystem: run.sourceSystem }]);
    try {
      await tx.execute<UpsertEdgeRow>(unsafeBuildUpsertEdgesQuery(preparedEdges, run.id));
    } catch (err) {
      throw unsafeWrapEdgeWriteError(err, preparedEdges);
    }

    return { id: node.id, externalId, action: node.action, meetingId: meeting.id, metadata };
  });
}
