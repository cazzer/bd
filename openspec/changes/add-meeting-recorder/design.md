# Design

## Context

See proposal.md for why. What exists today that shapes the approach:

- The MCP HTTP server (`apps/mcp/src/http-server.ts`) runs always-on under launchd (`dev.breakdown.brain`, `127.0.0.1:5320`) and already serves a non-MCP route (`/healthz`) behind the loopback peer check and `request-guard.ts` (Host pinned, foreign Origin refused for writes).
- Composite node-plus-edge writes in one transaction already exist: `loadGitRepoTree` (git-repo.ts) and `annotateNode` (human-writes.ts) compose `unsafePrepareNodes` / `unsafeBuildUpsertNodesQuery` and the edge equivalents on one transaction handle. `upsertNodes` + `upsertEdges` called back to back would be two transactions.
- `normalizeOccurredAt` (event-time.ts) is the one place a timestamp becomes canonical text, whose text order is time order.
- This Mac: macOS 27.2, Apple Silicon, Swift 6.4 Command Line Tools, no Xcode, no code-signing identity. The SDK has Core Audio process taps (`CATapDescription`, `AudioHardwareCreateProcessTap`) and `Speech.SpeechAnalyzer`/`SpeechTranscriber` (the fallback engine). WhisperKit 1.1.1 builds with SwiftPM (`swift-tools-version 5.10`, macOS 13+).

## Goals / Non-Goals

**Goals:**
- A final segment readable through `brain_transcript` within ~10 s of being spoken.
- One contract (core TS) that the recorder, the MCP tool, and the whiteboard all read.
- Buildable and testable from the terminal with no Xcode.

**Non-Goals:**
- Participant names (follow-up: Accessibility on Zoom desktop, then Meet in Chrome).
- Automatic call detection, auto-start.
- Echo cancellation when the call plays through laptop speakers (see Risks).
- Languages other than English (Whisper is forced to `en`; the Apple fallback uses the English locale).
- Speaker diarization (WhisperKit's sibling `SpeakerKit` exists; names via Accessibility come first).
- Launch-at-login / packaging for anyone but this Mac.

## Decisions

### 1. Swift package, hand-assembled `.app`, no Xcode project
`apps/recorder/Package.swift` with two targets: `RecorderCore` (pure logic: segment tracking, batching/coalescing, payload encoding, retry policy — unit-tested with `swift test`) and `BreakdownRecorder` (AppKit `NSStatusItem` menu, audio capture, transcription, HTTP). `scripts/bundle.sh` runs `swift build -c release`, assembles `build/Breakdown Recorder.app` with an `Info.plist` (`LSUIElement`, `NSMicrophoneUsageDescription`, `NSAudioCaptureUsageDescription`, `NSSpeechRecognitionUsageDescription`), and signs it. *Alternative rejected:* an Xcode project — requires installing Xcode and puts a binary project file in the repo.

Signing: if a code-signing identity named by `RECORDER_SIGN_IDENTITY` (default `Breakdown Recorder Local`) exists in the keychain, sign with it, so macOS permission grants survive rebuilds (TCC keys on the designated requirement). Otherwise sign ad hoc and print that permissions will be re-prompted after each rebuild. A helper `scripts/make-signing-identity.sh` creates the self-signed identity once.

### 2. Capture: AVAudioEngine for the mic, a Core Audio process tap for system audio
Mic: `AVAudioEngine.inputNode` tap. System audio (call mode only): a global stereo process tap excluding the recorder's own process, wrapped in a private aggregate device, read through an IO proc. Each stream is converted with `AVAudioConverter` to 16 kHz mono float and fed to its own chunker (decision 4). *Alternative rejected:* ScreenCaptureKit audio — requires the Screen Recording permission (broader than needed) and a display/content filter; process taps need only System Audio Recording. Tapping only Zoom's/Chrome's process was rejected for v1 because Meet runs inside Chrome alongside other tabs and a global tap needs no app picking.

### 3. Transcription: WhisperKit large-v3-turbo behind a `Transcriber` protocol, Apple as fallback
The primary engine is WhisperKit (`argmaxinc/WhisperKit`, pinned `1.1.1`, SwiftPM) running `openai_whisper-large-v3-v20240930_turbo` (~1.5 GB CoreML model, downloaded once from Hugging Face with no credential into `~/Library/Application Support/Breakdown Recorder/models`). Reason (Caleb, via foreman): the one published head-to-head on real clips (9to5Mac) had large-v3-turbo at 1.5% WER against Apple's `SpeechTranscriber` at 10.3%, and Whisper takes a conditioning prompt, which is how names and jargon (Bramble, Grinder, Fernhill, MK's, Halden, Copper Kettle, K-L-M) get spelled right. Cost accepted: the download and more CPU/GPU/ANE than Apple's engine.

The prompt is a vocabulary list (defaults above, editable in the app's settings file) encoded with the model's tokenizer into `DecodingOptions.promptTokens`, special tokens filtered out.

STT sits behind a small protocol in `RecorderCore` so the app never names an engine outside one factory:

```swift
protocol Transcriber: AnyObject, Sendable {
  var engineName: String { get }            // shown in the menu: "Whisper large-v3-turbo" / "Apple Speech"
  func transcribe(_ samples: [Float], final: Bool) async throws -> String   // 16 kHz mono
}
```

Engines: `WhisperTranscriber` (primary) and `AppleSpeechTranscriber` (`SpeechAnalyzer` + `SpeechTranscriber` run over the chunk as a finite input sequence; assets via `AssetInventory`). The factory returns Whisper when its model is loaded, otherwise Apple — so the first recording works while the model is still downloading, and the menu says which engine is live. The engine is chosen per chunk, so a recording switches to Whisper mid-meeting once the model finishes loading. Both run on-device; neither sends audio anywhere.

*Alternatives rejected:* Apple `SpeechTranscriber` as primary (the measured 10.3% WER, no vocabulary hints); WhisperKit's own `AudioStreamTranscriber` (it owns mic capture and cannot take the system-audio tap); FluidAudio Parakeet (no prompt conditioning); cloud STT (credential).

### 4. Segmentation: voice-activity chunks, one stable key per chunk
Each stream is resampled to 16 kHz mono float and cut into chunks by an energy voice-activity detector (WhisperKit's `EnergyVAD` thresholds, reimplemented in `RecorderCore` so it is testable and engine-independent): a chunk opens when speech starts and closes after 0.6 s of silence or at 20 s of continuous speech. A chunk is one segment, key `<stream>-<seq>` (e.g. `mic-12`).

While a chunk is open, it is re-transcribed every 1.5 s and sent as a partial (`final: false`); when it closes, it is transcribed once more and sent as `final: true`. A chunk that transcribes to empty text (noise) is dropped and its key is not reused. `occurred_at` / `ended_at` are the wall-clock times of the chunk's first and last samples (`streamStartDate + sampleOffset / 16000`), so they say when the words were spoken, not when they were transcribed. Two streams run in parallel, each with its own serial transcription queue, so a slow chunk delays only its own stream.

Latency budget for a final: up to 0.6 s silence to close + one transcription of ≤ 20 s audio (large-v3-turbo on an M5 Pro is expected well under 2 s) + ≤ 0.5 s batch wait + the write. (Partials still come at most every 1.5 s per chunk, so the shorter tick sends finals sooner without adding revisions.) Measured in task 6.

### 5. Delivery: serial batches every 0.5 s, coalesced, retried
A `Batcher` holds pending segments keyed by segment key; newer text for a key overwrites older unsent text, and a final is never overwritten by a later partial. Every 0.5 s (and in a tight loop while draining on stop), if anything is pending and no request is in flight, it sends `{ meeting, utterances }` and clears what it sent on `200`. Network errors and `5xx` retry with exponential backoff (1 s doubling, cap 30 s); the meeting's status in the menu shows "delivery paused". A `400` is shown and dropped (retrying a malformed batch can never succeed). One request in flight at a time keeps order, which is what makes "partial never replaces final" a guard rather than a race.

### 6. Endpoint on the MCP HTTP server
`POST /ingest/recorder` is routed in `http-server.ts` after the peer and request guards, before the `/mcp` route. Body cap 1 MiB, read with a size-limited reader; JSON validated with zod; `BRAIN_READ_ONLY` → 403. The handler calls one core function, `writeRecorderBatch(db, batch)`. *Alternatives rejected:* the web server (only up under `pnpm dev`); an MCP tool the recorder calls (an MCP session handshake per process for a fire-and-forget POST, and the write would be attributed to `agent`).

### 7. `writeRecorderBatch`: one run, one transaction, guard read first
1. Normalize: `normalizeOccurredAt` on `occurred_at` / `ended_at` for the meeting and every utterance (error names the item: `meeting` or `utterances[i]`); contract checks (mode, status, speaker ≤ 100 chars, segment key `[A-Za-z0-9._-]{1,100}`, text ≤ 20,000 chars, ≤ 500 utterances).
2. Guard read: one statement selecting the external ids in the batch whose stored `metadata->>'final' = 'true'`; incoming non-final utterances for those keys are dropped and counted `skipped`.
3. Open an ingest run (`recorder`, actor `recorder`), then in one transaction: upsert the meeting and utterances (prepared with `unsafePrepareNodes`, as `loadGitRepoTree` does), then upsert `child_of` edges utterance → meeting under `source_system = 'recorder'`. Close the run with the counts, or with the error on failure (beads-ingest's pattern).

A run per batch means up to ~120 runs per minute of talk (one per non-empty 0.5 s tick); each is one small row and makes every batch revertible as a unit. *Alternative rejected:* one run held open per meeting — a crash leaves it open, and the server would hold per-meeting state.

Utterance titles are `<speaker>: <first 80 chars of text>` so graph and search views read sensibly; content is the full text.

### 8. Transcript read: tail or changed-since, cursor on `updated_at`
`getTranscript(db, { meetingId?, cursor?, limit })` in `packages/core/src/meetings.ts`:
- Meeting: by id through `resolved_nodes` (must be `node_type = 'meeting'`), else the latest by `metadata->>'occurred_at'`.
- Utterances: canonical rows joined by a `child_of` edge to the meeting (endpoints folded through `merged_into`, as lookup.ts does).
- No cursor: newest `limit` by `occurred_at`, returned ascending.
- Cursor `(updated_at, id)`: rows with `(updated_at, id) >` cursor, ordered by `(updated_at, id)`, `limit + 1` for `hasMore`; returned re-sorted into spoken order.
- The next cursor is the greatest `(updated_at, id)` returned, or the one passed in when nothing changed; with no cursor, the greatest over the returned rows. Encoded as an opaque base64 JSON string.

`updated_at` is the transaction's start time; because the recorder sends serially, a later batch's rows always carry a later `updated_at`, so a cursor never skips a committed row. A second concurrent writer could break that; noted as a risk.

### 9. Verification by file replay, never through speakers
Testing by playing speech over the speakers into the mic was dropped (Caleb, via foreman): it played sound into a live call and recorded the room. Instead the app replays files: `--replay <file> [--stream mic|system] [--speed 1x|max] [--engine auto|whisper|apple] [--ingest-url …] [--title …]` (`--transcribe-file` is the same flag). AVAssetReader decodes the first audio track of any AVFoundation-readable file — wav, aiff, m4a, mp3, mp4/mov video — straight to 16 kHz mono float, streamed in 100 ms slices so a long recording is never held whole. At `1x` the slices are paced on the wall clock and the run reports, per final, the time from the end of its words to the brain accepting the batch (p50/p90/max); at `max` it feeds as fast as it decodes, for bulk loading, and reports no latency. Every utterance takes the speaker of `--stream`; per-person labels stay out of v1.

Fixtures: `say -o file.aiff` scripts with `[[slnc N]]` pauses (written to a file, never played), and Caleb's old Fathom call recordings, downloaded by hand (the Fathom connector returns transcripts, not media).

The app also takes `--autostart solo|call` (start recording at launch) for a hands-on live check by the person; it is not used for automated tests.

## Risks / Trade-offs

- [Laptop speakers: call audio leaks into the mic and is transcribed twice, once as `me`] → recommend headphones; follow-up may enable voice processing on the input node or drop mic segments that duplicate a concurrent system segment.
- [Two Whisper transcriptions at once (mic + system) may contend for the GPU/ANE and push finals past 10 s] → measured during the live check; mitigations in order: lengthen the partial interval to 3 s, skip partials on the stream that is not speaking, or use the 632 MB compressed turbo variant.
- [Whisper hallucinates on silence or music ("Thank you.", repeated phrases)] → the VAD keeps silent audio out of chunks; a chunk whose text is a known silence artifact or a repeated n-gram run is dropped. Tunable after dogfooding.
- [Model download (~1.5 GB) fails or is slow] → Apple fallback keeps recording working; the menu shows download progress and the live engine; a failed download retries on next launch.
- [System audio includes everything playing — music, notification sounds, a YouTube tab] → v1 accepts it; tapping only the call app's process is a follow-up option.
- [Ad-hoc signing re-prompts permissions every rebuild] → self-signed identity script; ad-hoc remains the fallback.
- [A crash leaves a meeting `recording` forever] → readers can see the last utterance time; on next launch the recorder marks any meeting it started and did not end as `ended` (it remembers the open meeting id in `UserDefaults`).
- [Revision churn: each partial update writes a `node_revisions` row] → partials are produced every 1.5 s per open chunk and coalesced to at most one write per segment per batch; a 10-second sentence produces ~6 revisions. Acceptable at personal scale; revisit with pruning if it bloats.
- [Cursor correctness assumes one serial writer per meeting] → true for the recorder; documented on `getTranscript`.
- [Recording others without notice] → the indicator is for the person running it; telling call participants is the person's responsibility and stays out of the app.

## Migration Plan

No schema migration. Deploy = merge, then restart the launchd service (`pnpm mcp:service` re-install or `launchctl kickstart -k`) so `:5320` serves the new route and tool, then `pnpm recorder:bundle` and open the app. Rollback = revert; stored meeting/utterance nodes are ordinary nodes and can be left or deleted by source system.
