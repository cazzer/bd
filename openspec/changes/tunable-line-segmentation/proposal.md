# Proposal

## Why

The recorder cuts a line after 0.6 s of quiet, so one spoken sentence often becomes two or three utterances, and a reply that follows within half a second lands in the same line as the question before it. In the diarization comparison, lines that span two speakers were the largest remaining labelling error on a real call. A reader (a session, the whiteboard) needs one line per speaker turn or sentence.

## What Changes

- **A line stays open and grows** while one person is talking, re-sent as a partial about every 1.5 s, and closes on the first of:
  1. **Speaker change** on system audio: the line is cut where the new voice starts (the change arrives about 1 s late, so the cut is made back in time), and the new voice's words start a new line.
  2. **A pause** (default 1.2 s in a call, longer in solo).
  3. **A sentence end plus a short pause**: the line's latest text ends a sentence and the speaker has been quiet for a short pause (default 0.6 s in a call).
  4. **A length cap** (default 30 s).
- **Every threshold is a setting**, with separate defaults per mode (call and solo), in the recorder's `settings.json`.
- No contract change: utterances, keys, partial/final, and speakers keep their current meaning. Lines are just longer and split at speaker turns.

Rejected alternatives, named:
- *Cutting on speaker change only in post-processing (merge and split stored utterances)*: needs a delete or merge in the node contract and would rewrite what a live reader already saw.
- *A model-based end-of-utterance detector (FluidAudio Parakeet EOU)*: a second speech model running beside Whisper for a decision that punctuation plus a pause already makes well.
- *Waiting for the diarizer before closing any line*: adds about 1 s to every final, not just to turn changes.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `meeting-recorder` (introduced by `add-meeting-recorder`, not yet archived): adds how a recording is cut into lines and that the thresholds are per-mode settings.

## Impact

- Swift only, in `apps/recorder`: the `Chunker` gains the new close rules and a back-dated cut; `StreamRunner` passes speaker changes and the line's latest text to it; `RecorderSettings` gains per-mode segmentation keys. No TypeScript or schema change.
- Longer lines mean a final arrives at the end of a sentence or turn instead of every short pause; partials keep the live view current. The "final readable within 10 s of a sentence ending" guarantee is unchanged.
- Whisper re-transcribes a longer open line on each partial. Up to 30 s is still inside one Whisper window, and the pipeline already skips stale partials when it falls behind.
- Depends on `add-speaker-diarization` (`SpeakerTimeline` change events).
