// The read tools: brain_search, brain_get, brain_neighbors, brain_map,
// brain_history, brain_list, brain_ready, brain_transcript. Thin handlers — argument parsing is already
// done by the time these run (server.ts validates against `schema`
// first); each handler calls one `@breakdown/core` function and shapes
// its result, applying the shared response-size bound (../budget.ts) to
// whatever list it returns.

import {
  DEFAULT_DECAY,
  DEFAULT_FANOUT,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MIN_RELEVANCE,
  DEFAULT_NODE_BUDGET,
  DEFAULT_RECENT_NODES_LIMIT,
  DEFAULT_SEED_LIMIT,
  getNeighbors,
  getNodeHistory,
  getNodes,
  getStoreSummary,
  getTranscript,
  DEFAULT_TRANSCRIPT_LIMIT,
  MAX_TRANSCRIPT_LIMIT,
  type Transcript,
  type TranscriptUtterance,
  getWorkItemReadiness,
  listNodes,
  MAX_ALLOWED_DEPTH,
  MAX_HISTORY_LIMIT,
  MAX_LIST_LIMIT,
  MAX_LIST_NAMES,
  MAX_LIST_PREDICATES,
  MAX_ONE_OF_VALUES,
  MAX_PREDICATE_KEY_LENGTH,
  MAX_PREDICATE_STRING_LENGTH,
  MAX_READINESS_LIMIT,
  MAX_SPEC_ID_LENGTH,
  type BlockedWorkItem,
  type MetadataPredicate,
  type ReadyWorkItem,
  retrieve,
  type RetrieveOptions,
  getVocabularySlice,
  MAX_SLICE_HINT_LENGTH,
  MAX_SLICE_HINTS,
  MAX_SLICE_MAX_CHARS,
  MAX_SLICE_MAX_TERMS,
  MAX_SLICE_TITLE_LENGTH,
  MIN_SLICE_MAX_CHARS,
} from "@breakdown/core";
import { z } from "zod";
import { boundResponse } from "../budget.js";
import { renderUncertain } from "../transcript-marks.js";
import type { ToolContext, ToolDef } from "../types.js";

/** Same batch ceiling as brain_write/brain_link — see tools/write.ts for the rationale. */
const MAX_BATCH_ITEMS = 1000;

// --- brain_search ------------------------------------------------------

const searchSchema = z.object({
  query: z.string().min(1, "must not be empty"),
  seedLimit: z.number().int().positive().optional(),
  minRelevance: z.number().positive().optional(),
  maxDepth: z.number().int().min(0).max(MAX_ALLOWED_DEPTH).optional(),
  fanout: z.number().int().positive().optional(),
  nodeBudget: z.number().int().positive().optional(),
  decay: z.number().gt(0).max(1).optional(),
  nodeTypes: z.array(z.string().min(1)).min(1).optional(),
  sourceSystems: z.array(z.string().min(1)).min(1).optional(),
  edgeTypes: z.array(z.string().min(1)).min(1).optional(),
  /** ISO-8601 instant; only nodes updated at or after this are considered. */
  updatedSince: z.string().datetime({ offset: true }).optional(),
});

export const searchTool: ToolDef<typeof searchSchema> = {
  name: "brain_search",
  description:
    "Search the brain by query text and return a scored subgraph: matching seed nodes plus nearby nodes reached by following edges. Query text supports websearch syntax — \"quoted phrases\", -exclusions, and `or`. The response always states the bounds it used (seedLimit, minRelevance, maxDepth, fanout, nodeBudget, decay), since they are not otherwise visible to the caller. Call brain_map first if you are unfamiliar with what is in the store.",
  schema: searchSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const defaultsUsed = {
      seedLimit: args.seedLimit ?? DEFAULT_SEED_LIMIT,
      minRelevance: args.minRelevance ?? DEFAULT_MIN_RELEVANCE,
      maxDepth: args.maxDepth ?? DEFAULT_MAX_DEPTH,
      fanout: args.fanout ?? DEFAULT_FANOUT,
      nodeBudget: args.nodeBudget ?? DEFAULT_NODE_BUDGET,
      decay: args.decay ?? DEFAULT_DECAY,
    };

    const options: RetrieveOptions = {
      seedLimit: args.seedLimit,
      minRelevance: args.minRelevance,
      maxDepth: args.maxDepth,
      fanout: args.fanout,
      nodeBudget: args.nodeBudget,
      decay: args.decay,
      nodeTypes: args.nodeTypes ?? null,
      sourceSystems: args.sourceSystems ?? null,
      edgeTypes: args.edgeTypes ?? null,
      updatedSince: args.updatedSince ? new Date(args.updatedSince) : null,
    };

    const result = await retrieve(ctx.db, args.query, options);

    if (result.mode === "empty") {
      return { mode: "empty", triedModes: result.triedModes, defaultsUsed, truncated: false, droppedNodeIds: [], shrunkNodeIds: [], nodes: [], edges: [] };
    }

    // retrieve() already bounded to defaultsUsed.nodeBudget (its own
    // truncated flag reflects that). boundResponse is a second,
    // response-size pass on top: even nodeBudget-many nodes can exceed
    // the response budget if their content is large, so it can truncate
    // further — but never silently, and always with the dropped/shrunk
    // ids so the rest stays reachable via brain_get. It also verifies
    // against the *exact* bytes of the assembled envelope (including
    // `edges`, which boundList's own list-local pass never sees), not an
    // estimate of the node list's share of the budget.
    return boundResponse(
      result.nodes,
      (n) => n.id,
      (kept, meta) => {
        const keptIds = new Set(kept.map((n) => n.id));
        const edges = result.edges.filter((e) => keptIds.has(e.srcNodeId) && keptIds.has(e.dstNodeId));

        const truncated = result.truncated || meta.truncated;
        const notes: string[] = [];
        if (result.truncated) {
          notes.push(`The server-side node budget (${defaultsUsed.nodeBudget}) was reached before all reachable nodes were included; call again with a larger nodeBudget to see more, or narrow the query.`);
        }
        if (meta.droppedIds.length > 0) {
          notes.push(`The response-size budget was reached; ${meta.droppedIds.length} lower-scoring node(s) were dropped from this response. Fetch them individually with brain_get using the ids in droppedNodeIds.`);
        }
        if (meta.shrunkIds.length > 0) {
          notes.push(`${meta.shrunkIds.length} node(s) were kept but had oversized fields (e.g. content/metadata) truncated in place; brain_get on the same id will return the same truncated value if it alone exceeds the response budget.`);
        }

        return {
          mode: result.mode,
          seedCount: result.seedCount,
          nodeCount: kept.length,
          defaultsUsed,
          truncated,
          ...(notes.length > 0 ? { truncationNote: notes.join(" ") } : {}),
          droppedNodeIds: meta.droppedIds,
          shrunkNodeIds: meta.shrunkIds,
          nodes: kept,
          edges,
        };
      },
      ctx.responseCharBudget,
    );
  },
};

// --- brain_get -----------------------------------------------------------

const getSchema = z.object({
  ids: z
    .array(z.string().min(1))
    .min(1, "must contain at least one id")
    .max(MAX_BATCH_ITEMS, `must contain at most ${MAX_BATCH_ITEMS} ids`),
});

export const getTool: ToolDef<typeof getSchema> = {
  name: "brain_get",
  description:
    "Fetch one or more nodes by id (up to 1000 per call), with full title/content/metadata. An id naming a node that was merged away resolves to its survivor's content. Ids that match nothing are reported in notFoundIds, never silently omitted.",
  schema: getSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const result = await getNodes(ctx.db, args.ids);

    return boundResponse(
      result.nodes,
      (n) => n.id,
      (kept, meta) => ({
        nodes: kept,
        notFoundIds: result.notFoundIds,
        truncated: meta.truncated,
        ...(meta.truncated
          ? {
              truncationNote:
                (meta.droppedIds.length > 0
                  ? `The response-size budget was reached; ${meta.droppedIds.length} node(s) were dropped from this response. Re-fetch them with brain_get in a smaller batch, using the ids in droppedNodeIds. `
                  : "") + (meta.shrunkIds.length > 0 ? `${meta.shrunkIds.length} node(s) were kept but had oversized fields (content/metadata) truncated in place — there is no larger view available for a single item that big via this tool.` : ""),
            }
          : {}),
        droppedNodeIds: meta.droppedIds,
        shrunkNodeIds: meta.shrunkIds,
      }),
      ctx.responseCharBudget,
    );
  },
};

// --- brain_neighbors -------------------------------------------------------

const neighborsSchema = z.object({
  id: z.string().min(1, "must not be empty"),
});

export const neighborsTool: ToolDef<typeof neighborsSchema> = {
  name: "brain_neighbors",
  description:
    "List a node's immediate neighbors: for each connecting edge, its type, direction (outgoing/incoming from the queried node), weight, and source system, plus the neighboring node's identity. An id naming a merged-away node resolves to its survivor before listing.",
  schema: neighborsSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const result = await getNeighbors(ctx.db, args.id);

    return boundResponse(
      result.neighbors,
      (n) => n.nodeId,
      (kept, meta) => ({
        requestedId: result.requestedId,
        canonicalId: result.canonicalId,
        resolvedFromMerge: result.canonicalId !== result.requestedId,
        neighbors: kept,
        truncated: meta.truncated,
        ...(meta.truncated
          ? {
              truncationNote: `The response-size budget was reached; ${meta.droppedIds.length} lower-weight neighbor(s) were dropped. Fetch their content with brain_get using the ids in droppedNodeIds.`,
            }
          : {}),
        droppedNodeIds: meta.droppedIds,
        shrunkNodeIds: meta.shrunkIds,
      }),
      ctx.responseCharBudget,
    );
  },
};

// --- brain_map -------------------------------------------------------------

const mapSchema = z.object({
  recentNodesLimit: z.number().int().positive().optional(),
});

export const mapTool: ToolDef<typeof mapSchema> = {
  name: "brain_map",
  description:
    "Summarize the brain: node types, source systems, and edge types in use with counts, plus the most recently updated nodes. Call this to orient before searching an unfamiliar store — it reveals the actual vocabulary in use, which full-text search alone will not.",
  schema: mapSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const defaultsUsed = { recentNodesLimit: args.recentNodesLimit ?? DEFAULT_RECENT_NODES_LIMIT };
    const summary = await getStoreSummary(ctx.db, { recentNodesLimit: args.recentNodesLimit });

    return boundResponse(
      summary.recentNodes,
      (n) => n.id,
      (kept, meta) => ({
        totalNodes: summary.totalNodes,
        totalEdges: summary.totalEdges,
        nodeTypes: summary.nodeTypes,
        sourceSystems: summary.sourceSystems,
        edgeTypes: summary.edgeTypes,
        recentNodes: kept,
        defaultsUsed,
        truncated: meta.truncated,
        ...(meta.truncated
          ? { truncationNote: `The response-size budget was reached; ${meta.droppedIds.length} recently-updated node(s) were dropped. Fetch them with brain_get using the ids in droppedNodeIds, or call brain_map again with a smaller recentNodesLimit.` }
          : {}),
        droppedNodeIds: meta.droppedIds,
        shrunkNodeIds: meta.shrunkIds,
      }),
      ctx.responseCharBudget,
    );
  },
};

// --- brain_history ---------------------------------------------------------

const historySchema = z.object({
  id: z.string().min(1, "must not be empty"),
  limit: z.number().int().positive().max(MAX_HISTORY_LIMIT).optional(),
  /** A revisionNo; only revisions strictly older than it are returned. Take it from a previous response's nextBefore. */
  before: z.number().int().positive().optional(),
  includeContent: z.boolean().optional(),
});

export const historyTool: ToolDef<typeof historySchema> = {
  name: "brain_history",
  description:
    "Return a node's revision history, newest first. Each revision carries its revisionNo, recordedAt, the ingest run that made it (id, sourceSystem, actor), changedFields (which of nodeType/title/content/metadata/mergedInto differ from the previous revision; the first revision lists every present field), and metadataChanges ({ key: { before, after } } for each top-level metadata key that changed). content is omitted unless includeContent is true; contentHash still shows whether it changed. History is per node as stored: a merged-away node's id returns its own revisions, including the one that merged it, not its survivor's. To page older revisions, call again with before set to the nextBefore from the previous response.",
  schema: historySchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const result = await getNodeHistory(ctx.db, args.id, {
      limit: args.limit,
      before: args.before ?? null,
      includeContent: args.includeContent ?? false,
    });

    // boundResponse drops from the tail, which for a newest-first list is
    // the OLDEST revisions — so hasMore/nextBefore are recomputed from
    // what is actually kept, not taken from core's result; otherwise the
    // cursor would skip every revision the budget dropped.
    return boundResponse(
      result.revisions,
      (r) => String(r.revisionNo),
      (kept, meta) => {
        const oldest = kept[kept.length - 1];
        const hasMore = result.hasMore || meta.droppedIds.length > 0;
        const nextBefore = hasMore && oldest ? oldest.revisionNo : null;

        const notes: string[] = [];
        if (hasMore) {
          notes.push(`Older revisions exist beyond this response; call brain_history again with before=${nextBefore} to continue.`);
        }
        if (meta.droppedIds.length > 0) {
          notes.push(
            `${meta.droppedIds.length} revision(s) were dropped to fit the response-size budget — the before cursor above already accounts for them; use a smaller limit or includeContent=false if content is what overflows.`,
          );
        }
        if (meta.shrunkIds.length > 0) {
          notes.push(`${meta.shrunkIds.length} revision(s) had oversized fields truncated in place.`);
        }

        return {
          id: result.nodeId,
          revisions: kept,
          hasMore,
          nextBefore,
          truncated: hasMore || meta.truncated,
          ...(notes.length > 0 ? { truncationNote: notes.join(" ") } : {}),
          droppedRevisionNos: meta.droppedIds.map(Number),
          shrunkRevisionNos: meta.shrunkIds.map(Number),
        };
      },
      ctx.responseCharBudget,
    );
  },
};

// --- brain_list ------------------------------------------------------------

const scalarSchema = z.union([z.string().max(MAX_PREDICATE_STRING_LENGTH), z.number().finite(), z.boolean(), z.null()]);
const predicateKeySchema = z.string().min(1).max(MAX_PREDICATE_KEY_LENGTH);
const predicateSchema = z.union([
  z.object({ key: predicateKeySchema, op: z.literal("equals"), value: scalarSchema }),
  z.object({ key: predicateKeySchema, op: z.literal("oneOf"), values: z.array(scalarSchema).min(1).max(MAX_ONE_OF_VALUES) }),
]);

const listSchema = z.object({
  nodeTypes: z.array(z.string().min(1)).min(1).max(MAX_LIST_NAMES).optional(),
  sourceSystems: z.array(z.string().min(1)).min(1).max(MAX_LIST_NAMES).optional(),
  updatedSince: z.string().datetime({ offset: true }).optional(),
  where: z.array(predicateSchema).max(MAX_LIST_PREDICATES).optional(),
  limit: z.number().int().positive().max(MAX_LIST_LIMIT).optional(),
  cursor: z.object({ updatedAt: z.string().min(1).max(64), id: z.string().min(1).max(64) }).optional(),
});

export const listTool: ToolDef<typeof listSchema> = {
  name: "brain_list",
  description:
    "List nodes by structure, with no search text: filter by nodeTypes, sourceSystems, updatedSince, and `where` predicates on top-level metadata keys " +
    "({ key, op: \"equals\", value } or { key, op: \"oneOf\", values: [...] }; values are strings, numbers, booleans, or null). Returns identity, title, and " +
    "metadata but never content (use brain_get for that), newest-updated first, canonical nodes only. Paged: when hasMore is true, call again with cursor set " +
    "to nextCursor. Typical use: brain_list with nodeTypes [\"work_item\"] and where [{ key: \"status\", op: \"equals\", value: \"open\" }].",
  schema: listSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const result = await listNodes(ctx.db, {
      nodeTypes: args.nodeTypes ?? null,
      sourceSystems: args.sourceSystems ?? null,
      updatedSince: args.updatedSince ?? null,
      where: (args.where as MetadataPredicate[] | undefined) ?? null,
      limit: args.limit,
      cursor: args.cursor ?? null,
    });

    return boundResponse(
      result.nodes,
      (n) => n.id,
      (kept, meta) => {
        // The budget drops from the tail (the oldest), so the cursor must
        // come from what was actually returned, not from core's page.
        const last = kept[kept.length - 1];
        const hasMore = result.hasMore || meta.droppedIds.length > 0;
        const nextCursor = hasMore && last ? last.cursor : null;
        const notes: string[] = [];
        if (hasMore) notes.push("More nodes match; call brain_list again with cursor set to nextCursor to continue.");
        if (meta.droppedIds.length > 0) notes.push(`${meta.droppedIds.length} node(s) were dropped to fit the response-size budget; nextCursor already accounts for them, or use a smaller limit.`);
        if (meta.shrunkIds.length > 0) notes.push(`${meta.shrunkIds.length} node(s) had oversized fields truncated in place.`);
        return {
          nodes: kept.map(({ cursor: _cursor, ...node }) => node),
          hasMore,
          nextCursor,
          truncated: hasMore || meta.truncated,
          ...(notes.length > 0 ? { truncationNote: notes.join(" ") } : {}),
          droppedNodeIds: meta.droppedIds,
          shrunkNodeIds: meta.shrunkIds,
        };
      },
      ctx.responseCharBudget,
    );
  },
};

// --- brain_ready -----------------------------------------------------------

const readySchema = z.object({
  specId: z.string().min(1).max(MAX_SPEC_ID_LENGTH).optional(),
  readyLimit: z.number().int().positive().max(MAX_READINESS_LIMIT).optional(),
  blockedLimit: z.number().int().positive().max(MAX_READINESS_LIMIT).optional(),
});

export const readyTool: ToolDef<typeof readySchema> = {
  name: "brain_ready",
  description:
    "The work-item readiness report: `ready` lists open work_item nodes with no open blocker (ordered by priority, then most recently updated); `blocked` lists open, " +
    "in-progress, or blocked items with the ids of their open blockers (a `blocks` edge whose source is not a closed work item; a merged-away duplicate counts as its " +
    "survivor); `cycleMemberIds` lists items (at most 500) that block themselves through other items and are never ready. Optional specId restricts the items reported, not the " +
    "blockers considered. Equivalent to `bd ready` plus `bd blocked`.",
  schema: readySchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const report = await getWorkItemReadiness(ctx.db, {
      specId: args.specId ?? null,
      readyLimit: args.readyLimit,
      blockedLimit: args.blockedLimit,
    });

    // One budget over both lists, ready first: boundResponse drops from the
    // tail, so blocked items go before ready ones, and the note names
    // whichever limit was actually cut. Items are flattened (not wrapped)
    // because the budget's in-place shrinking only knows top-level fields.
    type Tagged = ({ kind: "ready" } & ReadyWorkItem) | ({ kind: "blocked" } & BlockedWorkItem);
    const tagged: Tagged[] = [
      ...report.ready.map((item) => ({ kind: "ready" as const, ...item })),
      ...report.blocked.map((item) => ({ kind: "blocked" as const, ...item })),
    ];
    const untag = (id: string) => id.replace(/^(ready|blocked):/, "");

    return boundResponse(
      tagged,
      (t) => `${t.kind}:${t.id}`,
      (kept, meta) => {
        const ready = kept.filter((t) => t.kind === "ready").map(({ kind: _kind, ...item }) => item);
        const blocked = kept.filter((t) => t.kind === "blocked").map(({ kind: _kind, ...item }) => item);
        const droppedReadyIds = meta.droppedIds.filter((id) => id.startsWith("ready:")).map(untag);
        const droppedBlockedIds = meta.droppedIds.filter((id) => id.startsWith("blocked:")).map(untag);
        const notes: string[] = [];
        if (droppedReadyIds.length > 0) notes.push(`${droppedReadyIds.length} lower-priority ready item(s) were dropped to fit the response-size budget; call again with a smaller readyLimit, or brain_list them with a status predicate.`);
        if (droppedBlockedIds.length > 0) notes.push(`${droppedBlockedIds.length} blocked item(s) were dropped to fit the response-size budget; call again with a smaller blockedLimit.`);
        if (meta.shrunkIds.length > 0) notes.push(`${meta.shrunkIds.length} item(s) had oversized fields truncated in place.`);
        return {
          ready,
          readyHasMore: report.readyHasMore || droppedReadyIds.length > 0,
          blocked,
          blockedHasMore: report.blockedHasMore || droppedBlockedIds.length > 0,
          cycleMemberIds: report.cycleMemberIds,
          truncated: meta.truncated,
          ...(notes.length > 0 ? { truncationNote: notes.join(" ") } : {}),
          droppedReadyIds,
          droppedBlockedIds,
          shrunkNodeIds: meta.shrunkIds.map(untag),
        };
      },
      ctx.responseCharBudget,
    );
  },
};

// --- brain_transcript ------------------------------------------------------

const transcriptSchema = z.object({
  meetingId: z.string().uuid().optional(),
  cursor: z.string().min(1).max(500).optional(),
  limit: z.number().int().positive().max(MAX_TRANSCRIPT_LIMIT).optional(),
});

/**
 * brain_transcript (brain-mcp spec, "Transcript tool"). The response budget
 * is applied so it never loses an utterance a poller needs:
 *   - tail (no cursor): bounded newest-first, so the budget drops the
 *     OLDEST utterances, which a tail read does not promise; the cursor is
 *     core's (the meeting's newest change), unaffected by what was dropped.
 *   - changed-since (cursor): core's cursor sits after the last row it
 *     returned, so dropping any row would skip it forever. Instead the read
 *     is repeated with half the limit until it fits, and `hasMore` tells
 *     the caller to keep polling.
 */
/** The text with `(?)` after each uncertain word; the entries ride along unchanged. */
function markUncertain(u: TranscriptUtterance): TranscriptUtterance {
  return u.uncertain === undefined || u.uncertain.length === 0 ? u : { ...u, text: renderUncertain(u.text, u.uncertain) };
}

export const transcriptTool: ToolDef<typeof transcriptSchema> = {
  name: "brain_transcript",
  description:
    "Read a live or past meeting transcript written by the breakdown recorder: the meeting (id, title, mode call|solo, status recording|ended, occurred_at, ended_at) and its " +
    "utterances in spoken order (speaker — 'me' is the person running the recorder; on the call side each voice is 'speaker-1', 'speaker-2', … numbered in the order first heard and stable " +
    "for the meeting, or 'others' when no voice label was available (older meetings, or before the speaker model loaded) — plus stream, text, occurred_at, ended_at, and final: " +
    "false means the segment is still being spoken and its text may change). A word the speech engine was unsure of is shown as word(?) in text and listed in " +
    "`uncertain` [{index, word, offset, duration, score 0-1, clip?}]: clip is a local audio file of about 2 s around the word, deleted after 7 days, so a missing file " +
    "means it expired. With no meetingId it reads the meeting that started most recently. Without a cursor it returns " +
    "the newest utterances (up to limit, default " + DEFAULT_TRANSCRIPT_LIMIT + "). To follow a live meeting, pass back the returned cursor on each call: you then receive only " +
    "utterances created or changed since your last call (a partial that became final comes back with its final text). Find older meetings with brain_list nodeTypes [\"meeting\"].",
  schema: transcriptSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const query = {
      ...(args.meetingId === undefined ? {} : { meetingId: args.meetingId }),
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
    };
    let limit = args.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
    let result: Transcript = await getTranscript(ctx.db, { ...query, limit });

    const envelope = (kept: TranscriptUtterance[], meta: { truncated: boolean; droppedIds: string[]; shrunkIds: string[] }, hasMore: boolean) => {
      const notes: string[] = [];
      if (meta.droppedIds.length > 0) notes.push(`${meta.droppedIds.length} older utterance(s) were dropped to fit the response-size budget; pass a smaller limit to see fewer at a time.`);
      if (meta.shrunkIds.length > 0) notes.push(`${meta.shrunkIds.length} utterance(s) had oversized text truncated in place; brain_get has the full text.`);
      if (hasMore && args.cursor !== undefined) notes.push("More changed utterances remain; call again with the returned cursor.");
      return {
        meeting: result.meeting,
        utterances: kept.map(markUncertain),
        cursor: result.cursor,
        hasMore,
        truncated: meta.truncated,
        ...(notes.length > 0 ? { truncationNote: notes.join(" ") } : {}),
      };
    };

    if (args.cursor === undefined) {
      return boundResponse(
        [...result.utterances].reverse(),
        (u) => u.id,
        (kept, meta) => envelope([...kept].reverse(), meta, result.hasMore || meta.droppedIds.length > 0),
        ctx.responseCharBudget,
      );
    }

    for (;;) {
      const fits = boundResponse(result.utterances, (u) => u.id, (_kept, meta) => meta.droppedIds.length === 0, ctx.responseCharBudget);
      if (fits || limit === 1) break;
      limit = Math.max(1, Math.floor(limit / 2));
      result = await getTranscript(ctx.db, { ...query, limit });
    }
    return boundResponse(result.utterances, (u) => u.id, (kept, meta) => envelope(kept, meta, result.hasMore), ctx.responseCharBudget);
  },
};

// --- brain_vocabulary --------------------------------------------------------

/**
 * Mirrors POST /vocabulary/slice's body for the advertised JSON schema;
 * core's `resolveVocabularySliceInput` is still the validation of record,
 * so the tool and the route cannot drift (vocabulary-slice.ts).
 */
const vocabularySchema = z.object({
  meetingId: z.string().min(1).max(64).optional(),
  title: z.string().max(MAX_SLICE_TITLE_LENGTH).optional(),
  attendees: z.array(z.object({ email: z.string().min(1).max(254), name: z.string().min(1).max(200).optional() }).strict()).max(100).optional(),
  hints: z.array(z.string().max(MAX_SLICE_HINT_LENGTH)).max(MAX_SLICE_HINTS).optional(),
  maxTerms: z.number().int().min(1).max(MAX_SLICE_MAX_TERMS).optional(),
  maxChars: z.number().int().min(MIN_SLICE_MAX_CHARS).max(MAX_SLICE_MAX_CHARS).optional(),
});

export const vocabularyTool: ToolDef<typeof vocabularySchema> = {
  name: "brain_vocabulary",
  description:
    "Preview the vocabulary the live recorder will give Whisper for a meeting — exactly what POST /vocabulary/slice answers for the same input. Pass the recorder's meetingId " +
    "(title and attendees then come from its brain_set_meeting_context node, else the meeting's own title), and/or an explicit title, attendees [{email, name?}], and hints. " +
    "Returns `prompt` (terms joined by \", \"), `terms` [{term, tier: correction|context|global, reason}], `context` (meetingFound, title, titleFrom, attendeeCount), the caps " +
    `applied (maxTerms default 24, max ${MAX_SLICE_MAX_TERMS}; maxChars default 400, max ${MAX_SLICE_MAX_CHARS}), how many candidates the caps dropped, and minedAt (when ` +
    "pnpm ingest:vocabulary last ran). Corrections (brain_correct_transcript) always come first; then mined terms found in nodes matching the meeting; then the most-used recent " +
    "terms. A mined term can be kept out of every slice by setting excluded: true on its vocabulary_term node.",
  schema: vocabularySchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    // Bounded by construction (≤ 60 terms, each with a one-line reason), far under the response budget.
    return { ...(await getVocabularySlice(ctx.db, args, ctx.vocabularyScope ?? {})) };
  },
};

export const readTools: ToolDef[] = [searchTool, getTool, neighborsTool, mapTool, historyTool, listTool, readyTool, transcriptTool, vocabularyTool];
