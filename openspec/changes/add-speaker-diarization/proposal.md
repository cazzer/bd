# Proposal

## Why

Caleb's first real call through the recorder (9 minutes, meeting `06211dbd`) transcribed well but was hard to use: everyone on the far side was one speaker, `others`, so a reader can't tell who committed to what; and about half the lines were duplicates, because the call played on laptop speakers and the mic picked it up again as `me` a few seconds later. Live breakdown mode reads this transcript, so both problems land directly in what a session sees.

## What Changes

- **Per-speaker labels on system audio.** Each voice on the call gets its own label, `speaker-1`, `speaker-2`, … numbered in order of first appearance and stable for the whole meeting, from an on-device streaming diarization model (FluidAudio, Apache-2.0; Sortformer by default, LS-EEND selectable). The microphone stays `me`. While the diarization model is not loaded yet, system lines keep the old `others` label.
- **Echo suppression on the mic.** Two layers: macOS voice processing (echo cancellation) on the mic input, and a text check that drops a mic line closely matching a system line from the last few seconds. Mic partials are held back while the call side is talking, so a dropped echo line never leaves a stray partial in the brain.
- **Speaker-change events.** The recorder's core exposes "speaker changed at sample `t`" (finalized, in order) and a "who spoke over this range" lookup, so the line-forming work happening in parallel can close lines on a speaker change. This change does not alter how lines are cut (still 0.6 s silence or 20 s).
- **Two-stream replay.** `--replay-mic <file> --replay-system <file>` feeds both streams in lockstep, so an echo fixture (call audio bleeding into the mic) can be tested with nothing played aloud. A script builds the synthetic fixtures with `say` voices and `ffmpeg`, written to files only.
- **Node contract, speaker value only.** `speaker` stays free text and no field is added or removed; what changes is the values the recorder writes (`me`, `speaker-<n>`, `others` as fallback). `brain_transcript` returns the same shape; its description is updated. Older meetings keep `others`. Not breaking for readers.

Rejected alternatives, named:
- *Argmax SpeakerKit (open-source)*: offline pyannote pipeline only; streaming diarization is in the paid SpeakerKit Pro under a gated license.
- *FluidAudio's pyannote/WeSpeaker streaming pipeline*: the slowest of FluidAudio's three online diarizers and the most label errors on short turns.
- *Diarizing after the call ends*: more accurate, but live mode needs labels while the call is running.
- *Reference-based neural echo cancellation (FluidAudio LocalVQE, mic + call audio as reference)*: the best fit on paper, since the recorder already holds the far-end signal, but it is beta and needs the two streams sample-aligned across two device clocks. Revisit if voice processing turns out not to cancel other apps' audio.
- *Names instead of labels*: out of scope; a later change maps labels to people.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `meeting-recorder` (introduced by `add-meeting-recorder`, not yet archived): speaker labels move from per-stream to per-voice on system audio; new echo-suppression requirement; file replay gains two-stream input.
- `meeting-transcripts` (introduced by `add-meeting-recorder`): the utterance contract names the speaker values the recorder writes and that a final may carry a different speaker than its partial.

## Impact

- Swift: new dependency FluidAudio (pinned exact; Apache-2.0, no transitive dependencies). Sortformer model is under the NVIDIA Open Model License; LS-EEND model is MIT. Models download once from Hugging Face with no credential into Application Support, like the Whisper model.
- New code in `apps/recorder`: a `Diarizer` seam and `SpeakerTimeline` in `RecorderCore`, an echo filter, two-stream replay, voice processing on `MicCapture`, a fixture script.
- TypeScript: no validation or schema change. Doc-only updates to the `meetings.ts` header and the `brain_transcript` description in `apps/mcp/src/tools/read.ts`.
- Architecture rule: on-device models only, no credential, nothing leaves the Mac. Raw audio is still never written to disk.
- Compute: one more small CoreML model on the ANE during calls.
- Depends on `add-meeting-recorder` landing first (it owns both capabilities).
