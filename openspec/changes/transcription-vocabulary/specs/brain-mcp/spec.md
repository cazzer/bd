# Spec Delta

## ADDED Requirements

### Requirement: Transcript correction tool

The server SHALL expose a write tool `brain_correct_transcript` taking an utterance id, `heard`, and `meant`, which writes one correction per the transcription-vocabulary correction contract: the correction node and its `corrects` edge, in one transaction and attributed like every other agent write. It SHALL be refused in read-only mode. A node of type `transcript_correction` written through `brain_write` SHALL be validated against the same metadata contract before anything is persisted.

#### Scenario: Session records a correction from the person
- **WHEN** the person tells their session "cherubles was chain of custody" and the session calls `brain_correct_transcript` with the utterance's id, `heard: "cherubles"`, `meant: "chain of custody"`
- **THEN** the correction node and its `corrects` edge are stored under one agent ingest run, and the response names the correction's id

#### Scenario: Wrong utterance
- **WHEN** the id names a node that is not an utterance, or names no node
- **THEN** the call is refused naming the utterance id, and nothing is stored

#### Scenario: Malformed correction through brain_write
- **WHEN** a session writes a `transcript_correction` with an empty `meant` through `brain_write`
- **THEN** the whole call is refused naming the item and `meant`, and nothing from the batch is persisted

### Requirement: Meeting context tool

The server SHALL expose a write tool `brain_set_meeting_context` taking a meeting id (recorder id or node id) and a calendar title and/or attendees. It writes or replaces that meeting's context node and `about` edge in one transaction, attributed like other agent writes, and is refused in read-only mode. A `meeting_context` written through `brain_write` SHALL be validated against the same contract.

#### Scenario: Session that found the calendar event
- **WHEN** a session with a calendar connector calls `brain_set_meeting_context` with a recording's meeting id, the event's title, and its attendees
- **THEN** the context node and its `about` edge are stored under one agent ingest run, and the response names the context node's id

#### Scenario: Unknown meeting
- **WHEN** the meeting id names no stored meeting
- **THEN** the call is refused naming the meeting id, and nothing is stored

### Requirement: Meeting context tool merges by field

`brain_set_meeting_context` SHALL accept `speakers` alongside the calendar fields. A field the call omits SHALL keep its stored value, `null` SHALL remove it, and a given value SHALL replace it, so separate sessions writing calendar context and speaker names never erase each other's fields.

#### Scenario: Speaker names added after the calendar match
- **WHEN** a context holds a calendar title and attendees, and a later call passes only `speakers`
- **THEN** the context holds the calendar title, the attendees, and the speakers

#### Scenario: Removing a field
- **WHEN** a call passes `calendarTitle: null` for a context that also has attendees
- **THEN** the calendar title is removed and the attendees remain

### Requirement: Vocabulary preview tool

The server SHALL expose a read tool `brain_vocabulary` that takes the same inputs as the loopback slice endpoint and returns the same slice, so a session can see what the recorder will be given. It SHALL work in read-only mode and respect the response budget.

#### Scenario: Previewing a meeting's vocabulary
- **WHEN** a session calls `brain_vocabulary` with a meeting title
- **THEN** it receives the ranked terms with tier and reason, the prompt string, and the caps applied, identical to what `POST /vocabulary/slice` answers for the same input
