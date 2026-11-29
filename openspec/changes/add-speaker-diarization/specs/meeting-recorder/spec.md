# Spec Delta

## MODIFIED Requirements

### Requirement: Speaker labels by stream

Utterances from the microphone SHALL be labelled speaker `me` (stream `mic`). Utterances from system audio (stream `system`) SHALL be labelled per voice, `speaker-1`, `speaker-2`, … numbered from 1 in the order each voice is first heard in the meeting, and a voice SHALL keep its label for the rest of the meeting. Diarization SHALL run on the device. A system utterance transcribed while no diarization result is available SHALL be labelled `others`.

#### Scenario: Two streams, two labels
- **WHEN** the person speaks and a call participant replies
- **THEN** the person's words are stored with speaker `me` and the participant's with speaker `speaker-1`

#### Scenario: Three people on the call
- **WHEN** three participants take turns on the call, each speaking several times
- **THEN** their utterances carry three distinct labels, `speaker-1`, `speaker-2`, and `speaker-3`, and each participant's later utterances carry the same label as their first

#### Scenario: Diarization not ready yet
- **WHEN** a system utterance is transcribed before the diarization model has loaded
- **THEN** it is stored with speaker `others`, and system utterances after the model loads carry `speaker-<n>` labels

#### Scenario: Partial label settles on the final
- **WHEN** a system segment is sent as a partial before the diarization result for its audio is settled
- **THEN** the partial may carry a provisional label, and the segment's final carries the settled label

### Requirement: File replay input

The recorder SHALL replay an audio or video file (at least wav, aiff, m4a, and mp4) through the same chunking, transcription, diarization, echo suppression, and delivery as a live recording, without playing it on a speaker or using the microphone. The person SHALL choose either one file and the stream it labels (`mic` or `system`), or two files fed together on one clock as the `mic` and `system` streams. The person SHALL choose the speed: `1x` paces the file on the wall clock and reports each final's latency from the end of its words to the brain accepting it; `max` feeds it as fast as it decodes.

#### Scenario: Latency test from a recording
- **WHEN** the person replays a call recording with stream `system` at `1x`
- **THEN** its utterances reach the brain labelled per voice as the file plays, and the run reports p50, p90, and max latency over the finals

#### Scenario: Bulk load
- **WHEN** the person replays the same file at `max`
- **THEN** the whole file is transcribed and delivered without waiting on the wall clock, and no latency is reported

#### Scenario: Two-stream replay
- **WHEN** the person replays one file as `mic` and another as `system`
- **THEN** both are fed on one shared clock into one call meeting, mic utterances labelled `me` and system utterances labelled per voice

## ADDED Requirements

### Requirement: Echo suppression on the microphone

In a call, the recorder SHALL keep call audio that the microphone picks up from the speakers out of the `me` lines. A mic line whose text closely matches a system line spoken within the preceding few seconds SHALL NOT be delivered, and no partial of it SHALL remain in the brain. A mic line that does not match any recent system line SHALL be delivered as before.

#### Scenario: Call audio on speakers
- **WHEN** a call is replayed as `system` and the same audio, delayed and quieter, is replayed as `mic`
- **THEN** the meeting holds the system lines and no `me` line repeating them

#### Scenario: The person talks during the call
- **WHEN** the mic file also carries lines only the person says
- **THEN** those lines are delivered as `me`, in addition to the system lines

#### Scenario: Solo mode is untouched
- **WHEN** the recording mode is `solo`
- **THEN** no mic line is dropped by echo suppression, since there is no system stream to match
