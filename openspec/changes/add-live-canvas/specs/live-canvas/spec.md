# Spec Delta

## ADDED Requirements

### Requirement: Canvas node and scene

The store SHALL hold each board as a node of type `canvas` with source system `canvas` and external id `meeting:<recorder meeting uuid>`, or `scratch` when no meeting exists. The node SHALL have an `about` edge to its meeting. Its Excalidraw scene SHALL live in a `canvas_scenes` row keyed by the node id, holding the elements and a version that increases on every scene write. The node's content SHALL be a markdown summary of the board's current content, written only when it changes, so revisions record content changes and never a move alone. Creating a meeting's canvas SHALL be serialized so concurrent first writes produce one canvas.

#### Scenario: First apply for a meeting creates its board
- **WHEN** a session applies ops with no canvas id while the latest recorder meeting has no canvas
- **THEN** one `canvas` node with an `about` edge to that meeting and one scene row exist, and the response names the canvas id and its URL

#### Scenario: Dragging a card writes no revision
- **WHEN** the person moves a card and the scene is saved
- **THEN** the scene version increases and the canvas node's revision count does not

#### Scenario: Editing a card's text writes a revision
- **WHEN** the person retypes a card's text and the scene is saved
- **THEN** the canvas node's content contains the new text and a revision is recorded

### Requirement: Keyed canvas ops

The server SHALL apply a batch of intent ops to a board in one transaction:
- `card`: native rectangle with bound text
- `spec`: embeddable markdown card
- `diagram`: mermaid source converted to native elements inside a named frame
- `connect`: arrow bound between two keyed items
- `remove`

Each op SHALL name a key. An op whose key already exists updates that item. Ops SHALL be validated before anything is stored. An invalid op, or a mermaid source that does not parse, SHALL refuse the whole batch naming the op's key. Items placed without coordinates SHALL be placed where they overlap no live element.

#### Scenario: Cards, a spec and a diagram land
- **WHEN** a batch holds three `card` ops, one `spec` op and one `diagram` op with a flowchart of four nodes
- **THEN** the scene holds three rectangles with bound text, one embeddable, and one frame containing the four node shapes and their arrows, and none of them overlaps an element that was already on the board

#### Scenario: Bad mermaid refuses the batch
- **WHEN** a batch's `diagram` op holds source that does not parse
- **THEN** the call is refused naming that op's key, and the scene version is unchanged

### Requirement: Agent writes never overwrite the person

Every element an op writes SHALL record the field values it wrote. A later op SHALL overwrite a field only while that field still holds the value the agent last wrote. Elements the person deleted SHALL stay deleted. Elements without an agent key SHALL never be written by an op. `remove` SHALL leave an item the person edited in place unless forced. Each op's outcome SHALL report `created`, `updated`, `unchanged`, `kept` (naming the fields kept), `removed`, or `skipped` with a reason.

#### Scenario: Hand edit survives an agent update
- **WHEN** the person retypes card `auth-flow`'s text and moves card `rate-limit`, and the session re-applies both cards with changed text
- **THEN** `auth-flow` keeps the person's text with outcome `kept` naming the text, and `rate-limit` stays where the person put it and shows the agent's new text

#### Scenario: Dragging a whole diagram still lets updates land
- **WHEN** the person drags diagram `system`'s frame, and the session re-applies `system` with one extra node
- **THEN** the new node appears inside the moved frame, positioned relative to it

#### Scenario: Person's drawings are untouched
- **WHEN** the person drew a freehand line and a text note, and the session applies any batch
- **THEN** both elements are unchanged

### Requirement: Live board

The web app SHALL show a board at `/canvas` (latest meeting's board) and `/canvas?canvas=<id>`, as a full-bleed Excalidraw editor. Scene changes written by any process SHALL reach an open board through a tRPC subscription fed by a Postgres notification, and the person's edits SHALL be saved back and merged per element by version. A batch applied while a board is open SHALL appear without a reload.

#### Scenario: Ops land live
- **WHEN** a board is open and a session applies a batch from another process
- **THEN** the new elements appear in the open board within 2 seconds, without a reload

#### Scenario: Hand edit saved and merged
- **WHEN** the person edits a card in the browser
- **THEN** the stored scene holds the edited element, and an agent write that touched other elements in the meantime is kept

### Requirement: Canvas makes no remote requests

The canvas SHALL load every asset (fonts included) from the app's own origin. Opening and using a board SHALL cause no request to a non-loopback host and no Content-Security-Policy violation.

#### Scenario: Fonts served locally
- **WHEN** the board is opened in a browser and text in each Excalidraw font family is shown
- **THEN** every font request goes to the app's origin and none to `esm.sh` or any other remote host
