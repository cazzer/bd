# Spec Delta

## ADDED Requirements

### Requirement: Transcript tool

The server SHALL expose a read tool `brain_transcript` (optional `meetingId`, `cursor`, `limit` 1-500) returning the meeting, its utterances (id, speaker, stream, text, occurred_at, ended_at, final) per the meeting-transcripts transcript read, `cursor`, and `hasMore`. It SHALL work in read-only mode and respect the response budget.

#### Scenario: Reading the live call
- **WHEN** a session calls `brain_transcript` with no arguments during a recording
- **THEN** it receives the current meeting with `status = 'recording'` and its latest utterances in spoken order

#### Scenario: Polling for new speech
- **WHEN** a session calls `brain_transcript` again with the previous `cursor`
- **THEN** it receives only utterances created or changed since that answer

#### Scenario: No meetings yet
- **WHEN** no meeting node exists
- **THEN** the tool answers with `meeting: null` and no utterances, not an error

#### Scenario: Unknown meeting
- **WHEN** `meetingId` names no node, or a node that is not a meeting
- **THEN** the tool answers with an error naming `meetingId`
