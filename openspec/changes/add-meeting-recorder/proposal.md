# Proposal

## Why

Live breakdown mode needs a Claude session to read "what we just discussed" within seconds of it being said. Today the only transcript source is Fathom, which arrives after the call ends, and solo brainstorms at the laptop produce no transcript at all. A recorder that transcribes on this Mac and writes into the brain as people talk closes that gap, and the whiteboard half of live mode (designed in parallel) reads the same nodes.

## What Changes

- **New `apps/recorder`**: a native macOS menu-bar app (Swift, Swift Package Manager, no Xcode project) that records a call (microphone plus system audio) or a solo brainstorm (microphone only), started and stopped by hand, with a recording indicator visible in the menu bar the whole time it is capturing.
- **On-device transcription** with WhisperKit running Whisper large-v3-turbo (CoreML, ~1.5 GB, downloaded once, no credential), conditioned on a vocabulary prompt for names and jargon. Apple's built-in `SpeechTranscriber` sits behind the same small transcriber interface as a fallback, used until the Whisper model is ready. Partial results are sent while a segment is still being spoken and replaced by the final text for the same segment.
- **Speakers, first cut**: the microphone stream is `me`, the system-audio stream is `others`. Naming call participants (reading Zoom's or Meet's active-speaker indicator through macOS Accessibility) is a follow-up change; the `speaker` field is free text so that change needs no contract change.
- **Raw audio is never written to disk.** Buffers go from capture to the transcriber and are dropped.
- **New ingest endpoint** `POST /ingest/recorder` on the always-on MCP HTTP server (`127.0.0.1:5320`): one batch of utterances plus their meeting, written as `meeting` and `utterance` nodes and `child_of` edges under `source_system = 'recorder'`, in one transaction and one ingest run per batch.
- **New MCP read tool** `brain_transcript`: the utterances of one meeting (the latest by default) in spoken order, either the newest N or those changed since a cursor, so a polling session reads only what moved.

Rejected alternatives, named:
- *Apple `SpeechTranscriber` as the primary engine*: no download and built-in partial/final results, but the one published head-to-head on real clips (9to5Mac) measured 10.3% WER against Whisper large-v3-turbo's 1.5%, and it takes no vocabulary hints. Kept as the fallback.
- *Parakeet via FluidAudio*: fast, but no prompt conditioning for names.
- *Cloud STT (Deepgram, AssemblyAI, OpenAI)*: needs an API key; ruled out by the architecture rule.
- *Live diarization (`speaker-1`, `speaker-2`)*: labels shift early in a call and add a second model; the app already shows who is talking, which the follow-up reads directly.
- *Ingest on the web server (`:4310`)*: that server runs only under `pnpm dev`; recording must not depend on the editor being open.
- *Writing to Postgres from Swift*: would put the node contract in a second language with a second validation path.

## Capabilities

### New Capabilities
- `meeting-transcripts`: the meeting/utterance node contract, the loopback ingest endpoint that writes it, and its guarantees (idempotent re-send, final text never replaced by a partial, all-or-nothing batches).
- `meeting-recorder`: the macOS recorder's observable behavior — modes, consent indicator, what it captures and never stores, speaker labels, delivery and retry.

### Modified Capabilities
- `brain-mcp`: adds the `brain_transcript` read tool.

## Impact

- New code: `apps/recorder` (Swift package + bundling script), `packages/core/src/meetings.ts` (contract, batch write, transcript read), an ingest route in `apps/mcp/src/http-server.ts`, a read tool in `apps/mcp/src/tools/read.ts`.
- No migration: `meeting` and `utterance` are new `node_type` values (open text); edges use the existing `child_of`.
- Architecture rule: depends on the revised CLAUDE.md wording on `main` ("No model credential, no per-token billing, and reads never depend on a model"), which permits on-device speech-to-text. The on-device speech model is not a dependency of this codebase's read or write path — the server only stores text.
- macOS permissions: Microphone and System Audio Recording, granted once to the signed app bundle.
- Toolchain: Swift 6 Command Line Tools are enough; Xcode is not required. New Swift dependency: WhisperKit 1.1.1 (MIT).
- Disk/compute: ~1.5 GB model in Application Support; more GPU/ANE than Apple's engine while recording.
