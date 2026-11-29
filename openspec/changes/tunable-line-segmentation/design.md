# Design

## Context

See proposal.md for why. What shapes the approach (from `add-meeting-recorder` and `add-speaker-diarization`):

- `Chunker` (RecorderCore) works on 100 ms energy-VAD frames. It opens a chunk on speech with 0.3 s of pre-roll, closes after `silenceToClose` 0.6 s or `maxChunk` 20 s, and emits a partial every `partialInterval` 1.5 s of new audio while speech continues. One chunk is one utterance key, `<stream>-<seq>`.
- `StreamRunner` (RecorderCore) is the one place that sees a stream's samples in order. On system audio it feeds the `DiarizationFeed` before the chunker, so `SpeakerTimeline.emitted` already holds every change for the samples just fed.
- `SpeakerChange.atSample` is a stream sample offset, finalized, about 1 s behind the audio.
- `StreamPipeline` holds each chunk's latest partial text and coalesces queued partials, so a long open line costs at most one transcription in flight per stream.

## Goals / Non-Goals

**Goals:** one utterance per sentence or speaker turn; every threshold tunable per mode without a rebuild; no contract change.

**Non-Goals:** re-cutting a line already closed (finals are never rewritten); splitting mic lines (the mic is one person); word timestamps (needs per-word timing, which is the next change, transcript-word-confidence).

## Decisions

### 1. Extend `Chunker`, don't replace it
The VAD, pre-roll, key sequence, and partial cadence stay. `ChunkerConfig` changes:

| Field | Was | Now (call / solo default) |
|---|---|---|
| `pauseToClose` (renamed from `silenceToClose`) | 0.6 s | 1.2 s / 2.0 s |
| `sentencePause` (new) | — | 0.6 s / 1.0 s |
| `maxChunk` | 20 s | 30 s / 30 s |
| `partialInterval` | 1.5 s | 1.5 s / 1.5 s |
| `probeAfter` (new, internal) | — | 0.3 s |
| `minCutLength` (new, internal) | — | 0.5 s |

`ChunkerConfig.defaults(for: MeetingMode)` holds the table. 30 s is still inside Whisper's 30 s window.

### 2. Speaker change: a back-dated cut
`Chunker.cut(atSample:) -> [ChunkEvent]`:
- No open chunk, or `atSample` before the chunk start plus `minCutLength`: nothing. A change at the very start of a line just means the line is the new voice; the labeller already picks the majority voice.
- Otherwise: emit `.final` for samples `[start, atSample)` (trailing silence trimmed), and reopen a chunk with a new key holding samples `[atSample, now)`. Its partial clock is primed so a partial follows within one frame, its voiced count is carried over, and it sees no pause yet.
- `atSample` at or past the chunk's end (the line already closed on a pause and a new one opened): the cut applies to whichever open chunk contains `atSample`, or to none.

`StreamRunner` (system stream only) reads new entries from `SpeakerTimeline.emitted` after each diarization append and calls `cut` for each, before `append`. The mic runner never receives changes.

### 3. Sentence end: text hint plus a short pause
The chunker cannot read text, so the runner hands it a hint: `Chunker.append(_:hint:)` with `LineHint(key:, text:, throughSample:)`, the pipeline's latest partial for the open chunk (`StreamPipeline.latestPartial(for:)`). On a quiet frame the chunk closes when all of these hold:
- silence ≥ `sentencePause`;
- the hint is for the open chunk and covers its speech (`throughSample` ≥ the last voiced sample − one frame);
- the hint's text, trimmed of quotes and brackets, ends in `.`, `?` or `!`, and the last word isn't a common abbreviation (`Mr.`, `Dr.`, `vs.`, `etc.`).

The latest partial usually predates the last words, because partials only come while speech continues. So the chunker emits one extra **probe partial** when silence first reaches `probeAfter` (0.3 s) and the last partial does not cover the speech end. Its text comes back within about one transcription time, and the next quiet frame can then close the line. If the probe is slower than `pauseToClose`, the pause rule closes the line anyway. Nothing waits on the probe.

The hint is read with one actor hop per batch, and only while the chunker is in a pause (`Chunker.isPausing`).

### 4. The mic in a call: cut where call lines start and end
Found in verification (task 3.1): with a 1.2 s pause, the mic's copy of a call line (laptop speakers) and the person's own reply a moment later share one mic line. That line matches no single call line, so the echo filter delivered it, duplicates included. So in a call, the mic line is also cut, with the same back-dated `cut(atSample:)`, wherever a call line starts (the system chunker opened it) and wherever one ends, plus 0.3 s of echo tail. The end is reported when the system chunker closes the line, not when it is transcribed, so the boundary is known while the mic line is still open. The echo filter collects these times (`takeBoundaries`); the mic runner holds each one until it has audio past it, then cuts. In a max-speed replay the mic runner also waits (at most 2 s per step) until the system runner has chunked the same moment (`waitForSystem`), so replay sees boundaries as a live call would. Live, both streams run in real time and the wait returns at once.

### 5. Speaker-change threshold
`SpeakerTimeline.minTurn` goes from 0.3 s to 0.6 s, and a voice with no number yet needs 1 s. On the real call (task 3.2), 0.3 s let diarizer flicker inside one person's speech cut lines into short, mislabelled fragments: 40 disagreeing lines against Fathom vs 25 at 0.6 s, and 48 s vs 39 s disagreeing. The 1 s rule for new voices stops a false alarm from taking a number that never owns a line.

### 6. Settings
`RecorderSettings` gains `segmentation: { call?: SegmentationOverride, solo?: SegmentationOverride }` with optional `pause`, `sentencePause`, `maxLine`, `partialInterval` (seconds). `ChunkerConfig.resolved(mode:settings:)` applies an override only when it is a finite number in range (pause 0.3–10 s, sentence pause 0.2–pause, max line 5–30 s, partial interval 0.5–10 s); anything else keeps the default. `MeetingWiring` builds each runner's config from the meeting's mode. Replay uses the mode it already derives (`call` when a system file is given).

*Alternative rejected:* thresholds as command-line flags only: Caleb tunes them on his own machine over many meetings, not per run. Flags would duplicate the file; replay still takes `--settings <file>` to compare configurations side by side.

## Risks / Trade-offs

- [A cut lands mid-word, because diarization frame edges are 80 ms and not word-aligned] → the clipped word ends up in one of the two lines or is dropped; acceptable at this rate. Revisit with word timestamps (next change).
- [Finals come later for long sentences, at the sentence end instead of each 0.6 s pause] → partials every 1.5 s keep the live view current; a final still lands within the 10 s budget after the sentence ends.
- [Whisper on a 30 s open line, re-run every 1.5 s, falls behind on two streams] → the pipeline already drops stale partials; measured in the 1x latency replay.
- [Punctuation is engine-dependent (Apple's fallback punctuates less)] → the pause rule still closes lines; the sentence rule is an early close, never required.
- [In a max-speed replay the mic waits on the system side; if the system side is starved it waits 2 s per 100 ms step] → bounded and replay-only; seen once (one run took 18 minutes and did not reproduce: 19 s on rerun).
- [Mic cuts at call boundaries split the person's own sentence when someone on the call starts talking over them] → the two halves are still `me` and in order; cross-talk was mixed anyway.
- [A speaker change that arrives after the line closed on a pause cannot split it] → with a 1.2 s pause and ~1 s change lag, a reply within 1.2 s is still in the open line when the change arrives; a reply after a longer gap was already its own line.

## Migration Plan

App-only. Rebundle the recorder. No server restart, no data migration. Older utterances stay as they are.
