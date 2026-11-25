# Tasks

## 1. Contract and batch write in core

- [x] 1.1 `packages/core/src/meetings.ts`: constants (`MEETING_NODE_TYPE`, `UTTERANCE_NODE_TYPE`, `RECORDER_SOURCE_SYSTEM`, limits), `RecorderBatch` type, `normalizeRecorderBatch` (event-time via `normalizeOccurredAt`, mode/status/speaker/stream/segment-key/text checks; errors name `meeting` or `utterances[i]` and the field) and the external-id builders. Module header documents the contract (design.md decisions 4, 7). Exported from `index.ts`
- [x] 1.2 `writeRecorderBatch(db, batch)`: guard read for stored finals, one ingest run (`recorder`, actor `recorder`), nodes + `child_of` edges in one transaction, run closed with counts or error. Returns `{ created, updated, unchanged, skipped, ingestRunId, meetingId }`
- [x] 1.3 Tests (`meetings.test.ts`, real Postgres): new meeting + 3 utterances creates 4 nodes and 3 edges; identical re-send is all `unchanged` with no new revision; partial → final updates in place; final → partial is skipped and text kept; an utterance with a zone-less `occurred_at` rejects the batch naming it, nothing stored; ending a meeting sets `status`/`ended_at`. `pnpm check` passes

## 2. Transcript read in core

- [x] 2.1 `getTranscript(db, { meetingId?, cursor?, limit? })` per design.md decision 8, with an opaque cursor encoder/decoder (invalid cursor → error naming `cursor`); unknown or non-meeting id → error naming `meetingId`; no meetings → `{ meeting: null, utterances: [] }`
- [x] 2.2 Tests: tail returns newest N in spoken order; cursor round-trip returns only changed rows (a new final and a partial turned final); `hasMore` paging over changed rows; latest meeting chosen by `occurred_at`; merged-away utterance resolves to survivor. `pnpm check` passes

## 3. Ingest endpoint and MCP tool

- [x] 3.1 `apps/mcp/src/recorder-ingest.ts`: size-capped body read (1 MiB → 413), validation by core's `normalizeRecorderBatch` alone (no second schema), `BRAIN_READ_ONLY` → 403, core errors → 400 with the message, otherwise 200 with counts; routed from `http-server.ts` for `POST /ingest/recorder` after the existing guards (405 for other methods). Header comment explains why it lives here (design.md decision 6)
- [x] 3.2 Tests (`recorder-ingest.test.ts` against a started server): valid batch 200 with counts; invalid batch 400 and nothing stored; foreign Origin 403; read-only 403; oversized 413; GET 405
- [x] 3.3 `brain_transcript` in `apps/mcp/src/tools/read.ts` (schema, description telling a session to poll with `cursor`, budgeted response); tool-list and handler tests updated; `server.ts` instructions mention it. `pnpm check` passes apart from the pre-existing `startup.test.ts` failure (committed `.mcp.json` has no `brain` entry)

## 4. Recorder core logic (Swift, testable without devices or models)

- [x] 4.1 `apps/recorder/Package.swift` (macOS 26 minimum, Swift 6 language mode where WhisperKit allows), dependency WhisperKit pinned `exact: "1.1.1"`, targets `RecorderCore`, `BreakdownRecorder`, `RecorderCoreTests`; `.gitignore` for `.build/` and `build/`. `swift build` succeeds with Command Line Tools only
- [x] 4.2 `RecorderCore`: `Transcriber` protocol (design.md decision 3); `Chunker` (16 kHz energy VAD: open on speech, close after 0.6 s silence or 20 s, partial cadence 1.5 s, wall-clock times from sample offsets, stable `<stream>-<seq>` keys; decision 4); silence-artifact filter; `Batcher` (coalescing, final-wins, serial in-flight, backoff 1 s doubling to 30 s, 400-drop; decision 5); `IngestPayload` encoding matching the endpoint's JSON; `Vocabulary` (default list, load/save JSON)
- [x] 4.3 `swift test` with a fake `Transcriber`: speech then silence yields partials then one final under one key; 20 s of speech splits into two keys; a silent chunk sends nothing and burns no key; wall-clock offsets; coalescing keeps newest text; a final is never replaced by a later partial; backoff doubles and caps at 30 s; 400 drops the batch; payload JSON keys and ISO-8601 `Z` timestamps; silence artifacts ("Thank you.", "[BLANK_AUDIO]") dropped. Root script `pnpm recorder:test` runs it (`scripts/test.sh` loads the swift-testing macro plugin explicitly under Command Line Tools, which SwiftPM does not do on its own)

## 5. Recorder app

- [x] 5.1 `WhisperTranscriber`: WhisperKit with `openai_whisper-large-v3-v20240930_turbo`, `downloadBase` under Application Support, download progress reported, language `en`, `promptTokens` from the vocabulary (special tokens filtered), temperature fallback off for partials
- [x] 5.2 `AppleSpeechTranscriber` (`SpeechAnalyzer` + `SpeechTranscriber` over a finite chunk, assets via `AssetInventory`) and the engine factory: Whisper when loaded, else Apple, chosen per chunk
- [x] 5.3 `MicCapture` (AVAudioEngine input tap) and `SystemAudioCapture` (global process tap excluding self → private aggregate device → IO proc), both converted to 16 kHz mono float into a per-stream `Chunker`; no buffer ever written to disk
- [x] 5.4 `IngestClient` (URLSession POST to `http://127.0.0.1:5320/ingest/recorder`, overridable by `--ingest-url` / `BREAKDOWN_INGEST_URL`) driven by the `Batcher` timer
- [x] 5.5 Menu-bar UI: idle/recording icon (SF Symbols, red when recording), "Start call", "Start solo brainstorm", "Stop", elapsed time, live engine + model download progress, delivery status line, "Edit vocabulary…" (opens the JSON file), "Quit". On launch, a meeting left `recording` by a crash is posted as `ended`
- [x] 5.6 `--transcribe-file <path> [--stream mic|system] [--mode solo|call] [--engine whisper|apple]` headless mode (design.md decision 9)
- [x] 5.8 File replay (design.md decision 9): `--replay <file>` decodes wav/aiff/m4a/mp4 (video included) with AVAssetReader, streams 100 ms slices, `--speed 1x|max`, per-final latency report at 1x (`LatencyStats` in RecorderCore, unit-tested). Verified on wav, m4a, and mp4 fixtures
- [x] 5.7 `scripts/bundle.sh` (release build, `.app` assembly, `Info.plist` usage strings, sign with `RECORDER_SIGN_IDENTITY` if present else ad hoc) and `scripts/make-signing-identity.sh`; root scripts `pnpm recorder:bundle`, `pnpm recorder:open`. `apps/recorder/README.md` covers build, permissions, model download, vocabulary, headphones, and the file mode

## 6. End-to-end verification

- [x] 6.1 Automated: run the worktree's MCP server on a spare port, `say -o` two sentences containing "Bramble" and "Fernhill" to a file, `--transcribe-file` it with `--engine whisper` and again with `--engine apple` against that port, then `brain_transcript` (via an MCP client) shows the sentences as final `me` utterances under a `solo` meeting; note per-engine transcription time and whether the vocabulary words are spelled right
  - Measured 2026-11-24 (M5 Pro): Apple Speech 8.4 s of audio in 0.4 s, wrote "Brambel" and "grinder". Whisper large-v3-turbo 8.4 s in 2.8 s and 4.3 s in 1.9 s (partial passes included), spelled Bramble, Grinder, Fernhill, MK's, Copper Kettle right. Whisper first launch 187 s (download + first compile), warm load 75 s — the Apple fallback covers that window
- [x] 6.2 Latency by replay, not speakers: a 25.8 s `say -o` fixture with pauses, as mp4 video, `--stream system --speed 1x --engine whisper`: 6 finals labelled `others`, readable via `brain_transcript`; latency spoken end → in the brain p50 1.7 s, p90 2.1 s, max 2.1 s (2026-11-24, M5 Pro). Whisper spelled "Brambel" once in this run despite the vocabulary prompt
- [ ] 6.4 Replay one of Caleb's Fathom call recordings (downloaded by hand) at 1x with `--stream system`; record latency and transcript quality here
- [ ] 6.5 Hands-on by the person, off a call and on headphones: Start call and Start solo from the menu, grant Microphone and System Audio Recording once, confirm the red indicator and that utterances arrive. (A solo mic check on 2026-11-24 showed a final readable 8 s after speech, but it recorded the room during a call; no speaker or mic tests by an agent)
- [x] 6.3 `pnpm check` green (apart from the pre-existing `startup.test.ts` / `.mcp.json` failure); `openspec validate add-meeting-recorder --strict` passes

## Workflow follow-up

- Follow-up change: participant names via Accessibility (Zoom desktop first, then Meet in Chrome), writing `speaker` as the participant's display name.
- Restart the launchd brain service after merge so `:5320` serves the route and tool.
