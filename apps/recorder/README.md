# Breakdown Recorder

A menu-bar app that records a call or a solo brainstorm, transcribes it on this Mac, and writes it into the brain as it is spoken. A Claude session reads it with `brain_transcript`. Spec and design: `openspec/changes/add-meeting-recorder/`.

## Build and run

```bash
pnpm recorder:test                                  # RecorderCore unit tests
apps/recorder/scripts/make-signing-identity.sh      # once per Mac (see Permissions)
pnpm recorder:bundle                                # build/Breakdown Recorder.app
pnpm recorder:open
```

Xcode isn't needed; the Swift 6 Command Line Tools are enough.

The app posts to the brain server at `http://127.0.0.1:5320/ingest/recorder`, the always-on launchd service. After pulling this change, restart that service (`pnpm mcp:service`) so it serves the route. Until then the menu shows "delivery paused", keeps the text in memory, and retries.

To point the app at another server, pass `--ingest-url <url>` or set `BREAKDOWN_INGEST_URL`.

## Using it

- **Start call** records your microphone as `me` and everything the Mac plays as `others`.
- **Start solo brainstorm** records only the microphone.
- **Stop** finishes the last sentence, marks the meeting ended, and sends everything that's left.
- The icon turns red only while audio is being captured.
- Use headphones on calls. Through laptop speakers, the other side's voices also reach the mic and get transcribed a second time as `me`.

Audio is never written to disk and never leaves the Mac. Only text reaches the brain.

## Transcription

Whisper large-v3-turbo runs through WhisperKit. On first launch the app downloads the model (~1.5 GB) from Hugging Face into `~/Library/Application Support/Breakdown Recorder/models`. Until the download finishes, Apple's on-device speech engine fills in, and the menu shows which engine is live.

Names and jargon come from a vocabulary list that Whisper gets as its prompt. Open it with **Edit vocabulary…**: it's a JSON array of strings, and changes apply on the next launch.

## Permissions

macOS asks once each for **Microphone** and **System Audio Recording**.

macOS ties those grants to the app's signature. `make-signing-identity.sh` adds a self-signed "Breakdown Recorder Local" identity to your login keychain, and `bundle.sh` signs every build with it, so the grants survive rebuilds. Without the identity, builds are signed ad hoc and macOS asks again after each rebuild.

## Testing with a recording (no speakers, no mic)

```bash
say -o /tmp/talk.aiff "For the Bramble rollout we start with Fernhill. [[slnc 1500]] Then MK's."
apps/recorder/.build/debug/BreakdownRecorder --replay /tmp/talk.aiff --stream system --speed 1x --engine whisper
```

`--replay` feeds any audio or video file through the same chunking, engine, and delivery as a live recording. It reads wav, aiff, m4a, and mp3, and the audio track of mp4/mov video. Nothing is played aloud.

- `--stream mic|system` labels every utterance `me` or `others`.
- `--speed 1x` paces the file in real time and prints latency (from the end of each sentence to when it lands in the brain).
- `--speed max` (the default) loads the file as fast as it can.
- `--engine apple` forces the fallback engine, and `--title` names the meeting.

Call recordings downloaded from Fathom work as fixtures.

For a hands-on live check, use `--autostart solo|call` to start recording at launch. Run it off a call, with headphones on:

```bash
open "apps/recorder/build/Breakdown Recorder.app" --args --autostart solo
```
