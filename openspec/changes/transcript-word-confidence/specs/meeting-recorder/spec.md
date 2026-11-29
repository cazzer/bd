# Spec Delta

## MODIFIED Requirements

### Requirement: No audio is stored

The recorder SHALL NOT write captured audio to disk or send it off the machine, with one exception: a clip of about 2 s around each uncertain word (see "Uncertain words are captured on finals"), written under the recorder's own support folder and deleted once it is 7 days old. All other audio buffers SHALL exist only in memory between capture and transcription. Transcription SHALL run on the device with no credential; no audio, clips included, SHALL leave the machine. (A one-time model download carries no audio.)

#### Scenario: Nothing but clips is left behind
- **WHEN** a recording completes
- **THEN** the only audio files from that session are uncertain-word clips, each at most 3 s long, and the rest of the output is text in the brain

#### Scenario: Clips expire
- **WHEN** the recorder is running and a clip is more than 7 days old
- **THEN** the clip is deleted within an hour, or at the next launch if the recorder was not running

### Requirement: Transcription engine with fallback

The recorder SHALL transcribe with the Whisper large-v3-turbo engine once its model is available, conditioned on the meeting's vocabulary (see "Per-meeting vocabulary"), and SHALL fall back to the operating system's speech engine while it is not, giving it the same terms. The menu SHALL show which engine is live and any model download progress.

#### Scenario: First recording before the model is ready
- **WHEN** recording starts while the Whisper model is still downloading
- **THEN** utterances are transcribed by the fallback engine and still reach the brain, and the menu names the fallback engine

#### Scenario: Vocabulary hints
- **WHEN** the meeting's vocabulary contains a name and someone says it
- **THEN** the Whisper engine is given the vocabulary as its prompt for every chunk transcribed after it arrived

## ADDED Requirements

### Requirement: Per-meeting vocabulary

The recorder SHALL ask the brain's loopback vocabulary endpoint for the meeting's vocabulary when a recording starts, sending its meeting id and waiting at most about 1 s, and SHALL ask again about every 2 minutes while recording. When a request fails or times out, the recorder SHALL keep the last vocabulary it received for the meeting, or else use the fallback list. An answer with no terms SHALL be treated as no vocabulary from the brain, so the fallback list applies.

#### Scenario: Server up at start
- **WHEN** a recording starts and the endpoint answers within 1 s
- **THEN** the first lines are transcribed with the returned prompt

#### Scenario: Server down
- **WHEN** a recording starts and the endpoint does not answer
- **THEN** recording starts without waiting longer than about 1 s, using the fallback list, and switches to the slice once a later request succeeds

#### Scenario: A brain with no terms yet
- **WHEN** the endpoint answers with no terms and the settings file has a fallback list
- **THEN** the fallback list is the prompt

#### Scenario: A correction mid-call
- **WHEN** a session records a correction during a call
- **THEN** the corrected term is in the prompt within about 2 minutes, and lines already final are unchanged

### Requirement: Vocabulary changes apply forward

A new vocabulary SHALL apply from the next transcription on and SHALL NOT cause already-final text to be transcribed again. Pinned names from the settings file SHALL come before the slice's terms, and the prompt SHALL be cut at a term boundary, dropping the last terms, to fit the engine's prompt limit.

#### Scenario: A refresh during a line
- **WHEN** a new vocabulary arrives while a line is being transcribed
- **THEN** that transcription finishes with the old prompt and the next one uses the new prompt

#### Scenario: Too many terms
- **WHEN** pinned names plus the slice exceed the prompt limit
- **THEN** the pinned names and the first slice terms are kept and the last terms are dropped whole

### Requirement: No built-in vocabulary

The recorder SHALL NOT ship terms specific to any organization. The fallback list and pinned names SHALL be per-machine settings in the recorder's settings file, both empty by default. An existing legacy vocabulary file SHALL be used as the fallback list when the setting is absent.

#### Scenario: Fresh install, server down
- **WHEN** the recorder runs with no settings file and the endpoint is unreachable
- **THEN** Whisper is given no prompt

#### Scenario: A machine with its own list
- **WHEN** the settings file sets a fallback list and the endpoint is unreachable
- **THEN** that list is the prompt

### Requirement: Uncertain words are captured on finals

When the Whisper engine transcribes a final, the recorder SHALL attach to the utterance every word whose probability is below the uncertainty threshold (a setting, default 0.8), lowest first, at most 8, each with its index among the line's words, its offset and duration within the line, its score, and the path of its clip. A word that cannot be matched to the line's final text SHALL be left out. Partials and the fallback engine SHALL carry no uncertain words.

#### Scenario: A name Whisper is unsure of
- **WHEN** a final contains a word Whisper scored at 0.3
- **THEN** the utterance carries that word as uncertain with its score, and a clip of about 2 s centred on it exists on disk

#### Scenario: A clear line
- **WHEN** every word in a final scores above the threshold
- **THEN** the utterance carries no uncertain words and no clip is written

#### Scenario: Many shaky words
- **WHEN** a final has 15 words below the threshold
- **THEN** only the 8 lowest-scored are attached and clipped
