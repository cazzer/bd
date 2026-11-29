# Tasks

## 1. Chunker close rules and settings (RecorderCore)

- [x] 1.1 `ChunkerConfig`: rename `silenceToClose` → `pauseToClose`, add `sentencePause`, `probeAfter`, `minCutLength`, `maxChunk` 30 s, `defaults(for: MeetingMode)` per the design table; `RecorderSettings.segmentation` with per-mode overrides and `ChunkerConfig.resolved(mode:settings:)` (out-of-range or non-finite values keep the default); verify unit tests: call vs solo defaults, a solo override leaves call alone, a negative pause falls back
- [x] 1.2 Pause and cap rules on the new config, probe partial at `probeAfter` when the last partial does not cover the speech end, sentence-end close from a `LineHint` (terminal punctuation, abbreviation guard, hint must cover the speech); verify unit tests: 0.7 s mid-sentence pause stays one chunk in a call, 1.2 s closes it, sentence end + 0.6 s closes early with a covering hint, a stale hint does not close, "Mr." does not close, 30 s cap splits, exactly one probe per pause
- [x] 1.3 `Chunker.cut(atSample:)`: final for `[start, atSample)`, new key for the rest with primed partial clock, no-op near the start or with nothing open; verify unit tests for offsets, keys, and the no-op cases

## 2. Wiring (RecorderCore + app)

- [x] 2.1 `StreamPipeline.latestPartial(for:)`; `StreamRunner` reads new `SpeakerTimeline.emitted` entries and cuts before appending (system only), and passes a hint while the chunker is pausing; `MeetingWiring` builds per-mode configs from settings; replay takes `--settings <file>`; verify a runner unit test with a scripted diarizer: two voices 0.4 s apart become two keys split at the change, and the mic runner is never cut
- [x] 2.2 README "Settings" documents the `segmentation` keys and per-mode defaults; verify the documented JSON parses through `RecorderSettings.load`

## 3. Verification by replay

- [x] 3.1 Fixture with short turn gaps (`make-fixtures.sh` gains a 0.4 s-gap variant): each turn is its own utterance with its own label, and no sentence is split at a 0.7 s mid-sentence pause; record utterance counts before and after
  - 2026-11-25: `quick-turns.m4a` (9 turns, 0.4 s gaps): before (63a3183) 5 lines, up to 4 turns merged in one; after 9 lines, one per turn, labels speaker-1/2/3 all right. With the diarizer off the same file is 2 lines, so the split is the speaker cut. A `say` sentence with a 0.7 s breath: before 2 lines, after 1
  - Echo pair: the longer mic lines first merged an echo with the person's reply (delivered as a duplicate, and one reply was dropped with its echo); fixed by cutting mic lines at call-line starts and ends (design.md decision 4). Now 9 bleed lines dropped and the 3 "me" lines delivered on their own, at the right times
- [x] 3.2 Real call, remote-only track (throwaway DB, local only, dropped after): count lines spanning two speakers before and after, time-weighted accuracy vs the reference attribution, and 1x latency p50/p90 on a 10-minute excerpt; record here
  - 2026-11-25, remote-only track (the user's own turns muted, 4 voices), before = 63a3183 vs after. Lines 208 → 159; lines of 15 s or more 14 → 23 (monologues are now one line). Time-weighted accuracy vs the reference 92% both. Disagreeing with the reference: 18 lines / 54 s → 25 lines / 39 s. "Lines spanning two speakers" by the reference's turn times: 19 → 21, but that measure is limited by the reference stamping turns to the whole second; most remaining disagreements sit within 1.5 s of a reference turn boundary
  - The first cut used `minTurn` 0.3 s: 40 disagreeing lines / 48 s, from flicker splitting one person's line; 0.6 s chosen (design.md decision 5)
  - 1x, 10-minute excerpt, Whisper: p50 2.2 s, p90 2.9 s, max 3.4 s over 51 finals (was 1.5 / 1.8 / 2.4 over 79 with the 0.6 s cut); the extra ~0.7 s is the longer pause, inside the 10 s budget
  - Throwaway DB dropped and local copies deleted afterwards
- [x] 3.3 `pnpm recorder:test`, `pnpm check` (apart from the pre-existing `startup.test.ts`), `openspec validate tunable-line-segmentation --strict`
  - 65 RecorderCore tests pass; `pnpm check` red only on the pre-existing `startup.test.ts` and a flaky `review-writer.test.ts` timing test (passes 2/3 alone; `apps/web` untouched); validate passes

## Workflow follow-up

- Archive after `add-meeting-recorder` and `add-speaker-diarization`.
- Report the commit to foreman; then transcript-word-confidence (merge main first).
