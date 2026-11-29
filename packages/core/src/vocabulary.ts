// Transcription vocabulary (transcription-vocabulary change; design.md
// decisions 2, 3, 5, 6, 8): a short, meeting-specific list of the words this
// person uses, for the live recorder's Whisper prompt. No model anywhere:
// terms are mined deterministically (vocabulary-extract.ts), corrections are
// written by the person's own session (transcript-corrections.ts), and a
// slice is a handful of Postgres statements plus a pure ranking pass.
//
// Mined terms are nodes:
//
//   vocabulary_term  node_type 'vocabulary_term', source_system 'vocabulary',
//                    external_id 'term:<key>'
//                    title = display form; content = one explanatory line
//                    metadata { term, kind: acronym|proper|phrase, frequency,
//                               source_count, source_types: { type: n },
//                               examples: [≤5 node ids], last_seen_at,
//                               excluded? }
//
// `mineVocabulary` (pnpm ingest:vocabulary) scans every canonical written
// node — never transcripts, meetings, code, corrections, contexts, or terms
// themselves — and writes the kept terms in one bulk upsert under one ingest
// run. A stored term no longer mined is re-upserted with zero counts, so the
// slice skips it and its history stays; `excluded: true` (set by a person or
// session through brain_write) is carried over on every run. There is no
// per-term `mined_at` — it would change every run and write a revision per
// term — `minedAt` in a slice is the latest successful run's `finished_at`.
//
// `getVocabularySlice` answers the recorder (POST /vocabulary/slice) and
// brain_vocabulary. Tiers, in order: corrections (same meeting first, then a
// meeting whose title shares a word, then by count and recency); terms found
// in the nodes matching the meeting's context; then the rest by source count
// weighted toward recent sources. A term appears once, in its highest tier
// (`termKey`); a `heard` value never becomes a term. The list stops before
// `maxTerms` or `maxChars` — the cap is the guard against long hint lists,
// which make Whisper hallucinate hint words in silence.
//
// The recorder re-fetches about every 2 minutes, so a slice is at most four
// statements: meeting + context, corrections, context nodes (GIN search,
// LIMIT 40), terms + minedAt.
//
// Source-system options exist so tests can scope every read and write to
// their own rows in the shared database; production passes none.

import type { Database } from "@breakdown/db";
import { sql, type SQL } from "drizzle-orm";
import { InvalidVocabularySliceError } from "./errors.js";
import { closeIngestRun, openIngestRun } from "./ingest-runs.js";
import { MEETING_CONTEXT_NODE_TYPE, normalizeAttendees, type Attendee } from "./meeting-context.js";
import { upsertNodes, type NodeInput } from "./nodes.js";
import { sqlArray } from "./sql-helpers.js";
import { TRANSCRIPT_CORRECTION_NODE_TYPE } from "./transcript-corrections.js";
import {
  collectTermKeys,
  DEFAULT_TERM_THRESHOLDS,
  MAX_EXTRACT_CHARS_PER_SOURCE,
  TermAccumulator,
  termKey,
  type MinedTerm,
  type TermKind,
  type TermThresholds,
} from "./vocabulary-extract.js";

export const VOCABULARY_TERM_NODE_TYPE = "vocabulary_term";
export const VOCABULARY_SOURCE_SYSTEM = "vocabulary";
export const VOCABULARY_ACTOR = "ingest-vocabulary";

/** Node types never mined: speech (the error source), recorder meetings, code, and this feature's own nodes. */
export const VOCABULARY_EXCLUDED_NODE_TYPES = [
  "utterance",
  "meeting",
  "file",
  "directory",
  "repo",
  VOCABULARY_TERM_NODE_TYPE,
  TRANSCRIPT_CORRECTION_NODE_TYPE,
  MEETING_CONTEXT_NODE_TYPE,
] as const;

const MINE_PAGE_SIZE = 1000;
const CANONICAL_TIME = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

function canonicalTime(column: SQL): SQL {
  return sql`to_char(${column} AT TIME ZONE 'UTC', ${sql.raw(CANONICAL_TIME)})`;
}

// --- Loader ------------------------------------------------------------------

export interface MineVocabularyOptions {
  /** Source system the term nodes are written under. Default `vocabulary`. */
  termSourceSystem?: string;
  /** Mine only nodes from these source systems (tests). Default: all. */
  mineSourceSystems?: readonly string[];
  thresholds?: Partial<TermThresholds>;
  actor?: string;
}

export interface MineVocabularyResult {
  ingestRunId: string;
  sourcesScanned: number;
  termsKept: number;
  termsZeroed: number;
  created: number;
  updated: number;
  unchanged: number;
  byKind: Record<TermKind, number>;
}

function termNodeInput(sourceSystem: string, term: MinedTerm, excluded: boolean): NodeInput {
  const types = Object.entries(term.sourceTypes)
    .map(([type, n]) => `${type} ${n}`)
    .join(", ");
  const metadata: Record<string, unknown> = {
    term: term.term,
    kind: term.kind,
    frequency: term.frequency,
    source_count: term.sourceCount,
    source_types: term.sourceTypes,
    examples: term.examples,
    last_seen_at: term.lastSeenAt,
  };
  if (excluded) metadata["excluded"] = true;
  return {
    nodeType: VOCABULARY_TERM_NODE_TYPE,
    sourceSystem,
    externalId: `term:${term.key}`,
    title: term.term,
    content: term.sourceCount > 0 ? `Mined from ${term.sourceCount} nodes (${types}).` : "No longer found in written content.",
    metadata,
  };
}

/** Mines every canonical written node and writes the kept terms (module header). One ingest run; closed with the error on failure. */
export async function mineVocabulary(db: Database, options: MineVocabularyOptions = {}): Promise<MineVocabularyResult> {
  const termSource = options.termSourceSystem ?? VOCABULARY_SOURCE_SYSTEM;
  const thresholds: TermThresholds = { ...DEFAULT_TERM_THRESHOLDS, ...options.thresholds };
  const acc = new TermAccumulator();
  const sourceFilter = options.mineSourceSystems ? sql`AND source_system = ANY(${sqlArray([...options.mineSourceSystems], "text")})` : sql``;

  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const page = await db.execute<{ id: string; node_type: string; title: string; content: string; updated_at: string }>(sql`
      SELECT id, node_type, title, left(content, ${MAX_EXTRACT_CHARS_PER_SOURCE}) AS content, ${canonicalTime(sql`updated_at`)} AS updated_at
      FROM resolved_nodes
      WHERE id > ${after}::uuid
        AND node_type <> ALL(${sqlArray([...VOCABULARY_EXCLUDED_NODE_TYPES], "text")})
        ${sourceFilter}
      ORDER BY id
      LIMIT ${MINE_PAGE_SIZE}
    `);
    for (const row of page.rows) acc.add({ id: row.id, nodeType: row.node_type, title: row.title, content: row.content, updatedAt: row.updated_at });
    if (page.rows.length < MINE_PAGE_SIZE) break;
    after = page.rows[page.rows.length - 1]!.id;
  }
  const terms = acc.finish(thresholds);

  const storedRows = await db.execute<{ external_id: string; metadata: Record<string, unknown> }>(sql`
    SELECT external_id, metadata FROM nodes
    WHERE source_system = ${termSource} AND node_type = ${VOCABULARY_TERM_NODE_TYPE} AND merged_into IS NULL
  `);
  const stored = new Map(storedRows.rows.map((r) => [r.external_id, r.metadata]));

  const inputs: NodeInput[] = [];
  const mined = new Set<string>();
  for (const term of terms) {
    const externalId = `term:${term.key}`;
    mined.add(externalId);
    inputs.push(termNodeInput(termSource, term, stored.get(externalId)?.["excluded"] === true));
  }
  let zeroed = 0;
  for (const [externalId, metadata] of stored) {
    if (mined.has(externalId)) continue;
    zeroed += 1;
    const kind = metadata["kind"];
    inputs.push(
      termNodeInput(
        termSource,
        {
          key: externalId.slice("term:".length),
          term: typeof metadata["term"] === "string" ? metadata["term"] : externalId.slice("term:".length),
          kind: kind === "acronym" || kind === "proper" || kind === "phrase" ? kind : "phrase",
          frequency: 0,
          sourceCount: 0,
          sourceTypes: {},
          examples: [],
          lastSeenAt: typeof metadata["last_seen_at"] === "string" ? metadata["last_seen_at"] : null,
        },
        metadata["excluded"] === true,
      ),
    );
  }

  const byKind: Record<TermKind, number> = { acronym: 0, proper: 0, phrase: 0 };
  for (const term of terms) byKind[term.kind] += 1;

  const run = await openIngestRun(db, termSource, { actor: options.actor ?? VOCABULARY_ACTOR });
  try {
    const written = await upsertNodes(db, run, inputs);
    const result: MineVocabularyResult = {
      ingestRunId: run.id,
      sourcesScanned: acc.sourceCount,
      termsKept: terms.length,
      termsZeroed: zeroed,
      created: written.created,
      updated: written.updated,
      unchanged: written.unchanged,
      byKind,
    };
    await closeIngestRun(db, run, { ...result, ingestRunId: undefined });
    return result;
  } catch (err) {
    await closeIngestRun(db, run, { error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
    throw err;
  }
}

// --- Slice input -----------------------------------------------------------------

export const DEFAULT_SLICE_MAX_TERMS = 24;
export const MAX_SLICE_MAX_TERMS = 60;
export const DEFAULT_SLICE_MAX_CHARS = 400;
export const MIN_SLICE_MAX_CHARS = 50;
export const MAX_SLICE_MAX_CHARS = 1000;
export const MAX_SLICE_TITLE_LENGTH = 500;
export const MAX_SLICE_HINTS = 20;
export const MAX_SLICE_HINT_LENGTH = 200;
/** How many matching nodes the context tier reads. */
export const SLICE_CONTEXT_NODES = 40;
/** How many top terms by source count the global tier considers. */
export const SLICE_GLOBAL_CANDIDATES = 300;
export const SLICE_PROMPT_SEPARATOR = ", ";

export interface VocabularySliceInput {
  meetingId?: string;
  title?: string;
  attendees?: Attendee[];
  hints?: string[];
  maxTerms?: number;
  maxChars?: number;
}

export interface ResolvedSliceInput {
  meetingId: string | null;
  title: string | null;
  attendees: Attendee[] | null;
  hints: string[];
  maxTerms: number;
  maxChars: number;
}

const SLICE_KEYS = new Set(["meetingId", "title", "attendees", "hints", "maxTerms", "maxChars"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function intInRange(field: string, value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidVocabularySliceError(field, `must be an integer ${min}-${max} (got ${JSON.stringify(value)})`);
  }
  return value;
}

/** Validates a slice request body (the HTTP route and the MCP tool both pass raw input here). Unknown keys are refused, so a typo is not silently ignored. */
export function resolveVocabularySliceInput(raw: unknown): ResolvedSliceInput {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new InvalidVocabularySliceError("body", "must be a JSON object");
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!SLICE_KEYS.has(key)) throw new InvalidVocabularySliceError(key, "is not a slice field (meetingId, title, attendees, hints, maxTerms, maxChars)");

  let meetingId: string | null = null;
  if (input["meetingId"] !== undefined && input["meetingId"] !== null) {
    if (typeof input["meetingId"] !== "string" || !UUID_RE.test(input["meetingId"].trim())) {
      throw new InvalidVocabularySliceError("meetingId", "must be a UUID: the recorder's meeting id or the meeting's node id");
    }
    meetingId = input["meetingId"].trim().toLowerCase();
  }

  let title: string | null = null;
  if (input["title"] !== undefined && input["title"] !== null) {
    if (typeof input["title"] !== "string" || input["title"].length > MAX_SLICE_TITLE_LENGTH) throw new InvalidVocabularySliceError("title", `must be a string of at most ${MAX_SLICE_TITLE_LENGTH} characters`);
    title = input["title"].trim() || null;
  }

  let attendees: Attendee[] | null = null;
  if (input["attendees"] !== undefined && input["attendees"] !== null) {
    attendees = normalizeAttendees(input["attendees"], (reason) => {
      throw new InvalidVocabularySliceError("attendees", reason);
    });
  }

  const hints: string[] = [];
  if (input["hints"] !== undefined && input["hints"] !== null) {
    const raw = input["hints"];
    if (!Array.isArray(raw) || raw.length > MAX_SLICE_HINTS) throw new InvalidVocabularySliceError("hints", `must be an array of at most ${MAX_SLICE_HINTS} strings`);
    raw.forEach((hint, i) => {
      if (typeof hint !== "string" || hint.length > MAX_SLICE_HINT_LENGTH) throw new InvalidVocabularySliceError("hints", `[${i}] must be a string of at most ${MAX_SLICE_HINT_LENGTH} characters`);
      if (hint.trim()) hints.push(hint.trim());
    });
  }

  return {
    meetingId,
    title,
    attendees,
    hints,
    maxTerms: intInRange("maxTerms", input["maxTerms"], 1, MAX_SLICE_MAX_TERMS, DEFAULT_SLICE_MAX_TERMS),
    maxChars: intInRange("maxChars", input["maxChars"], MIN_SLICE_MAX_CHARS, MAX_SLICE_MAX_CHARS, DEFAULT_SLICE_MAX_CHARS),
  };
}

// --- Context words ---------------------------------------------------------------

/** Title words that carry no topic: recorder default titles, dates, times, and filler. */
const CONTEXT_DROP = new Set(
  (
    "a an and the of for with to in on at by from or vs via re fwd fw call calls solo brainstorm meeting meetings sync weekly daily monthly biweekly " +
    "standup stand up check checkin catch catchup chat touch base intro introduction discussion review follow followup project am pm today tomorrow " +
    "monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun january february march april may june " +
    "july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec"
  ).split(" "),
);
const GENERIC_EMAIL_LOCALS = new Set(
  "info team hello hi contact noreply no reply admin support sales help office calendar notifications notification mail email events invites".split(" "),
);
const PERSONAL_EMAIL_DOMAINS = new Set(
  "gmail googlemail yahoo outlook hotmail live icloud me mac aol proton protonmail fastmail hey".split(" "),
);
const DOMAIN_SUFFIXES = /(?:media|group|inc|hq|corp|app|labs|co|io|tech|global|digital|systems)$/;
const MAX_CONTEXT_WORDS = 40;

function wordsOf(text: string): string[] {
  return (text.match(/[A-Za-z][A-Za-z&'-]*[A-Za-z]|[A-Za-z]/g) ?? []).map((w) => w.toLowerCase()).filter((w) => w.length >= 2 && !CONTEXT_DROP.has(w));
}

function domainWords(email: string): string[] {
  const domain = email.split("@")[1] ?? "";
  const labels = domain.split(".").filter(Boolean);
  while (labels.length > 1 && /^(?:com|org|net|edu|gov|co|ac|io|ai|us|uk|ca|de|fr|au)$/.test(labels[labels.length - 1]!)) labels.pop();
  const label = labels[labels.length - 1];
  if (!label || PERSONAL_EMAIL_DOMAINS.has(label)) return [];
  const out = [label];
  const stripped = label.replace(DOMAIN_SUFFIXES, "");
  if (stripped !== label && stripped.length >= 3) out.push(stripped);
  return out;
}

/** The words a slice searches for: title, attendee names, email local parts, email domain labels, hints. Deterministic, deduplicated, capped. */
export function buildContextWords(title: string | null, attendees: readonly Attendee[] | null, hints: readonly string[]): string[] {
  const words: string[] = [];
  if (title) words.push(...wordsOf(title));
  for (const attendee of attendees ?? []) {
    if (attendee.name) words.push(...wordsOf(attendee.name));
    const local = attendee.email.split("@")[0] ?? "";
    for (const part of local.split(/[._+-]+/)) {
      const word = part.toLowerCase();
      if (/^[a-z]{2,}$/.test(word) && !GENERIC_EMAIL_LOCALS.has(word)) words.push(word);
    }
    words.push(...domainWords(attendee.email));
  }
  for (const hint of hints) words.push(...wordsOf(hint));
  return [...new Set(words)].slice(0, MAX_CONTEXT_WORDS);
}

// --- Slice -------------------------------------------------------------------------

export type SliceTier = "correction" | "context" | "global";

export interface SliceTerm {
  term: string;
  tier: SliceTier;
  reason: string;
}

export interface VocabularySlice {
  prompt: string;
  terms: SliceTerm[];
  context: {
    /** Null when no meetingId was given. */
    meetingFound: boolean | null;
    title: string | null;
    titleFrom: "body" | "calendar" | "meeting" | "none";
    attendeeCount: number;
  };
  maxTerms: number;
  maxChars: number;
  dropped: number;
  minedAt: string | null;
}

export interface VocabularySliceOptions {
  termSourceSystem?: string;
  recorderSourceSystem?: string;
  /** Read corrections only from these source systems (tests). Default: all. */
  correctionSourceSystems?: readonly string[];
  /** Read context nodes only from these source systems (tests). Default: all. */
  contextSourceSystems?: readonly string[];
  now?: Date;
}

type MeetingRow = {
  id: string;
  title: string;
  context_metadata: Record<string, unknown> | null;
};

type CorrectionRow = {
  heard: string | null;
  meant: string | null;
  updated_at: string;
  meeting_id: string | null;
  meeting_title: string | null;
  calendar_title: string | null;
};

type TermRow = {
  external_id: string;
  title: string;
  metadata: Record<string, unknown>;
};

/** The newest meeting_context reached by an `about` edge into `meetingId` (or a node merged into it), endpoints folded. */
function newestContextAbout(meetingId: SQL): SQL {
  return sql`
    SELECT ctx.metadata
    FROM edges e
    JOIN nodes c0 ON c0.id = e.src_id
    JOIN resolved_nodes ctx ON ctx.id = coalesce(c0.merged_into, c0.id)
    WHERE e.edge_type = 'about'
      AND ctx.node_type = ${MEETING_CONTEXT_NODE_TYPE}
      AND e.dst_id IN (SELECT n.id FROM nodes n WHERE n.id = ${meetingId} OR n.merged_into = ${meetingId})
    ORDER BY ctx.updated_at DESC
    LIMIT 1
  `;
}

async function loadMeeting(db: Database, meetingId: string, recorderSource: string): Promise<MeetingRow | null> {
  const result = await db.execute<MeetingRow>(sql`
    SELECT m.id, m.title, ctx.metadata AS context_metadata
    FROM resolved_nodes m
    LEFT JOIN LATERAL (${newestContextAbout(sql`m.id`)}) ctx ON true
    WHERE m.id = (
      SELECT coalesce(n.merged_into, n.id) FROM nodes n
      WHERE n.node_type = 'meeting'
        AND ((n.source_system = ${recorderSource} AND n.external_id = ${`meeting:${meetingId}`}) OR n.id = ${meetingId}::uuid)
      ORDER BY (n.merged_into IS NULL) DESC
      LIMIT 1
    )
  `);
  return result.rows[0] ?? null;
}

async function loadCorrections(db: Database, sourceSystems: readonly string[] | undefined): Promise<CorrectionRow[]> {
  const filter = sourceSystems ? sql`AND c.source_system = ANY(${sqlArray([...sourceSystems], "text")})` : sql``;
  const result = await db.execute<CorrectionRow>(sql`
    SELECT c.metadata->>'heard' AS heard, c.metadata->>'meant' AS meant, ${canonicalTime(sql`c.updated_at`)} AS updated_at,
           m.id AS meeting_id, m.title AS meeting_title, ctx.metadata->>'calendar_title' AS calendar_title
    FROM resolved_nodes c
    LEFT JOIN LATERAL (
      SELECT coalesce(u0.merged_into, u0.id) AS uid FROM edges e JOIN nodes u0 ON u0.id = e.dst_id
      WHERE e.edge_type = 'corrects' AND e.src_id IN (SELECT n.id FROM nodes n WHERE n.id = c.id OR n.merged_into = c.id)
      LIMIT 1
    ) u ON true
    LEFT JOIN LATERAL (
      SELECT coalesce(m0.merged_into, m0.id) AS mid FROM edges e2 JOIN nodes m0 ON m0.id = e2.dst_id
      WHERE e2.edge_type = 'child_of' AND m0.node_type = 'meeting'
        AND e2.src_id IN (SELECT n.id FROM nodes n WHERE n.id = u.uid OR n.merged_into = u.uid)
      LIMIT 1
    ) mm ON true
    LEFT JOIN resolved_nodes m ON m.id = mm.mid
    LEFT JOIN LATERAL (${newestContextAbout(sql`m.id`)}) ctx ON m.id IS NOT NULL
    WHERE c.node_type = ${TRANSCRIPT_CORRECTION_NODE_TYPE} ${filter}
  `);
  return result.rows;
}

async function loadContextNodes(db: Database, words: readonly string[], sourceSystems: readonly string[] | undefined) {
  const query = sql.join(
    words.map((w) => sql`plainto_tsquery('english', ${w})`),
    sql` || `,
  );
  const filter = sourceSystems ? sql`AND source_system = ANY(${sqlArray([...sourceSystems], "text")})` : sql``;
  const result = await db.execute<{ id: string; node_type: string; title: string; content: string }>(sql`
    WITH q AS (SELECT (${query}) AS query)
    SELECT id, node_type, title, left(content, 8000) AS content
    FROM resolved_nodes, q
    WHERE search @@ q.query
      AND node_type <> ALL(${sqlArray([...VOCABULARY_EXCLUDED_NODE_TYPES], "text")})
      ${filter}
    ORDER BY ts_rank_cd(search, q.query) DESC, id
    LIMIT ${SLICE_CONTEXT_NODES}
  `);
  return result.rows;
}

async function loadTerms(db: Database, termSource: string, contextKeys: readonly string[]): Promise<{ terms: TermRow[]; minedAt: string | null }> {
  const live = sql`
    node_type = ${VOCABULARY_TERM_NODE_TYPE} AND source_system = ${termSource}
    AND coalesce((metadata->>'source_count')::int, 0) > 0
    AND coalesce(metadata->>'excluded', 'false') <> 'true'
  `;
  const result = await db.execute<{ mined_at: string | null; terms: TermRow[] }>(sql`
    SELECT
      (SELECT ${canonicalTime(sql`max(finished_at)`)} FROM ingest_runs
        WHERE source_system = ${termSource} AND finished_at IS NOT NULL AND NOT (stats ? 'error')) AS mined_at,
      (SELECT coalesce(json_agg(t), '[]'::json) FROM (
        (SELECT external_id, title, metadata FROM resolved_nodes WHERE ${live} AND external_id = ANY(${sqlArray(
          contextKeys.map((k) => `term:${k}`),
          "text",
        )}))
        UNION
        (SELECT external_id, title, metadata FROM resolved_nodes WHERE ${live}
          ORDER BY (metadata->>'source_count')::int DESC, external_id LIMIT ${SLICE_GLOBAL_CANDIDATES})
      ) t) AS terms
  `);
  const row = result.rows[0];
  return { terms: row?.terms ?? [], minedAt: row?.mined_at ?? null };
}

function sharesWord(a: Set<string>, text: string | null): boolean {
  if (!text || a.size === 0) return false;
  return wordsOf(text).some((w) => a.has(w));
}

function sourceCount(metadata: Record<string, unknown>): number {
  const n = Number(metadata["source_count"]);
  return Number.isFinite(n) ? n : 0;
}

interface Candidate {
  key: string;
  term: string;
  tier: SliceTier;
  reason: string;
}

/** The per-meeting slice (module header). */
export async function getVocabularySlice(db: Database, raw: unknown, options: VocabularySliceOptions = {}): Promise<VocabularySlice> {
  const input = resolveVocabularySliceInput(raw);
  const termSource = options.termSourceSystem ?? VOCABULARY_SOURCE_SYSTEM;
  const now = options.now ?? new Date();

  const [meeting, corrections] = await Promise.all([
    input.meetingId ? loadMeeting(db, input.meetingId, options.recorderSourceSystem ?? "recorder") : Promise.resolve(null),
    loadCorrections(db, options.correctionSourceSystems),
  ]);

  const calendarTitle = typeof meeting?.context_metadata?.["calendar_title"] === "string" ? (meeting.context_metadata["calendar_title"] as string) : null;
  let title: string | null = null;
  let titleFrom: VocabularySlice["context"]["titleFrom"] = "none";
  if (input.title) [title, titleFrom] = [input.title, "body"];
  else if (calendarTitle) [title, titleFrom] = [calendarTitle, "calendar"];
  else if (meeting) [title, titleFrom] = [meeting.title, "meeting"];
  const storedAttendees = meeting?.context_metadata?.["attendees"];
  const attendees = input.attendees ?? (Array.isArray(storedAttendees) ? (storedAttendees as Attendee[]) : null);

  const titleWords = new Set(title ? wordsOf(title) : []);
  const contextWords = buildContextWords(title, attendees, input.hints);
  const contextNodes = contextWords.length > 0 ? await loadContextNodes(db, contextWords, options.contextSourceSystems) : [];
  const contextKeys = collectTermKeys(contextNodes.map((n) => ({ id: n.id, nodeType: n.node_type, title: n.title, content: n.content })));
  const { terms, minedAt } = await loadTerms(db, termSource, [...contextKeys.keys()]);

  // Tier 1: corrections, grouped by what was meant.
  const groups = new Map<string, { surfaces: Map<string, number>; heard: Map<string, string>; count: number; latest: string; sameMeeting: boolean; titleMatch: boolean }>();
  for (const row of corrections) {
    if (!row.meant || !row.meant.trim()) continue;
    const key = termKey(row.meant);
    let group = groups.get(key);
    if (!group) {
      group = { surfaces: new Map(), heard: new Map(), count: 0, latest: "", sameMeeting: false, titleMatch: false };
      groups.set(key, group);
    }
    const surface = row.meant.trim();
    group.surfaces.set(surface, (group.surfaces.get(surface) ?? 0) + 1);
    if (row.heard) group.heard.set(row.heard.toLowerCase(), row.heard);
    group.count += 1;
    if (row.updated_at > group.latest) group.latest = row.updated_at;
    if (meeting && row.meeting_id === meeting.id) group.sameMeeting = true;
    if (sharesWord(titleWords, row.meeting_title) || sharesWord(titleWords, row.calendar_title)) group.titleMatch = true;
  }
  const correctionCandidates = [...groups.entries()]
    .sort(
      ([ka, a], [kb, b]) =>
        Number(b.sameMeeting) - Number(a.sameMeeting) ||
        Number(b.titleMatch) - Number(a.titleMatch) ||
        b.count - a.count ||
        (a.latest < b.latest ? 1 : a.latest > b.latest ? -1 : 0) ||
        (ka < kb ? -1 : ka > kb ? 1 : 0),
    )
    .map(([key, g]): Candidate => {
      const term = [...g.surfaces.entries()].sort(([sa, a], [sb, b]) => b - a || (sa < sb ? -1 : 1))[0]![0];
      const heard = [...g.heard.values()].sort().map((h) => JSON.stringify(h)).join(", ");
      const where = g.sameMeeting ? ", in this meeting" : g.titleMatch ? ", in a meeting like this one" : "";
      return { key, term, tier: "correction", reason: `corrected ${g.count}× (heard ${heard})${where}` };
    });

  // Tier 2: stored terms found in the nodes matching this meeting.
  const contextCandidates: Candidate[] = [];
  const contextNodeCount = contextNodes.length;
  const scored = terms
    .map((t) => ({ t, hits: contextKeys.get(t.external_id.slice("term:".length))?.size ?? 0 }))
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || sourceCount(b.t.metadata) - sourceCount(a.t.metadata) || (a.t.external_id < b.t.external_id ? -1 : 1));
  for (const { t, hits } of scored) {
    contextCandidates.push({ key: termKey(t.title), term: t.title, tier: "context", reason: `in ${hits} of ${contextNodeCount} nodes matching this meeting` });
  }

  // Tier 3: everything else, by source count weighted toward recent sources.
  const nowMs = now.getTime();
  const weight = (m: Record<string, unknown>) => {
    const seen = typeof m["last_seen_at"] === "string" ? Date.parse(m["last_seen_at"]) : NaN;
    const ageDays = Number.isFinite(seen) ? Math.max(0, (nowMs - seen) / 86_400_000) : 365;
    return sourceCount(m) * Math.max(0.25, 2 ** (-ageDays / 30));
  };
  const globalCandidates = terms
    .map((t) => ({ t, w: weight(t.metadata) }))
    .sort((a, b) => b.w - a.w || (a.t.external_id < b.t.external_id ? -1 : 1))
    .map(({ t }): Candidate => {
      const seen = typeof t.metadata["last_seen_at"] === "string" ? `, last seen ${(t.metadata["last_seen_at"] as string).slice(0, 10)}` : "";
      return { key: termKey(t.title), term: t.title, tier: "global", reason: `in ${sourceCount(t.metadata)} nodes${seen}` };
    });

  // Merge under the caps.
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const c of [...correctionCandidates, ...contextCandidates, ...globalCandidates]) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    candidates.push(c);
  }
  const taken: Candidate[] = [];
  let length = 0;
  for (const c of candidates) {
    if (taken.length >= input.maxTerms) break;
    const next = length + (taken.length > 0 ? SLICE_PROMPT_SEPARATOR.length : 0) + c.term.length;
    if (next > input.maxChars) continue;
    taken.push(c);
    length = next;
  }

  return {
    prompt: taken.map((c) => c.term).join(SLICE_PROMPT_SEPARATOR),
    terms: taken.map(({ term, tier, reason }) => ({ term, tier, reason })),
    context: {
      meetingFound: input.meetingId ? meeting !== null : null,
      title,
      titleFrom,
      attendeeCount: attendees?.length ?? 0,
    },
    maxTerms: input.maxTerms,
    maxChars: input.maxChars,
    dropped: candidates.length - taken.length,
    minedAt,
  };
}
