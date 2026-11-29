# Spec Delta

## ADDED Requirements

### Requirement: Lines follow speaker turns and sentences

The recorder SHALL keep a line open while one person keeps talking, re-sending it as a partial at the partial interval, and SHALL close it on the first of: a change of voice on system audio, a pause of the pause threshold, the line's text ending a sentence followed by the sentence-pause threshold, or the line reaching the length cap. On a change of voice, the closed line SHALL end where the new voice starts and the new voice's words SHALL begin a new line.

#### Scenario: Two people with a short gap
- **WHEN** one call participant finishes and another starts 0.4 s later, within the pause threshold
- **THEN** the first participant's words and the second's are stored as separate utterances, each with its own speaker label

#### Scenario: A sentence with a breath in the middle
- **WHEN** a person pauses 0.7 s mid-sentence and then finishes the sentence
- **THEN** the whole sentence is one utterance

#### Scenario: A sentence end and a short pause
- **WHEN** a person ends a sentence and is quiet for the sentence-pause threshold
- **THEN** the line closes and its final is sent, without waiting for the full pause threshold

#### Scenario: A long monologue
- **WHEN** one person talks without pausing for longer than the length cap
- **THEN** the line closes at the cap and the following words start a new line

#### Scenario: The microphone is one voice
- **WHEN** the person talks on the mic in a solo brainstorm
- **THEN** mic lines close only on a pause, a sentence end, or the length cap

### Requirement: Mic lines split at call lines

In a call, the recorder SHALL also close an open mic line where a call line starts and where one ends (allowing a short echo tail), so that call audio picked up by the microphone never shares a mic line with the person's own words.

#### Scenario: An echo followed by the person's reply
- **WHEN** the mic picks up a call line from the speakers and the person replies less than the pause threshold later
- **THEN** the echo and the reply are separate mic lines, the echo is dropped by echo suppression, and the reply is stored as `me` with the time it was spoken

### Requirement: Segmentation thresholds are per-mode settings

The pause threshold, sentence-pause threshold, length cap, and partial interval SHALL be settings in the recorder's settings file, each with a default for `call` and a default for `solo`. A missing or invalid value SHALL fall back to its default. Defaults: call pause 1.2 s, call sentence pause 0.6 s, solo pause 2.0 s, solo sentence pause 1.0 s, length cap 30 s and partial interval 1.5 s in both modes.

#### Scenario: Defaults per mode
- **WHEN** no segmentation settings are present
- **THEN** a call closes lines after 1.2 s of quiet and a solo brainstorm after 2.0 s

#### Scenario: An override for one mode
- **WHEN** the settings file sets the solo pause to 3 s
- **THEN** solo lines close after 3 s of quiet and calls still close after 1.2 s

#### Scenario: A bad value
- **WHEN** the settings file sets a pause of -1
- **THEN** that mode uses its default pause
