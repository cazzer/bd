# Spec Delta

## ADDED Requirements

### Requirement: Canvas read tool

The server SHALL expose a read tool, `brain_canvas_read`. It takes an optional `canvasId` or `meetingId` and defaults to the latest recorder meeting's board. It returns a summary the session can reason over:
- the board's id, title, meeting, version and URL
- each keyed item with its current text, which fields the person edited, and its position
- each element the person drew themselves: text, shape label, and what an arrow connects

It SHALL never create a board. An absent board reads as empty, with `exists: false`. It SHALL be available in read-only mode.

#### Scenario: Read returns the person's edit
- **WHEN** the person retyped card `auth-flow` and wrote a free text note, and the session calls `brain_canvas_read`
- **THEN** the answer lists `auth-flow` with the person's text and `text` among its edited fields, and lists the note under the person's elements

#### Scenario: No board yet
- **WHEN** the latest meeting has no board and the session calls `brain_canvas_read`
- **THEN** the answer has `exists: false`, no items, and nothing is written

### Requirement: Canvas apply tool

The server SHALL expose a write tool, `brain_canvas_apply`. It takes an optional `canvasId` or `meetingId` and a batch of ops (`card`, `spec`, `diagram`, `connect`, `remove`) per the live-canvas op contract. It applies them in one transaction attributed to an agent ingest run, and returns each op's outcome plus the board's id, version and URL. It SHALL be refused in read-only mode.

#### Scenario: Session sketches tasks
- **WHEN** a session calls `brain_canvas_apply` with three `card` ops and no board id
- **THEN** the cards are stored on the latest meeting's board under one agent ingest run, and the answer lists three `created` outcomes and the board URL

#### Scenario: Read-only server
- **WHEN** the server runs read-only and a session calls `brain_canvas_apply`
- **THEN** the call is refused and nothing is stored
