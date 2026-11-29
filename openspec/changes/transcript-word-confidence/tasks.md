# Tasks

## 1. Contract: uncertain words (TypeScript)

- [x] 1.1 `packages/core/src/meetings.ts`: optional `uncertain` on a posted utterance, validated per spec (≤ 8, index int ≥ 0, word 1-100, offset/duration finite ≥ 0, score 0-1, clip ≤ 1000), stored as metadata `uncertain` only when non-empty, returned by `getTranscript`; header doc updated; verify core tests: stored and read back, bad score → `InvalidRecorderBatchError` naming `utterances[0].uncertain[0].score`, a final without the list clears it, content unchanged
- [x] 1.2 `brain_transcript`: `renderUncertain` marks `word(?)` before trailing punctuation, ignores out-of-range indexes, returns `uncertain`; description updated (marks, clip paths expire after 7 days); verify tool tests for the spec scenarios and an old utterance returned unchanged

## 2. Engine words and uncertain selection (Swift)

- [x] 2.1 RecorderCore: `Transcription { text, words }` returned by `Transcriber`; fakes and Apple Speech return no words; `UncertainWords.select(words:text:threshold:max:)` matches into the cleaned text (decision 3), skips one-character and punctuation words, keeps the 8 lowest; verify unit tests: repeated word resolves in order, unmatched word dropped, cap and order, empty for a clear line
- [x] 2.2 Whisper engine: `wordTimestamps` on finals, words from `WordTiming`, fallback from `tokenLogProbs` when timings are missing (decision 2); verify on the replay fixture that words come back with timings
  - Not needed: the turbo CoreML model exports alignment weights, so `WordTiming` came back on every final; the `tokenLogProbs` fallback was not built (design decision 2 stays as the plan if a model without alignment heads is used)

## 3. Clips (Swift)

- [x] 3.1 `ClipStore`: cut `[mid − 1 s, mid + 1 s]` clamped to the chunk, write 16 kHz 16-bit WAV at `clips/<meeting>/<key>-<index>.wav`, `sweep(olderThan:now:)` deletes by modification date and removes empty folders, touches nothing outside `clips/`; verify unit tests with a temp folder and injected dates: an 8-day-old clip is deleted, a 6-day-old one kept, a foreign file outside `clips/` untouched, clip length ≤ 2 s
- [x] 3.2 Pipeline: finals carry `uncertain` with clip paths into `PendingUtterance` and `IngestPayload`; partials never do; `uncertainty.clips: false` writes none; app sweeps at launch and hourly; verify a pipeline test with a fake engine returning one low word: payload has one entry and one file exists

## 4. Vocabulary from the brain (Swift)

- [x] 4.1 `RecorderSettings.vocabulary` and `uncertainty` (lenient decoding, clamped caps); remove `Vocabulary.defaults` and `ensureFile`; legacy `vocabulary.json` only when `fallback` is absent; prompt building with pinned first, case-insensitive de-dup, whole-term cut to 200 tokens (token counter injected); verify unit tests: empty default, legacy file used only without the setting, pinned order, cut drops trailing terms
- [x] 4.2 `VocabularyClient` + `MeetingVocabulary`: 1 s timeout, refresh every `refreshSeconds`, keep last good, fallback before the first success, push to the engine provider; engines rebuild prompt tokens and the echo word set under the gate; verify tests with a stub URLProtocol: success, timeout → fallback, failure after success keeps the slice, refresh picks up a change
- [x] 4.3 Menu "Edit settings…" opens `settings.json` (created as `{}`); README settings section documents `vocabulary` and `uncertainty`, examples use neutral names, no organization names anywhere in `apps/recorder` (`grep -ri` for the old list returns nothing); verify documented JSON parses through `RecorderSettings.load`

## 5. Replay

- [x] 5.1 `FileMode`: slice from the ingest server's origin, `--no-vocabulary`, `--keep-clips` (else clips go to a temp folder removed at exit), prints vocabulary source and `word(score)` per line; `make-fixtures.sh` gains `uncertain.m4a` (invented names); verify a replay into a throwaway DB shows marks in `brain_transcript` and leaves no clips without `--keep-clips`

## 6. Verification

- [x] 6.1 Fixture replay: uncertain words found per line, threshold check (how many clearly-said words fall under the threshold), clips present with `--keep-clips` and swept when back-dated; record here
  - 2026-11-29, `uncertain.m4a` (3 TTS sentences, invented names, pink noise) and `voices.m4a` (9 clear TTS lines): invented names scored 0.63-0.75 (Quervex, Talisandra, Zephyr) and the misheard "in" of "Zephyrion" 0.38-0.46; clear words mostly 0.95-1.00, with a few clear ones at 0.53-0.77 ("Good.", "finance.", "three", "30"). At 0.5 none of the names were caught, so the default is 0.8: every invented name caught, about 4 clear words in 120 flagged
  - Throwaway DB: stored content plain, `brain_transcript` returned "Zephyr in(?) numbers" with the entry; the clip is 2.000 s, 16 kHz Int16 WAV, at `clips/<meeting>/system-0-20.wav`; without `--keep-clips` the temp folder is gone after the run. Sweep by back-dated modification time is covered by `ClipStore` unit tests (8-day clip deleted, 6-day kept, files outside `clips/` untouched); the test clip was deleted by hand
- [x] 6.2 Slice end to end on a throwaway DB: a correction written mid-replay reaches the prompt at the next refresh; server stopped → fallback, recording continues
  - 2026-11-29, 1x replay of `voices.m4a` + `uncertain.m4a` with `refreshSeconds` 30 against a throwaway server: first slice empty (no mined terms) → no prompt; `brain_correct_transcript` heard "rollout" meant "Quorvex" written at 4 s; the refresh 30 s later applied `[Quorvex]`, and when the name was spoken at 45 s Whisper wrote "Quorvex" (it wrote "Quervex", flagged 0.63, in the run without the correction). Lines already final were unchanged
  - Found on the way: an empty slice replaced a machine's fallback list with nothing; an empty answer now keeps the fallback (spec scenario "A brain with no terms yet")
  - Server unreachable at start, timeout, failure after success, and refresh are covered by `MeetingVocabulary` tests with a scripted endpoint (a hung endpoint falls back in under 1 s)
- [x] 6.3 1x replay latency of finals with word timestamps (p50/p90/max) against 3.2 of tunable-line-segmentation; if p90 > 5 s apply the decision 2 fallback behind a setting
  - 2026-11-29, same 60 s fixture at 1x, same 14-term prompt, nothing else running: before (2e5a70c) p50 2.2 s, p90 2.5 s; after (word timing on finals) p50 2.1 s, p90 2.6 s. No measurable cost, so no setting. With no prompt: p50 1.3 s, p90 1.6 s over 12 finals
  - Found, not fixed here: with a prompt the sentence-end close often misses. The probe partial 0.3 s into a pause decodes more slowly with prompt tokens and lands after speech resumes (0.8 s gaps in the fixture), so lines run to the pause or 30 s cap (2 lines instead of 12 above). Live slice prompts make this the normal case; proposed follow-up in tunable-line-segmentation: let a late hint that confirms a sentence end cut the line back at that pause (`Chunker.cut(atSample:)`)
- [x] 6.4 `pnpm recorder:test`, `pnpm check` (apart from the pre-existing `startup.test.ts`), `openspec validate transcript-word-confidence --strict`

## Workflow follow-up

- Archive after `add-meeting-recorder`, `add-speaker-diarization`, `tunable-line-segmentation`.
- Report the commit to foreman.
