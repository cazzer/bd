# Design

## Context

See proposal.md for why. What exists (all from `add-meeting-recorder`, uncommitted on this branch) and shapes the approach:

- Per stream: capture → `StreamRunner` (an `AsyncStream` of 16 kHz mono float) → `Chunker` (energy VAD, 0.6 s / 20 s cuts, partial every 1.5 s) → `StreamPipeline` (serial transcription queue) → `Deliverer`/`Batcher` → `POST /ingest/recorder`. The speaker label is `AudioStream.speaker`, fixed per stream.
- Each pipeline's wall clock is `streamStart + sampleOffset / 16000`, with `streamStart = Date()` taken when the pipeline is built, before capture starts. In meeting `06211dbd` the mic copy of a call line is stamped 3–4 s after the system original, far more than acoustic delay, so the two streams' clocks are probably skewed by capture start-up.
- `RecorderCore` holds only logic testable without a device or model; engines and capture live in the `BreakdownRecorder` target.
- The server already treats `speaker` as free text (≤ 100 chars) and builds the title as `<speaker>: <text>`. A changed speaker on the same key is an ordinary upsert.
- FluidAudio 0.18.x (Apache-2.0, no transitive deps, macOS 14+) ships three online diarizers behind one result type (`DiarizerTimelineUpdate`: finalized and tentative segments with a speaker id and start/end seconds): Sortformer (≤ 4 speakers, most stable identities, ~480 ms updates + ~560 ms tentative), LS-EEND (≤ 10 speakers, 100 ms updates + 900 ms tentative, more false alarms), and pyannote.

## Goals / Non-Goals

**Goals:**
- Per-voice labels on system audio, settled within ~1 s of the words, without pushing a final past the 10 s budget.
- No duplicated call lines as `me` in a replayed echo fixture.
- A speaker-change signal the parallel line-forming work can consume without this change touching how lines are cut.

**Non-Goals:**
- Names (later change). Enrolling known voices.
- Diarizing the mic stream (it is the person running the recorder).
- Splitting one chunk that holds two voices into two lines: that is line-forming work; this change gives the chunk its majority voice.
- Removing echo from the audio itself with a neural model (proposal, rejected alternatives).

## Decisions

### 1. A `Diarizer` seam in RecorderCore; FluidAudio behind it in the app target
RecorderCore gets a small protocol, mirroring `Transcriber`:

```swift
public struct DiarizedSpan: Sendable, Equatable {
    public let voice: Int          // the engine's speaker index, not a label
    public let startSample: Int    // stream sample offsets, 16 kHz
    public let endSample: Int
}
public struct DiarizerOutput: Sendable, Equatable {
    public let finalized: [DiarizedSpan]    // will not change
    public let tentative: [DiarizedSpan]    // may change on the next call
    public let finalizedThrough: Int        // every sample before this is settled
}
public protocol SpeakerDiarizer: AnyObject, Sendable {   // FluidAudio already has a `Diarizer`
    var engineName: String { get }
    func append(_ samples: [Float]) async throws -> DiarizerOutput?
    func finish() async throws -> DiarizerOutput?
}
```

`FluidDiarizer` (app target) wraps `SortformerDiarizer` or `LSEENDDiarizer`. It reads FluidAudio's per-frame speaker probabilities, gives each frame to the most probable voice above 0.5 (else nobody), and turns runs into spans in sample offsets. It does not use FluidAudio's segments, because a segment is only finalized once its turn has ended, which would hold a line's label for the whole turn. Frame position is counted locally rather than read from the chunk. `DiarizationFeed` (RecorderCore) attaches the diarizer when its model is ready and shifts its offsets by the samples that went by before, so labels stay aligned when the model loads mid-meeting. Tests drive RecorderCore with a scripted fake. *Alternative rejected:* calling FluidAudio from RecorderCore — it would pull CoreML models into unit tests.

### 2. Sortformer v2.1 by default, two alternatives selectable, decided on a real call
Choices (`--diarizer`, or `diarizer` in `settings.json`): `sortformer` (v2.1 weights, the default), `sortformer-v2` (v2 weights, documented as better with many voices), `lseend` (up to 10 voices). On a real 30-minute, 5-person call (task 6.2), Sortformer v2.1 gave four labels that each map to one person at 87% purity against Fathom's own (imperfect) attribution; LS-EEND gave 84% with the quietest participant split across three labels; Sortformer v2 split the person running the recorder across two labels. On synthetic `say` voices Sortformer v2 was the only perfect one, which is why synthetic fixtures check plumbing, not model choice. A follow-up comparison (2026-11-25) on the live-realistic setup, the call side only with the person running the recorder muted out (4 remote voices), settled it: Sortformer v2.1 92% time-weighted accuracy with one label per person; a whole-file offline pyannote/VBx relabel 90% with one voice merged (so no post-call relabel); LS-EEND collapsed to 2 labels at 70%. **LS-EEND is not recommended**; it stays selectable only for experiments. *Alternatives rejected:* pyannote streaming (slowest, worst on short turns); Argmax SpeakerKit (streaming only in the gated Pro tier).

Model loading follows the Whisper pattern: download once from Hugging Face with no credential, load in the background, and label system lines `others` until it is ready. A diarizer error on a buffer is shown in the menu and the meeting continues with `others`.

### 3. `SpeakerTimeline`: diarizer voices → meeting labels, plus change events
One `SpeakerTimeline` actor per system stream, in RecorderCore, owns everything label-shaped:

- Maps engine voice index → `speaker-<n>`, numbered from 1 in order of first *finalized* appearance (so a tentative false alarm never burns a number). Mapping never changes for the meeting.
- Numbering: a voice gets the next number when a change to it is emitted (an already-numbered voice needs 0.3 s, a new voice 1 s, longer than the diarizer's false alarms), or when a final line's range is mostly that voice. Never renumbered, and no number is spent on a blip that owns no line (tightened in tunable-line-segmentation, after a 0.9 s false alarm left `speaker-3` unused).
- `label(over: Range<Int>, final: Bool) -> String?`: the voice with the most overlap with that sample range (finalized spans, plus tentative ones past the settled point); nil when nothing overlaps.
- `speaker(for: Range<Int>, final: Bool) async -> String`: the labeller the pipeline calls (decision 4); `others` when not live or nothing overlaps.
- `waitFinalized(through: Int, timeout: Double) async -> Bool`.
- Spans are kept for two hours, so a line transcribed far behind its audio (slow engine, replay at max speed) still finds its voice.
- `changes: AsyncStream<SpeakerChange>`: finalized, in sample order, emitted only when the next voice heard differs from the last (A, pause, A emits nothing).

```swift
public struct SpeakerChange: Sendable, Equatable {
    public let stream: AudioStream   // .system; the mic is always "me"
    public let atSample: Int         // where `to` starts, stream sample offset (16 kHz)
    public let from: String?         // nil for the first voice of the meeting
    public let to: String            // "speaker-<n>"
}
```

A change is emitted about 1 s after it happens (Sortformer's update interval plus its look-ahead), so a line-former that closes on a change cuts retroactively at `atSample`; the chunk still holds those samples. This is the shape reported to the foreman.

`StreamRunner` moves into RecorderCore (it only ever used the chunker and pipeline) so this wiring is unit-tested. For the system stream it feeds each sample batch to the diarizer and the `Chunker`, in capture order, and at the end settles the diarizer before flushing the last chunk, so the last finals get settled labels. A `MeetingWiring` helper in the app target builds a meeting's runners, timeline, and echo filter, shared by the menu and replay.

### 4. Labelling an utterance
`StreamPipeline` takes an optional labeller. For the system stream:
- Partial: `label(over: chunk, includeTentative: true) ?? "others"`, no waiting.
- Final: `waitFinalized(through: chunk.endSample, timeout: 2 s)`, then `label(over: chunk, includeTentative: true) ?? "others"`. The wait costs ~1 s per final, well inside the 10 s budget; on timeout it uses what it has.

`PendingUtterance` gains a `speaker` field, set by the pipeline; `IngestPayload` sends it instead of `stream.speaker`. Mic stays `me`. The pipeline takes `PipelineHooks` (speaker, admit, final queued, final settled) so neither the labeller nor the echo filter is named inside it.

### 5. Echo suppression, layer 1: voice processing on the mic
In call mode, `MicCapture` enables `AVAudioInputNode.setVoiceProcessingEnabled(true)` before starting the engine, with other-audio ducking at its minimum so the call does not get quieter. If enabling or starting fails (known trouble with mismatched or aggregate devices), capture restarts without it and the menu says so. A settings key `voiceProcessing` (default on) and `--no-voice-processing` turn it off. Solo mode never enables it.

Whether macOS uses other apps' output (the call) as its echo reference is not confirmed by any Apple source we found, and no agent may play audio to find out. So this layer is verified only in Caleb's hands-on check, and layer 2 carries the fixture guarantee.

### 6. Echo suppression, layer 2: drop mic lines that repeat a system line
An `EchoFilter` actor in RecorderCore, shared by the two pipelines of a call:
- The system pipeline reports every system partial and final (text, wall-clock range). Entries older than 30 s are pruned.
- **Mic partials are held** while the system stream has spoken within the last `holdWindow` (8 s). Held partials are discarded when the final is decided. With no recent system speech, mic partials flow as today.
- **Mic final**: wait until the system pipeline's transcribed-through time passes the mic line's end (timeout 3 s), then compare against system entries overlapping `[micStart − 8 s, micEnd + 2 s]`. Normalize both (lowercase, strip punctuation, collapse whitespace) and drop the mic line when ≥ 60% of its tokens appear, in order, in one system entry (or the mic line is a single token equal to a system entry's whole text). Dropped lines are counted in the run summary and the menu.

Because held partials are never sent, a dropped echo line leaves nothing in the brain, which matters because the contract has no delete. The window and threshold are config, tuned on the real call.

*Alternatives rejected:* comparing audio (cross-correlating mic against system) — sturdier against transcription differences, but more code and CPU, and the text check is enough on the observed duplicates (near-identical text); revisit if dogfooding shows misses. Dropping on the server — the server would need cross-utterance state and would drop after partials were already visible.

### 7. One clock for both streams
Each capture source reports its first buffer's host time; a stream's `streamStart` becomes that instant instead of `Date()` at pipeline construction. This removes start-up skew so echo windows and system/mic ordering line up. If the skew in meeting `06211dbd` turns out to come from somewhere else, the 8 s window still covers it, and task 6 records what was found.

### 8. Two-stream replay and fixtures
`--replay-mic <file> --replay-system <file>` opens two readers and feeds 100 ms slices of each alternately onto one `startedAt`, at `1x` or `max`, into one `call` meeting with diarization and the echo filter on. Single-file `--replay … --stream system` also diarizes.

`apps/recorder/scripts/make-fixtures.sh <dir>` writes, never plays:
- `voices.m4a`: three `say` voices taking ≥ 3 turns each, with pauses.
- `echo-system.m4a` (= `voices.m4a`) and `echo-mic.m4a` (`voices.m4a` delayed 150 ms at −14 dB, plus a fourth voice saying "me" lines in the gaps, plus faint noise), mixed with `ffmpeg`.

Synthetic voices are an easy case for diarization, so acceptance also needs a real multi-person call (a Fathom download from Caleb).

## Risks / Trade-offs

- [More than 4 remote voices under Sortformer: extra voices fold into existing labels] → LS-EEND selectable; the real-call comparison picks the default.
- [Early in a call, a voice is briefly mislabelled before the diarizer has enough of it] → finals use settled labels only; numbering is assigned on finalized spans; accepted for the first seconds.
- [A chunk that holds two voices gets the majority label] → line-forming work will split on `SpeakerChange`; until then, short cross-talk carries the wrong label.
- [Text echo check drops a real "yeah" from the person right after someone else's "yeah"] → accepted; one-word acknowledgements carry little; threshold is tunable.
- [Holding mic partials delays the person's live text while the other side was just talking] → only within 8 s of system speech; finals are unaffected beyond the ≤ 3 s watermark wait.
- [Voice processing changes mic gain or tone and hurts transcription of the person] → setting to turn it off; checked in the hands-on run.
- [FluidAudio's prebuilt `NemoTextProcessing` binary target or Swift 6.4 toolchain breaks the build under Command Line Tools] → first task builds it before anything else; if it fails, pin a version that builds or disable the TTS trait.
- [Diarization plus two Whisper streams contend for the ANE] → Sortformer/LS-EEND are small; measured in the 1x replay latency report.
- [Under heavy CPU load the 2 s settle wait times out and a final takes its provisional label] → seen when three max-speed replays ran at once (purity 87% → 82%); not expected at 1x live.

## Migration Plan

No schema migration and no server code change beyond doc text. Deploy = merge, rebundle the app (`pnpm recorder:bundle`), restart the launchd brain service only for the updated `brain_transcript` description. Rollback = revert; utterances already stored with `speaker-<n>` stay valid free text.

Archive order: `add-meeting-recorder` must be archived before this change, because this change's deltas modify the two capabilities it creates (`openspec validate` reports this as info).

## Open Questions

- The real cause of the 3–4 s mic/system skew in meeting `06211dbd` (decision 7 is the expected fix; the echo window covers it either way). Only a live call can confirm it. FluidAudio takes a cache directory, so its models live in the recorder's `models/fluidaudio`.
