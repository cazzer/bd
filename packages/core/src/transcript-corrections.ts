// Transcript corrections (transcription-vocabulary, design.md decision 4):
// "cherubles was chain of custody", said by the person to their own Claude
// session and written as evidence, the strongest signal the vocabulary
// slice has.
//
//   transcript_correction  node_type 'transcript_correction', the writing
//                          run's source system ('agent' from MCP),
//                          external_id 'correction:<utterance id>:<heard key>'
//                          — one per heard text per utterance, so correcting
//                          the same mistake again updates it in place
//                          title = '<heard> → <meant>'
//                          metadata { heard, meant, occurred_at }
//                          one `corrects` edge correction -> the utterance
//
// The utterance itself is never changed: the raw transcript stays what
// Whisper heard, the correction lies over it. (The recorder owns that node,
// and a late re-send would overwrite a patched text anyway.)
//
// `correctTranscript` refuses a target that is not an utterance, and a
// `heard` the utterance's text does not contain (compared case-insensitively,
// whitespace collapsed): a correction pinned to the wrong utterance is the
// mistake this guards against. `normalizeTranscriptCorrectionMetadata` is
// the metadata contract, applied by every writer (`brain_write` for this
// node type too), never by the database.

import type { Database } from "@breakdown/db";
import { sql } from "drizzle-orm";
import { unsafeBuildUpsertEdgesQuery, unsafePrepareEdges, unsafeWrapEdgeWriteError, type UpsertEdgeRow } from "./edges.js";
import { InvalidTranscriptCorrectionError, NodeUpsertFailedError } from "./errors.js";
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

export const TRANSCRIPT_CORRECTION_NODE_TYPE = "transcript_correction";
export const CORRECTS_EDGE_TYPE = "corrects";
export const MAX_CORRECTION_TEXT_LENGTH = 100;

/** The recorder's utterance node type (add-meeting-recorder), named by value only. */
const RECORDER_UTTERANCE_NODE_TYPE = "utterance";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function collapse(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The correction contract (module header). Pure. `heard` and `meant` are
 * trimmed, 1-100 characters, and must differ ignoring case; other keys pass
 * through (`occurred_at` is normalized by the caller, as every writer does).
 */
export function normalizeTranscriptCorrectionMetadata(metadata: Record<string, unknown> | undefined, options: { itemLabel?: string } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(metadata ?? {}) };
  for (const field of ["heard", "meant"] as const) {
    const value = out[field];
    if (typeof value !== "string") throw new InvalidTranscriptCorrectionError(field, value, "is required: a string", options.itemLabel);
    const trimmed = value.trim().replace(/\s+/g, " ");
    if (trimmed.length === 0 || trimmed.length > MAX_CORRECTION_TEXT_LENGTH) {
      throw new InvalidTranscriptCorrectionError(field, value, `must be 1-${MAX_CORRECTION_TEXT_LENGTH} characters after trimming`, options.itemLabel);
    }
    out[field] = trimmed;
  }
  if (collapse(out["heard"] as string) === collapse(out["meant"] as string)) {
    throw new InvalidTranscriptCorrectionError("meant", out["meant"], "must differ from heard", options.itemLabel);
  }
  return out;
}

export interface CorrectTranscriptInput {
  utteranceId: string;
  heard: string;
  meant: string;
}

export interface CorrectTranscriptResult {
  id: string;
  externalId: string;
  action: NodeUpsertAction;
  /** The canonical utterance the correction points at (a merged-away id resolves to its survivor). */
  utteranceId: string;
  heard: string;
  meant: string;
}

/** Writes one correction and its `corrects` edge in one transaction (module header). */
export async function correctTranscript(db: Database, run: IngestRunHandle, input: CorrectTranscriptInput): Promise<CorrectTranscriptResult> {
  const requested = typeof input.utteranceId === "string" ? input.utteranceId.trim().toLowerCase() : "";
  if (!UUID_RE.test(requested)) throw new InvalidTranscriptCorrectionError("utteranceId", input.utteranceId, "must be an utterance node id (a UUID)");
  const base = normalizeTranscriptCorrectionMetadata({ heard: input.heard, meant: input.meant });

  const found = await db.execute<{ id: string; node_type: string; content: string; occurred_at: string | null }>(sql`
    SELECT r.id, r.node_type, r.content, r.metadata->>'occurred_at' AS occurred_at
    FROM resolved_nodes r
    WHERE r.id = (SELECT coalesce(n.merged_into, n.id) FROM nodes n WHERE n.id = ${requested}::uuid)
  `);
  const utterance = found.rows[0];
  if (!utterance) throw new InvalidTranscriptCorrectionError("utteranceId", input.utteranceId, "names no node");
  if (utterance.node_type !== RECORDER_UTTERANCE_NODE_TYPE) {
    throw new InvalidTranscriptCorrectionError("utteranceId", input.utteranceId, `names a ${JSON.stringify(utterance.node_type)} node, not an utterance`);
  }
  const heard = base["heard"] as string;
  const meant = base["meant"] as string;
  if (!collapse(utterance.content).includes(collapse(heard))) {
    throw new InvalidTranscriptCorrectionError("heard", heard, "does not appear in that utterance's text; pick the utterance where it was said");
  }

  const metadata = normalizeOccurredAt({ ...base, occurred_at: utterance.occurred_at ?? undefined }, { itemLabel: "transcript correction" });
  const externalId = `correction:${utterance.id}:${collapse(heard)}`;
  const preparedNodes = unsafePrepareNodes(
    [
      {
        nodeType: TRANSCRIPT_CORRECTION_NODE_TYPE,
        sourceSystem: run.sourceSystem,
        externalId,
        title: `${heard} → ${meant}`,
        content: `Heard "${heard}", meant "${meant}".`,
        metadata,
      },
    ],
    DEFAULT_MAX_CONTENT_LENGTH,
    DEFAULT_MAX_METADATA_LENGTH,
    DEFAULT_MAX_TITLE_LENGTH,
  );

  return db.transaction(async (tx) => {
    let nodeRows: { rows: UpsertNodeRow[] };
    try {
      nodeRows = await tx.execute<UpsertNodeRow>(unsafeBuildUpsertNodesQuery(preparedNodes, run.id));
    } catch (err) {
      throw unsafeWrapNodeWriteError(err, preparedNodes);
    }
    const node = nodeRows.rows[0];
    if (!node) throw new NodeUpsertFailedError(`correctTranscript: upsert returned no row for ${externalId}`, 0, 0);

    const preparedEdges = unsafePrepareEdges([{ srcId: node.id, dstId: utterance.id, edgeType: CORRECTS_EDGE_TYPE, sourceSystem: run.sourceSystem }]);
    try {
      await tx.execute<UpsertEdgeRow>(unsafeBuildUpsertEdgesQuery(preparedEdges, run.id));
    } catch (err) {
      throw unsafeWrapEdgeWriteError(err, preparedEdges);
    }
    return { id: node.id, externalId, action: node.action, utteranceId: utterance.id, heard, meant };
  });
}
