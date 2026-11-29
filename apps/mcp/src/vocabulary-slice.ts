// POST /vocabulary/slice (transcription-vocabulary; design.md decision 6):
// the live recorder's read at meeting start and about every 2 minutes after —
// a short ranked term list for Whisper's prompt. Core's
// `getVocabularySlice` does the work; validation is core's
// `resolveVocabularySliceInput` alone (brain_vocabulary calls the same), so
// the route and the tool cannot drift.
//
// Request (all optional): { meetingId, title, attendees: [{ email, name? }],
// hints: [string], maxTerms (1-60, default 24), maxChars (50-1000, default
// 400) }. The recorder normally sends only its meeting id; a session's
// brain_set_meeting_context supplies title and attendees. Body fields win.
//
// Response 200: { prompt, terms: [{ term, tier, reason }], context:
// { meetingFound, title, titleFrom, attendeeCount }, maxTerms, maxChars,
// dropped, minedAt }. An unknown meetingId is not an error (the recorder's
// first batch may not have landed yet). 400 { error: "<field>: <why>" } for a
// bad body. A read: allowed when the server is read-only, writes nothing.
//
// Recorder guidance: call with a ~1 s timeout; on any failure keep the last
// good prompt (or the static list); prefix pinned names, encode, and truncate
// by tokens; apply a new prompt from the next chunk on.
//
// http-server.ts owns the transport: admission (core admission.ts: a
// loopback peer needs no token, anyone else a client token), method check, and the size-capped
// body read all run before this. This module turns a body into a status and
// a JSON answer.

import { getVocabularySlice, InvalidVocabularySliceError, type VocabularySliceOptions } from "@breakdown/core";
import type { Database } from "@breakdown/db";

export const VOCABULARY_SLICE_PATH = "/vocabulary/slice";
/** Far above a real request (a title, ≤ 100 attendees, ≤ 20 hints). */
export const MAX_VOCABULARY_BODY_BYTES = 64 * 1024;

export interface VocabularySliceAnswer {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Answers one already-read body. Throws only for a failure that is not the
 * caller's (a database error), which http-server.ts turns into a 500.
 * `scope` is for tests only: it narrows every read to their own rows.
 */
export async function answerVocabularySlice(body: Buffer, options: { db: Database; scope?: VocabularySliceOptions }): Promise<VocabularySliceAnswer> {
  let parsed: unknown;
  const text = new TextDecoder().decode(body);
  try {
    parsed = text.trim().length === 0 ? {} : JSON.parse(text);
  } catch {
    return { status: 400, body: { error: "body: is not valid JSON" } };
  }
  try {
    const slice = await getVocabularySlice(options.db, parsed, options.scope ?? {});
    return { status: 200, body: { ...slice } };
  } catch (err) {
    if (err instanceof InvalidVocabularySliceError) return { status: 400, body: { error: err.message } };
    throw err;
  }
}
