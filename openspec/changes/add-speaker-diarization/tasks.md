# Tasks

## 1. FluidAudio builds under Command Line Tools

- [x] 1.1 Add FluidAudio to `apps/recorder/Package.swift` pinned `exact:` to the newest release that builds (Diarizer trait only if the toolchain supports traits), as a dependency of `BreakdownRecorder` only; verify `swift build` and `pnpm recorder:test` still pass and record the pinned version and license in the README
  - Pinned 0.18.4; builds with the Command Line Tools alone (no traits needed, the default builds everything)

## 2. Speaker timeline in RecorderCore

- [x] 2.1 `Diarizer` protocol, `DiarizedSpan`, `DiarizerOutput`, `SpeakerChange` (design.md decisions 1, 3); `PendingUtterance.speaker` set by the pipeline and sent by `IngestPayload` instead of `stream.speaker`; verify existing tests pass with mic → `me`
- [x] 2.2 `SpeakerTimeline`: first-finalized-appearance numbering, `label(over:includeTentative:)`, `waitFinalized(through:timeout:)`, `changes` stream; verify unit tests with a scripted fake diarizer: three voices numbered 1-3 in order, a returning voice keeps its label, a tentative-only false alarm burns no number, A-pause-A emits no change, A→B emits one change at B's start sample, majority label over a range, wait times out cleanly
- [x] 2.3 `StreamPipeline` labeller (decision 4): system partials take the provisional label, finals wait for settled labels (≤ 2 s) and fall back to `others`; `StreamRunner` feeds the diarizer alongside the chunker; verify unit tests: final carries settled label different from its partial's, no diarizer → `others`

## 3. Echo filter in RecorderCore

- [x] 3.1 `EchoFilter` (decision 6): system entries with pruning, mic-partial hold window, mic-final watermark wait, normalized in-order token match (≥ 60%, single-token rule), drop counter; wired between the two pipelines of a call only; verify unit tests: matching mic final dropped and none of its partials sent, non-matching mic final delivered, mic partials flow when the system has been quiet 8 s, solo meeting never drops, single-word "yeah" rule

## 4. App: diarizer, voice processing, clock, replay

- [x] 4.1 `FluidDiarizer` (Sortformer default, LS-EEND by `--diarizer` / settings `diarizer`), background model load with menu status, errors shown and fall back to `others`; verify `--replay voices.m4a --stream system --speed max` prints distinct `speaker-<n>` labels
- [x] 4.2 Voice processing on `MicCapture` in call mode with minimum ducking, restart without it on failure, settings `voiceProcessing` and `--no-voice-processing` (decision 5); verify it builds and that solo and replay paths never enable it (no live mic test by an agent)
- [x] 4.3 Per-stream clock from first-buffer host time (decision 7); verify a unit test of the offset math and that replay timestamps are unchanged
- [x] 4.4 Two-stream replay `--replay-mic` / `--replay-system` (decision 8) and `scripts/make-fixtures.sh` (`say` + `ffmpeg`, writes files, never plays); run summary prints echo drops and labels seen; README documents both, the speaker labels, voice processing, and that headphones are no longer required; verify the script writes the three fixtures and the replay runs end to end against a spare-port MCP server

## 5. Contract docs on the TypeScript side

- [x] 5.1 Update the `meetings.ts` header (speaker values `me`, `speaker-<n>`, `others`; a final may change the speaker) and the `brain_transcript` description in `apps/mcp/src/tools/read.ts`; add a `meetings.test.ts` case for a final that changes the speaker (title follows); verify `pnpm check`

## 6. End-to-end verification by replay

- [x] 6.1 Synthetic: `voices.m4a` as `system` yields three distinct labels, each stable across its turns, readable through `brain_transcript`; `echo-mic.m4a` + `echo-system.m4a` yields the system lines plus only the fourth voice's lines as `me`, zero duplicate `me` lines
  - 2026-11-25: `voices.m4a` under Sortformer v2 gave 3 labels, 9/9 turns right (v2.1 8/9, LS-EEND merged two voices; synthetic voices are an easy, unrepresentative case). Echo pair: 9 bleed lines dropped, the 3 "me" lines kept, 12 final utterances stored, none partial, read back through `getTranscript`
- [x] 6.2 Real call: replay a real multi-person call recording as `system` at `1x` under Sortformer and LS-EEND; record distinct labels vs. true voice count, label stability, and latency p50/p90 here; set the default diarizer from the result
  - 2026-11-25, a 30-minute internal call (5 people including the recorder's user, in one mixed track, so 5 voices on `system`), scored against the meeting tool's own speaker attribution (itself approximate). Full call at max speed, one run at a time: Sortformer v2.1 4 labels, each mapping to one person, 87% label purity (speakers A-D 81-89% of their lines under their own label; speaker E, 2 lines, folded in at the 4-voice cap). LS-EEND 84%, one speaker split across three labels. Sortformer v2 split one speaker across two labels. Default stays `sortformer` (v2.1)
  - 1x, 10-minute excerpt, Whisper + Sortformer v2.1: 91% purity; latency spoken end → in the brain p50 1.5 s, p90 1.8 s, max 2.4 s over 79 finals
  - Follow-up comparison, time-weighted vs the reference attribution: mixed track Sortformer 80-87% across runs (4 labels), LS-EEND 85% (5), offline pyannote/VBx relabel 87% (4). Remote-only (the user's own turns muted, 4 voices, the live setup): Sortformer 92% (4/4), offline relabel 90% (3/4), LS-EEND 70% (2/4). Of the 17 live disagreements: 4 ours wrong, 6 reference wrong (backchannels), 3 lines spanning two speakers, 1 mute artifact, 3 undecidable. Decision: Sortformer live, no post-call relabel, LS-EEND not recommended
  - Found and fixed on the way: finalized spans were dropped after 120 s, so lines transcribed far behind their audio (max-speed replay) came back `others`; retention is now 2 h
  - Fixture and transcripts kept local (scratchpad), never in the repo; replays went to a throwaway database, dropped afterwards
- [x] 6.3 `pnpm check` green and `openspec validate add-speaker-diarization --strict` passes

## Workflow follow-up

- Hands-on on laptop speakers during a real call: confirm voice processing does not hurt the user's own lines and whether it cancels the call audio on its own.
- Archive `add-meeting-recorder` before archiving this change.
- Report done/blocked to foreman.
