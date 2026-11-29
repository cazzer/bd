// POST /ingest/recorder (add-meeting-recorder; meeting-transcripts spec,
// "Loopback ingest endpoint"; design.md decision 6). The live recorder
// (apps/recorder) posts one batch of utterances plus their meeting here
// every ~1.5 s; core's `writeRecorderBatch` validates and writes it.
//
// Why on the MCP HTTP server and not the web server: this server is the
// always-on launchd service (`dev.breakdown.brain`), while the web server
// runs only under `pnpm dev` — a recording must not depend on the editor
// being open. Why a plain route and not an MCP tool: the recorder is a
// fire-and-forget poster, not a model session, and its writes are
// attributed to the `recorder` source system, not `agent`.
//
// http-server.ts owns the transport: admission (core admission.ts: a
// loopback peer needs no token, anyone else a client token; a hangar
// session's token is refused before the body is read), the method check, and the size-capped
// body read all run before this. A token-admitted batch's run names that
// client (`<client> via recorder`). This module turns a body
// into a status and a JSON answer, and nothing else. Validation is core's
// `normalizeRecorderBatch` alone — no second schema here to drift from it.

import {
  ContentTooLargeError,
  InvalidNodeContentError,
  InvalidNodeInputError,
  InvalidRecorderBatchError,
  MetadataTooLargeError,
  TitleTooLargeError,
  RECORDER_ACTOR,
  writeRecorderBatch,
} from "@breakdown/core";
import type { Database } from "@breakdown/db";

export const RECORDER_INGEST_PATH = "/ingest/recorder";
/** Far above a real batch (≤ 500 utterances of speech); the server-wide cap is 16 MiB. */
export const MAX_RECORDER_BODY_BYTES = 1024 * 1024;

export interface RecorderIngestOptions {
  db: Database;
  readOnly: boolean;
  /** Tests only; default `recorder`. */
  sourceSystem?: string;
  /** The client token that admitted the request (http-server.ts), or null/absent for a tokenless loopback request. Never from the body. */
  client?: string | null;
}

export interface RecorderIngestAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** Errors that mean the batch itself is wrong: retrying it can never succeed, so the recorder drops it on 400. */
function isCallerError(err: unknown): boolean {
  return (
    err instanceof InvalidRecorderBatchError ||
    err instanceof InvalidNodeInputError ||
    err instanceof InvalidNodeContentError ||
    err instanceof ContentTooLargeError ||
    err instanceof TitleTooLargeError ||
    err instanceof MetadataTooLargeError
  );
}

/**
 * Answers one already-read body. Throws only for a failure that is not the
 * caller's (a database error), which http-server.ts turns into a 500 —
 * the recorder retries those.
 */
export async function answerRecorderIngest(body: Buffer, options: RecorderIngestOptions): Promise<RecorderIngestAnswer> {
  if (options.readOnly) {
    return { status: 403, body: { error: "this brain server is read-only (BRAIN_READ_ONLY); recorder batches are refused" } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { status: 400, body: { error: "body is not valid JSON" } };
  }
  try {
    const result = await writeRecorderBatch(options.db, parsed, {
      ...(options.sourceSystem === undefined ? {} : { sourceSystem: options.sourceSystem }),
      ...(options.client == null ? {} : { actor: `${options.client} via ${RECORDER_ACTOR}` }),
    });
    return { status: 200, body: { ...result } };
  } catch (err) {
    if (isCallerError(err)) return { status: 400, body: { error: (err as Error).message } };
    throw err;
  }
}
