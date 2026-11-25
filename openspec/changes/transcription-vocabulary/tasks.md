## 1. Extractor

- [x] 1.1 `packages/core/src/vocabulary.ts`: `extractTerms(texts)`, pure: noise stripping, clause split, tokenizer, acronym/proper/phrase classification, cohesion, plural folding, per-candidate counts (frequency, source ids, per-type counts, latest `updated_at`), display form = most common surface form (design.md decision 1). Module header states the contract and the "no model" rule
- [x] 1.2 Fixture texts in `fixtures/vocabulary/corpus.json` (as `TermSource` records, not markdown files): inbox-item-shaped markdown with the template labels, Fathom-style quotes and timestamps, URLs, code spans, ids like `bd-55t`, sentence-initial capitals, `K-L-M`/`MK's`/`C&S`
- [x] 1.3 Tests: domain phrases, acronyms, and proper nouns are found; template labels, URLs, ids, and sentence-initial words are not; `rest times` folds into `rest time`; low-cohesion `next week` is dropped; same input → same output

## 2. Loader and `vocabulary_term` contract

- [x] 2.1 `mineVocabulary(db, options)`: page canonical nodes (keyset, 1,000 per page) minus the excluded node types, fold counts, apply thresholds, boilerplate guard, and the 2,000 cap (design.md decision 2). Thresholds are exported constants
- [x] 2.2 Term node contract and writer: `term:<key>` external ids, metadata per design.md decision 3, stale terms zeroed, `excluded` carried over, one `upsertNodes` call under one ingest run (`vocabulary`, actor `ingest-vocabulary`), run closed with counts or the error
- [x] 2.3 `packages/core/src/ingest-vocabulary.ts` script, a `ingest:vocabulary` script in the core package, a root `pnpm ingest:vocabulary`, and the summary printed (created/updated/unchanged, zeroed, kept/dropped counts)
- [x] 2.4 Tests (own source systems in the shared test DB): first load writes terms; re-run is all unchanged with no revision; a removed mention zeroes the term; `excluded` survives; utterances and template labels never become terms; a one-node word is dropped

## 3. Corrections

- [x] 3.1 `normalizeTranscriptCorrectionMetadata` (heard/meant trimmed, 1-100 chars, different; `occurred_at` canonical), with an `InvalidTranscriptCorrectionError` naming the item and field
- [x] 3.2 `correctTranscript(db, run, { utteranceId, heard, meant })`: resolve through `merged_into`, require `utterance`, require `heard` in the content (case-insensitive, whitespace collapsed), then upsert node and `corrects` edge in one transaction (design.md decision 4)
- [x] 3.3 `brain_write` applies the correction contract to `transcript_correction` items. New write tool `brain_correct_transcript` in `apps/mcp/src/tools/write.ts`, refused read-only
- [x] 3.4 Tests: correction stored with edge and utterance untouched; heard not in utterance refused; non-utterance and unknown ids refused; re-correction updates in place with a revision; malformed correction through `brain_write` refuses the batch
- [x] 3.5 Meeting context (design.md decision 7): `normalizeMeetingContextMetadata` (`calendar_title`, `attendees`, `calendar_event_id`, `occurred_at`, reserved `speakers` map stored only; at least one of title/attendees/speakers), `setMeetingContext(db, run, input)` resolving the meeting by recorder UUID or node id, then reading the stored context `FOR UPDATE`, merging by field (omitted keeps, null removes), and upserting node `meeting-context:<uuid>` plus an `about` edge in one transaction. `brain_write` applies the contract to `meeting_context` items. New write tool `brain_set_meeting_context`, refused read-only
- [x] 3.6 Tests: context stored with edge and meeting node untouched; re-set updates in place with a revision; speakers-only call keeps the calendar fields; `null` removes a field; malformed speaker entry refused naming `speakers`; speakers do not change the slice; bad attendee email refused naming `attendees`; unknown meeting refused; a later recorder-shaped meeting upsert leaves the context intact

## 4. Slice

- [x] 4.1 `getVocabularySlice(db, input)`: input validation and defaults, meeting + context resolution (recorder UUID or node id; body fields win; unknown meeting is not an error; the `context` block in the answer), corrections statement (same-meeting corrections first), context words, context-node statement (bound parameters, `plainto_tsquery` OR-ed), context and global tiers, merge under `maxTerms`/`maxChars`, reasons, `dropped`, `minedAt` from the latest successful `vocabulary` ingest run (design.md decision 5)
- [x] 4.2 Tests: corrections first, with same-meeting then context-matched corrections before the rest; `meetingId` alone takes the title and attendees from the context node; body title wins; unknown meeting answers with `meetingFound: false`; a never-mined correction beats a ubiquitous context term; `heard` never appears; excluded and zero-count terms skipped; caps hold, including corrections alone overflowing; no context gives corrections + global; empty store gives an empty answer; out-of-range caps refused naming the field

## 5. Read contract on the MCP server

- [x] 5.1 Send the request/response shape (design.md decision 6) to foreman: `herdr agent prompt foreman "…"` (the first shape sent 2026-11-25; the revision with `meetingId` and the context node sent after the contract change)
- [x] 5.2 `apps/mcp/src/vocabulary-slice.ts` (`VOCABULARY_SLICE_PATH`, `answerVocabularySlice`, 64 KiB body cap, shared zod schema) and the route in `http-server.ts` after `/healthz`, with the dispatch-order header comment updated
- [x] 5.3 Read tool `brain_vocabulary` in `apps/mcp/src/tools/read.ts` using the same schema and function, inside the response budget
- [x] 5.4 Tests: `200` with the documented fields, `context` included; `400` names the field, including a non-UUID `meetingId`; `405` on GET; `403` for a foreign Origin; answers under `BRAIN_READ_ONLY`; the tool and the route return the same slice for the same input
- [x] 5.5 Docs: README section on vocabulary (loader, corrections, meeting context, endpoint, recorder guidance), the CLAUDE.md loaders paragraph gains `pnpm ingest:vocabulary` under `vocabulary`, and the brain server instructions mention the two tools

## 6. Live check and close

- [x] 6.1 Run `pnpm ingest:vocabulary` against the live brain. Inspect the top terms and the drop counts, tune thresholds if generic phrases dominate, and record the final values and counts here
  - 2026-11-25, live brain: 1,441 written nodes scanned in ~300 ms. The first run kept 966 terms; the run after tuning keeps 816 (171 acronyms, 452 proper, 193 phrases). Re-run is all unchanged.
  - Tuning applied against live output: `share`/`time` removed from the phrase-edge list (they blocked "chain of custody"/"rest time"); hyphen-prefix words (bi, non, self, …) and filler verbs (ensure, worth, leaned, …) added to it; `DM'd`-style apostrophes are not acronyms; `Wi-Fi`-style capitalized compounds stay whole; time-zone and chat acronyms (DM, ID, ET, EST, …) stoplisted; boilerplate share raised 30% → 60% (design.md decision 2); capitalized runs that end in, or mostly consist of, ordinary lowercase words ("Quillfern Ad", "Bag Sealing Follow", "Office Hours") rejected, which zeroed 156 earlier terms
- [x] 6.2 Write the sample call's corrections through `brain_correct_transcript` on its utterances (cherubles → chain of custody, C&S partners → CSA, rust times → rest times, where the heard text is present). Then set the sample call's meeting context through `brain_set_meeting_context` (calendar title and attendees from the 11/24 event, if a calendar lookup finds it, otherwise a stand-in Quillfern title). Call `POST /vocabulary/slice` on a worktree server with only `meetingId`. Confirm the corrections lead, chain of custody / CSA / rest time-style terms are present, no heard form appears, and the answer is under both caps. Measure 100 back-to-back requests (p50 < 50 ms, p99 < 200 ms; design.md decision 8). Record the prompt and timings here
  - Calendar lookup: the matching 11/24 calendar event (7 attendees). The recording started at 2:56 PM. Context written via `setMeetingContext`; corrections on the three utterances holding the heard forms, under an `agent` run with actor `crew breakdown-vocab (transcription-vocabulary live check)`
  - `POST /vocabulary/slice {"meetingId": …}` on a worktree server (:5391): context `{meetingFound: true, titleFrom: calendar, attendeeCount: 7}`; prompt (197 chars, 24 terms): the three corrections first, then attendee names, organization and tool names, and domain phrases. No heard form appears. With caps at 60/1000, the domain phrases are all in
  - 100 back-to-back requests: p50 33.0 ms, p90 34.8, p99 39.6, max 60.3
  - Observation for dogfooding: at the default cap, attendee names fill most context slots before domain phrases like batch size. Weighting phrases over names is a tuning follow-up, not done here
- [x] 6.3 `pnpm check` and `openspec validate transcription-vocabulary --strict` green. One local commit per finished group; no push
  - `openspec validate --strict` is green. Typecheck is green. 1,759 of 1,760 vitest tests and 183 of 183 `bin/` node tests pass. The one failure, `startup.test.ts` "is launched by .mcp.json", predates this change: `.mcp.json` has had an empty `mcpServers` since 66930f5 (shared-mcp-server 4), and this change does not touch it. Committed as one implementation commit after the proposal commit
- [x] 6.4 Update work item `192c2c0c-8851-42b5-a42d-37948b0ff143` through `brain_update_work_item` (tracking is in brain work items, not beads), and report done/blocked to foreman
  - Reported done to foreman on 2026-11-25. Work item left `in_progress` for foreman to close on merge
