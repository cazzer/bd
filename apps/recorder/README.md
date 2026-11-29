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

- **Start call** records your microphone as `me` and everything the Mac plays as the call side, where each voice gets its own label (see Speakers).
- **Start solo brainstorm** records only the microphone.
- **Stop** finishes the last sentence, marks the meeting ended, and sends everything that's left.
- The icon turns red only while audio is being captured.
- Headphones give the cleanest mic. On laptop speakers, echo suppression keeps the call's voices from being transcribed a second time as `me` (see Speakers).

Audio never leaves the Mac, and only text reaches the brain. The one audio the app keeps is a ~2 s clip around each word Whisper was unsure of (see Uncertain words), deleted after 7 days.

## Transcription

Whisper large-v3-turbo runs through WhisperKit. On first launch the app downloads the model (~1.5 GB) from Hugging Face into `~/Library/Application Support/Breakdown Recorder/models`. Until the download finishes, Apple's on-device speech engine fills in, and the menu shows which engine is live.

Names and jargon come from the brain. At the start of a recording the app asks `POST /vocabulary/slice` on the brain server (same host and port as ingest) for the meeting's terms, then again every 2 minutes, and gives them to Whisper as its prompt from the next line on. Corrections made with `brain_correct_transcript` come first. `brain_vocabulary` shows a session exactly what the recorder gets.

If the server doesn't answer within 1 s, the app keeps the last terms it got, or uses `vocabulary.fallback` from Settings, which is empty by default. The app ships no terms of its own. An old `vocabulary.json` beside `settings.json` is still used as the fallback when the setting is absent.

## Uncertain words

On each finished line, Whisper scores every word. Words under `uncertainty.threshold` (default 0.8, at most 8 per line) are sent with the line, and `brain_transcript` shows them as `word(?)`. The stored text stays plain, so search and corrections see the words as spoken.

Each uncertain word also gets a clip: about 2 s of the audio around it, as a 16 kHz WAV in `~/Library/Application Support/Breakdown Recorder/clips/<meeting>/`. The clip's path rides along with the word, so you can listen and then correct it with `brain_correct_transcript`. Clips are deleted after 7 days (checked at launch and hourly), never sent anywhere, and turned off with `"uncertainty": { "clips": false }`.

## Speakers

On the call side, each voice is labelled `speaker-1`, `speaker-2`, … in the order they first talk, and keeps that label for the whole meeting. Your mic is always `me`. Labels, not names: mapping them to people is a later change.

Diarization runs on this Mac with [FluidAudio](https://github.com/FluidInference/FluidAudio) (Apache-2.0, pinned in `Package.swift`). The model downloads once from Hugging Face into `~/Library/Application Support/Breakdown Recorder/models/fluidaudio`. Until it's loaded, call lines are labelled `others`, and the menu's "Speakers" line shows its state.

| `diarizer` | Model | Voices | Notes |
|---|---|---|---|
| `sortformer` | Sortformer v2.1 (NVIDIA Open Model License) | up to 4 | ~1 s to settle a label |
| `sortformer-v2` | Sortformer v2 | up to 4 | documented as better with many voices |
| `lseend` | LS-EEND (MIT) | up to 10 | **not recommended**: collapsed to 2 labels on a real 4-voice call |

The default and the measured comparison are in `openspec/changes/add-speaker-diarization/tasks.md` (6.2).

**Echo suppression** (calls only), two layers:
1. macOS voice processing on the mic, with other-audio ducking at minimum. If it can't start on your devices, the mic is recorded without it.
2. Mic lines are cut wherever a call line starts or ends, so an echo never shares a line with your own words, and a mic line whose words repeat a call line from the last few seconds is dropped. While the call side is talking, your live (partial) text is held back and only your finished lines are sent, so a dropped echo never leaves a stray line in the brain.

## Settings

`~/Library/Application Support/Breakdown Recorder/settings.json`, every key optional:

```json
{
  "diarizer": "sortformer",
  "voiceProcessing": true,
  "segmentation": {
    "call": { "pause": 1.2, "sentencePause": 0.6, "maxLine": 30, "partialInterval": 1.5 },
    "solo": { "pause": 2.0, "sentencePause": 1.0, "maxLine": 30, "partialInterval": 1.5 }
  },
  "vocabulary": { "fallback": [], "pinned": [], "maxTerms": 24, "maxChars": 400, "refreshSeconds": 120 },
  "uncertainty": { "threshold": 0.8, "clips": true }
}
```

**Vocabulary**: `fallback` is used until the brain answers; `pinned` names always go first in the prompt, for example `"pinned": ["Acme", "Zephyr Labs"]`. `maxTerms` (1-60) and `maxChars` (50-1000) are sent with each request, and `refreshSeconds` (30-3600) sets how often it is asked again.

**Segmentation**:

The values shown are the defaults. A line stays open while one person talks (re-sent as a partial every `partialInterval` seconds) and closes on the first of:
1. a change of voice on the call side;
2. `pause` seconds of quiet;
3. `sentencePause` seconds of quiet after the text ends a sentence;
4. `maxLine` seconds.

A value that's missing, the wrong type, or out of range (pause 0.3-10, sentence pause 0.2-pause, max line 5-30, partial interval 0.5-10) uses its default.

**Edit settings…** in the menu opens the file (created as `{}` if missing). Changes apply to the next recording; the clip sweep and engine start-up read it at launch. `--diarizer <name|off>` and `--no-voice-processing` override it for one run, and replay takes `--settings <file>` to try another file.

## A brain on another host

The recorder talks to one server for ingest and vocabulary: `--ingest-url`, else `BREAKDOWN_INGEST_URL`, else `http://127.0.0.1:5320/ingest/recorder`. The slice is read from the same origin.

A server on this Mac, reached over loopback, needs no token. One that is not a loopback peer (docker compose, a tailnet host) admits clients by token. Mint one on the brain's host:

```bash
pnpm -s client-token create recorder --scope agent
```

Give it to the recorder with `--token`, else `BREAKDOWN_TOKEN`, else `"token"` in `settings.json`. The menu-bar app doesn't see your shell's environment, so for the app use the settings file, and keep it private (`chmod 600`). The token is sent as `Authorization: Bearer` only when set, and is never logged. If the server answers 401 or 403, the menu shows **Brain: needs a token** and the unsent text waits until a delivery succeeds.

## Permissions

macOS asks once each for **Microphone** and **System Audio Recording**.

macOS ties those grants to the app's signature. `make-signing-identity.sh` adds a self-signed "Breakdown Recorder Local" identity to your login keychain, and `bundle.sh` signs every build with it, so the grants survive rebuilds. Without the identity, builds are signed ad hoc and macOS asks again after each rebuild.

## Testing with a recording (no speakers, no mic)

```bash
say -o /tmp/talk.aiff "For the Acme rollout we start with Zephyr Labs. [[slnc 1500]] Then Quorvex."
apps/recorder/.build/debug/BreakdownRecorder --replay /tmp/talk.aiff --stream system --speed 1x --engine whisper
```

`--replay` feeds any audio or video file through the same chunking, engine, and delivery as a live recording. It reads wav, aiff, m4a, and mp3, and the audio track of mp4/mov video. Nothing is played aloud.

- `--stream mic|system`: mic lines are `me`; system lines are labelled per voice (`--diarizer off` labels them `others`). Replay waits for the speaker model before it starts.
- `--replay-mic <file> --replay-system <file>` feeds both streams on one clock into one call, with echo suppression between them. The run prints the lines it dropped.
- `--speed 1x` paces the file in real time and prints latency (from the end of each sentence to when it lands in the brain).
- `--speed max` (the default) loads the file as fast as it can.
- `--engine apple` forces the fallback engine, and `--title` names the meeting.
- Vocabulary comes from the `--ingest-url` server's `/vocabulary/slice`, as live; `--no-vocabulary` skips it. Uncertain words print under each line as `word(score)`.
- Clips go to a temporary folder deleted when the run ends, so replaying a private recording leaves no audio behind. `--keep-clips` writes them to the app's clips folder instead.

Call recordings downloaded from Fathom work as fixtures. `scripts/make-fixtures.sh <dir>` writes synthetic ones with `say` and `ffmpeg` (nothing is played): three voices on a call, a mic track with that call bleeding in, and `uncertain.m4a` with made-up names for word confidence.

```bash
apps/recorder/scripts/make-fixtures.sh /tmp/fx
apps/recorder/.build/debug/BreakdownRecorder --replay /tmp/fx/voices.m4a --stream system
apps/recorder/.build/debug/BreakdownRecorder --replay-mic /tmp/fx/echo-mic.m4a --replay-system /tmp/fx/echo-system.m4a
```

For a hands-on live check, use `--autostart solo|call` to start recording at launch. Run it off a call, with headphones on:

```bash
open "apps/recorder/build/Breakdown Recorder.app" --args --autostart solo
```
