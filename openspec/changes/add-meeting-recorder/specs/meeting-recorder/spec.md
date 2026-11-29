# Spec Delta

## Purpose

Defines what the macOS recorder captures, how it shows that it is capturing, what it never keeps, and how its transcript reaches the brain, so live breakdown mode can rely on a transcript arriving within seconds.

## ADDED Requirements

### Requirement: Explicit start and stop with two modes

The recorder SHALL capture audio only between an explicit start and stop chosen by the person from its menu. Two modes SHALL be offered: `call` (microphone and system audio) and `solo` (microphone only). Nothing SHALL be captured at launch or by detection in this version.

#### Scenario: Solo brainstorm
- **WHEN** the person chooses "Start solo brainstorm"
- **THEN** only the microphone is captured, and a meeting with mode `solo` and status `recording` reaches the brain

#### Scenario: Call
- **WHEN** the person chooses "Start call"
- **THEN** the microphone and the system audio output are both captured, and a meeting with mode `call` reaches the brain

#### Scenario: Stop
- **WHEN** the person chooses "Stop"
- **THEN** capture ends, pending segments are finalized and delivered, and the meeting is marked `ended` with `ended_at`

### Requirement: Visible recording indicator

While any audio is being captured, the recorder's menu-bar icon SHALL show a distinct recording state (filled red), and the menu SHALL show the mode and elapsed time. When idle, the icon SHALL show an idle state.

#### Scenario: Indicator follows capture
- **WHEN** recording starts and later stops
- **THEN** the icon is in the recording state for exactly that interval

### Requirement: No audio is stored

The recorder SHALL NOT write captured audio to disk or send it off the machine. Audio buffers SHALL exist only in memory between capture and transcription. Transcription SHALL run on the device with no credential; no audio SHALL leave the machine. (A one-time model download carries no audio.)

#### Scenario: Nothing audio-shaped is left behind
- **WHEN** a recording completes
- **THEN** no audio file exists from that session, and the only output is text in the brain

### Requirement: Speaker labels by stream

Utterances from the microphone SHALL be labelled speaker `me` (stream `mic`); utterances from system audio SHALL be labelled speaker `others` (stream `system`).

#### Scenario: Two streams, two labels
- **WHEN** the person speaks and a call participant replies
- **THEN** the person's words are stored with speaker `me` and the participant's with speaker `others`

### Requirement: Transcript delivered within seconds

The recorder SHALL deliver partial and final segments to the ingest endpoint in batches at least every 2 seconds while text is pending, so a final segment is readable in the brain within 10 seconds of the words being spoken under normal load. A partial for a segment SHALL be re-sent at most once per batch. Batches SHALL be delivered in order, one at a time.

#### Scenario: Words show up quickly
- **WHEN** the person says a sentence and pauses
- **THEN** that sentence is readable through the transcript read as a final utterance within 10 seconds

### Requirement: Delivery survives a server outage

If the ingest endpoint is unreachable or answers with a server error, the recorder SHALL keep pending segments in memory and retry with backoff (capped at 30 seconds), coalescing a segment's newer text over older unsent text, and SHALL show the delivery problem in its menu. A `400` answer SHALL NOT be retried; it SHALL be shown in the menu and the batch dropped.

#### Scenario: Server restarts mid-call
- **WHEN** the brain server is down for 20 seconds during a call and comes back
- **THEN** every final segment spoken during the outage is stored after it returns, with no duplicates

### Requirement: Transcription engine with fallback

The recorder SHALL transcribe with the Whisper large-v3-turbo engine once its model is available, conditioned on a configurable vocabulary list, and SHALL fall back to the operating system's speech engine while it is not. The menu SHALL show which engine is live and any model download progress.

#### Scenario: First recording before the model is ready
- **WHEN** recording starts while the Whisper model is still downloading
- **THEN** utterances are transcribed by the fallback engine and still reach the brain, and the menu names the fallback engine

#### Scenario: Vocabulary hints
- **WHEN** someone says "Bramble" with the default vocabulary list in place
- **THEN** the Whisper engine is given that list as its prompt for every chunk

### Requirement: File replay input

The recorder SHALL replay an audio or video file (at least wav, aiff, m4a, and mp4) through the same chunking, transcription, and delivery as a live recording, without playing it on a speaker or using the microphone. The person SHALL choose which stream labels the file (`mic` or `system`) and the speed: `1x` paces the file on the wall clock and reports each final's latency from the end of its words to the brain accepting it; `max` feeds it as fast as it decodes.

#### Scenario: Latency test from a recording
- **WHEN** the person replays a call recording with stream `system` at `1x`
- **THEN** its utterances reach the brain labelled `others` as the file plays, and the run reports p50, p90, and max latency over the finals

#### Scenario: Bulk load
- **WHEN** the person replays the same file at `max`
- **THEN** the whole file is transcribed and delivered without waiting on the wall clock, and no latency is reported
