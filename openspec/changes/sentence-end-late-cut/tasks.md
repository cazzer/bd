# Tasks

## 1. Late cut

- [x] 1.1 `Chunker`: remember pauses ≥ `sentencePause` in the open line (cap 32), `lateSentenceCut(hint:)` cuts at `max(voicedEnd, resumeAt − preRoll)` when the hint is for the open line, ends a sentence, and its audio ends within the pause; pauses before a cut are dropped; verify unit tests: late hint cuts with pre-roll kept, no cut for a non-sentence hint, a hint past the pause, another line's hint, or a 0.4 s pause; a repeat is a no-op
- [x] 1.2 `StreamRunner`: once not pausing, offer the open line's latest partial to `lateSentenceCut`; verify a runner test with an engine whose partials take 300 ms: a 0.8 s gap splits into two finals with the second starting at the resume minus pre-roll, and the test fails with the runner hook removed

## 2. Verification

- [x] 2.1 Replays (throwaway DB, dropped after)
  - 2026-11-29, 60 s fixture at 1x with a 14-term prompt: 2 lines before, 12 after (one per sentence or turn), latency p50 1.4 s, p90 1.9 s
  - No regressions at max speed: quick turns still 9 lines with speaker-1/2/3 right; echo pair still drops all 9 bleed lines with 3 clean `me` lines
  - The breath fixture (one sentence with a 0.7 s breath) splits at 1x when Whisper writes "stores." at the breath. With the late cut disabled it split in 1 of 2 runs, so this is the existing sentence rule trusting Whisper's punctuation, now applied consistently; `sentencePause` is the setting to raise if that bites
- [x] 2.2 `pnpm recorder:test` (90 pass), `openspec validate sentence-end-late-cut --strict`
