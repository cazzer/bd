# Spec Delta

## Purpose

Defines how a live transcript is stored in the brain — one `meeting` node per recording and one `utterance` node per spoken segment — and the loopback endpoint a recorder writes it through, so any reader (an MCP session, the whiteboard) can rely on one contract.

## ADDED Requirements

### Requirement: Meeting node contract

A recording SHALL be stored as one node with `node_type = 'meeting'`, `source_system = 'recorder'`, and `external_id = 'meeting:<uuid>'`, where `<uuid>` is chosen by the recorder when recording starts. Its metadata SHALL carry `occurred_at` (when recording started, canonical form per the event-time contract), `mode` (`call` or `solo`), `status` (`recording` or `ended`), and, once ended, `ended_at` (canonical form). Its title is supplied by the recorder.

#### Scenario: A started call is a recording meeting
- **WHEN** the recorder posts a batch for a new meeting with mode `call` and status `recording`
- **THEN** one `meeting` node exists with that external id, `mode = 'call'`, `status = 'recording'`, `occurred_at` in canonical form, and no `ended_at`

#### Scenario: Stopping ends the meeting
- **WHEN** the recorder posts the same meeting with status `ended` and an `ended_at`
- **THEN** the same node is updated to `status = 'ended'` with `ended_at` in canonical form, and a revision is recorded

### Requirement: Utterance node contract

Each transcribed segment SHALL be one `utterance` node under `source_system = 'recorder'` with `external_id = 'meeting:<uuid>/<segment key>'`; a partial and its final share the key. Content is the text. Metadata carries `speaker` (free text), `stream` (`mic` or `system`), `occurred_at` and `ended_at` (canonical, when the audio was spoken), and `final` (boolean). Each utterance has a `child_of` edge to its meeting under `source_system = 'recorder'`.

#### Scenario: An utterance is a child of its meeting
- **WHEN** a batch carries one utterance for a meeting
- **THEN** an `utterance` node exists with the contract metadata and exactly one `child_of` edge to that meeting's node

#### Scenario: A final replaces its partial in place
- **WHEN** a segment is posted with `final = false` and later posted again under the same segment key with `final = true` and different text
- **THEN** there is still one node for that segment, holding the final text and `final = true`

#### Scenario: A partial never replaces a final
- **WHEN** a segment already stored with `final = true` is posted again with `final = false`
- **THEN** the stored text and `final = true` are kept, and the response counts that utterance as skipped

#### Scenario: Re-sending a batch is a no-op
- **WHEN** an identical batch is posted twice
- **THEN** the second response reports every node unchanged and no revision is recorded

### Requirement: Loopback ingest endpoint

The always-on MCP HTTP server SHALL accept `POST /ingest/recorder` with a JSON body `{ meeting, utterances }`, behind the same loopback and request guard as `/mcp`. A valid batch SHALL be written in one transaction under one ingest run (`source_system = 'recorder'`, actor `recorder`) and answered `200` with counts of nodes created, updated, unchanged, and skipped. The meeting is written with every batch, so a batch is self-contained.

#### Scenario: Valid batch is written
- **WHEN** a local process posts a meeting and three utterances
- **THEN** the response is `200` with `created` counting the new nodes, and all four nodes and three edges are readable

#### Scenario: Invalid batch writes nothing
- **WHEN** a batch contains one utterance whose `occurred_at` carries no zone
- **THEN** the response is `400` naming that utterance and `occurred_at`, and nothing from the batch is stored

#### Scenario: Foreign origin is refused
- **WHEN** a browser page on another origin posts to the endpoint
- **THEN** the response is `403` and nothing is stored

#### Scenario: Read-only server refuses writes
- **WHEN** the server runs with `BRAIN_READ_ONLY` set and a batch is posted
- **THEN** the response is `403` stating the server is read-only, and nothing is stored

#### Scenario: Oversized batch is refused
- **WHEN** a body exceeds 1 MiB or carries more than 500 utterances
- **THEN** the response is `413` or `400` respectively, and nothing is stored

### Requirement: Transcript read

The store SHALL answer, for one meeting (the latest by `occurred_at` when none is named), its utterances in spoken order: either the newest N (default 200, max 500) or only those changed after a cursor from a previous answer. Every answer SHALL carry the meeting and a new cursor.

#### Scenario: Merged-away utterance
- **WHEN** an utterance was merged into another node
- **THEN** the transcript shows the survivor, not the merged-away row

#### Scenario: Tail of the latest meeting
- **WHEN** a reader asks for a transcript with no meeting and no cursor
- **THEN** it receives the latest meeting's newest utterances in spoken order, up to the limit, and a cursor

#### Scenario: Only what moved since the cursor
- **WHEN** a reader passes the cursor from its previous answer after one new final and one partial-turned-final were written
- **THEN** it receives exactly those two utterances, and a new cursor
