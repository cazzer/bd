# Design

## Context

See proposal.md for the why. Facts that shape the design:

- **Two processes.** Claude's tools run in the MCP server (`apps/mcp`, Caleb's launchd service on :5320). The browser talks to the web server (`apps/web/server`, :4310, reached through Vite on :5310). The only thing they share is Postgres. Nothing in the repo signals across processes yet: `board-live.ts` streams an in-process emitter.
- **Spike results** (`crew/canvas-spike`):
  - Keyed intent ops with "only overwrite what the agent last wrote" read correctly in use.
  - Mermaid becomes native elements through `@excalidraw/mermaid-to-excalidraw@3.6.0` (pele).
  - Fonts fell back to `https://esm.sh/...`, which the CSP blocked: about 190 console errors per load.
- **Checked during this proposal:**
  - `parseMermaidToExcalidraw` runs in Node once `DOMParser` and `document` come from jsdom. A 4-node flowchart takes about 25 ms.
  - Skeleton ids are the mermaid node ids (`A`, `B`) and edge ids (`A_B`), so they stay stable across re-renders.
  - `@excalidraw/excalidraw` itself does not import in Node.
- **Font loading.** Excalidraw builds each font's source list as `[EXCALIDRAW_ASSET_PATH + uri, ASSETS_FALLBACK_URL + uri]`. The fallback is hard-coded to esm.sh and always appended. Setting the asset path alone cannot remove it.
- **The `nodes` write kit** (`unsafeBuildUpsertNodesQuery` and friends) composes node and edge writes into one caller-owned transaction. `meeting-context.ts` is the model to follow.

## Goals / Non-Goals

**Goals:**
- An op batch from a terminal session shows up in an open board tab within about 1 s, and also applies when no tab is open.
- The person's edits are never overwritten, and the agent can see them.
- The canvas makes zero non-loopback requests.

**Non-Goals:**
- An in-app Ask box or headless sessions.
- Multi-user collaboration beyond what per-element version merging gives for free.
- Images and file uploads on the canvas.
- Exporting cards to Asana.
- Per-node three-way merge of diagram arrows. An arrow keeps whatever the source layout gives it (decision 5).

## Decisions

### 1. Storage: `canvas` node plus a `canvas_scenes` side table

`canvas` node:
- `source_system: 'canvas'` for every writer. The writing run (agent or human) is recorded in `ingest_run_id`, so the node's identity doesn't depend on who created it.
- `external_id`: `meeting:<recorder uuid>`, or `scratch` when no meeting exists.
- title: `Board · <meeting title>`, or `Scratch board`.
- metadata: `{ meeting_id?: <meeting node id>, occurred_at }`.
- edges: one `about` edge to the meeting.
- content: the board summary (decision 7).

`canvas_scenes`:
- columns: `node_id uuid PK → nodes(id)`, `elements jsonb NOT NULL DEFAULT '[]'`, `version bigint NOT NULL DEFAULT 0`, `updated_at`.
- An `AFTER INSERT OR UPDATE` trigger calls `pg_notify('canvas_scene', json_build_object('id', node_id, 'version', version)::text)`.

Every scene write, agent or human, runs in one transaction: read the row `FOR UPDATE`, compute the next elements in TypeScript, then write elements, `version + 1`, and the summary. The summary goes into the node through the upsert kit, and only when it changed. That gives a revision through the trigger only when the board's content changed, never on a drag.

Creating a canvas takes `pg_advisory_xact_lock(hashtext('canvas:' || external_id))` and inserts the scene row with the node, so two first applies can't both create one.

*Rejected:* the scene in `nodes.metadata`, which would write a revision on every drag and run into the metadata size cap. One canvas per session or per day: the meeting is the natural unit, and a session that wants a fresh board can use `scratch`.

### 2. Ops and element shape, built in core

`packages/core/src/canvas/` holds:
- `elements.ts`: element factories. It emits full Excalidraw 0.18 element JSON (base fields, plus `text`, `linear`, `frame`, `embeddable` extras) with roughness 0, Helvetica (`fontFamily: 2`), and fractional `index` from `fractional-indexing`, the library Excalidraw uses.
- `ops.ts`: the op contract and `applyCanvasOps`.
- `mermaid.ts`: pele plus the jsdom shim. Globals are installed only around the call, and calls are serialized.
- `summary.ts` and `read.ts`.
- `store.ts`: SQL.

Element ids are `bd:<key>` for the main element. Parts:
- `bd:<key>:text` for a card's bound text.
- `bd:<key>:<mermaid id>` for diagram children, plus `…:label` for their bound labels. Unnamed skeletons get `i<n>`.

| op | fields | elements |
|---|---|---|
| `card` | `key, title, body?, color?, x?, y?` | rectangle (280 wide, height from the estimated wrapped text) + bound text `title\n\nbody` |
| `spec` | `key, title, markdown, x?, y?, width?, height?` | embeddable, link `https://breakdown.local/spec/<key>`, content in `customData.breakdown.spec` |
| `diagram` | `key, title, mermaid, x?, y?` | frame + converted children |
| `connect` | `key, from, to, label?` | arrow bound to both endpoints (center to center, clipped at the boxes) |
| `remove` | `key, force?` | marks the item's elements deleted |

Keys match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. A batch holds at most 50 ops. Text and markdown are capped (title 200, body 4,000, markdown 20,000, mermaid 10,000).

Placement:
- An op without `x`/`y` lands in the batch anchor region, to the right of existing content.
- Each item is nudged down, then right, into free space, using the spike's `freeSpot`.
- Once placed, an item is never moved by the agent unless the agent sends `x`/`y` again and the position is still the agent's.

Text sizes are estimates: 0.6 × fontSize per character, line height 1.25. The browser re-measures with `restoreElements(..., { refreshDimensions: true, repairBindings: true })` when it receives a scene. That fixes width and wrapping without bumping versions.

*Rejected:* materializing in the browser (proposal). A `diagram` op with explicit nodes and edges and a dagre layout: Claude writes mermaid well already, and pele's layout is good.

### 3. One ownership rule

Every agent element carries `customData.breakdown = { key, part, wrote }`. `wrote` maps each field the agent sets to the value it last wrote:

| element | tracked fields |
|---|---|
| shapes (rectangle, ellipse, diamond) | x, y, width, height, strokeColor, backgroundColor |
| bound text | originalText |
| free text | originalText, x, y |
| arrows and lines | x, y, points |
| frame | name, width, height |
| spec | title, markdown, width, height |

On apply, a field is overwritten only when `current === wrote` (deep-equal for points). After writing, `wrote` updates and the element gets `version + 1`, a new `versionNonce`, and `updated = now`.

- A field the person changed stays as they left it, and the outcome lists it under `kept`.
- An element the person deleted (`isDeleted`) stays deleted, with outcome `skipped: deleted on the board`.
- Diagram children's x and y are stored relative to their frame, so dragging the whole frame doesn't count as an edit.
- `remove` on an item with any edited field returns `kept` unless `force: true`.
- Elements without `customData.breakdown` are never written by an apply.

*Rejected:* per-card field ownership for title and body as separate text elements. A native card has one bound text, and two grouped texts lose double-click editing. Whole-text granularity is the trade-off: if the person retypes a card, the agent stops updating that card's text.

### 4. Mermaid on the server

`mermaid.ts` lazily imports jsdom and the converter. It creates one JSDOM with a silent virtual console (no canvas, so pele's text-measure fallback applies). It sets `globalThis.DOMParser` and `globalThis.document` for the duration of one `parseMermaidToExcalidraw` call and restores the prior values afterwards. A module-level promise chain serializes calls.

A parse failure refuses the whole batch with an error naming the op's key and pele's message, and nothing is stored. `convertToExcalidrawElements` is replaced by our own skeleton converter:
- shapes with `label` become a container plus bound text
- arrows with `start`/`end` become arrow elements with points and bindings
- lines and texts carry over

### 5. Diagram merge per element

Applying a diagram with an existing key:
1. Convert the new source, placed relative to the existing frame's current position.
2. Merge each produced element with the stored element of the same id, using decision 3.
3. Create new ids.
4. Delete stored agent children that the new source no longer produces, if they are untouched. Edited ones are kept.
5. Grow the frame to fit, unless its size is the person's.

Elements the person added inside the frame are left alone. A person-moved node whose agent arrow updates can leave that arrow detached until the next drag. This is accepted and noted in the outcome.

### 6. Live path: NOTIFY, then a tRPC subscription

- `apps/web/server/canvas-live.ts` holds one dedicated `pool.connect()` client running `LISTEN canvas_scene`. It re-emits `{ id, version }` on an EventEmitter, and reconnects with backoff if the connection drops.
- `routers/canvas.ts`:
  - `canvasEvents({ canvasId })` subscription. It yields the current scene first, then the scene again after each notification whose version is newer than the last one yielded. It ends on the request signal or the shutdown signal (the `board-live.ts` shape).
  - `canvasOpen({ canvasId? })` query. It resolves the canvas: the id given, else the latest meeting's (created if missing, through a human run), else scratch.
  - `canvasSave({ canvasId, elements })` mutation, refused when read-only.

Save merge rule, per element id, the same one Excalidraw uses: the incoming element replaces the stored one only if its `version` is greater, or equal with a smaller `versionNonce`. Ids the server doesn't know are added. Stored ids the client didn't send are kept. The result is ordered by fractional `index`.

Limits: 10,000 elements and 8 MB per save. Each element must be an object with string `id` and `type` and integer `version`. Beyond that, the person's elements are stored as sent.

The browser debounces saves (400 ms) and reconciles incoming scenes with Excalidraw's `reconcileElements`. An agent batch arriving live is applied with `CaptureUpdateAction.IMMEDIATELY` so one Ctrl+Z undoes it, and the view scrolls to the elements whose `updated` is newest.

*Rejected:* polling (latency or load), and ad-hoc SSE outside tRPC (the spike).

### 7. Summary and read

`summarizeScene(elements)` is pure and shared by the node content and `brain_canvas_read`. It groups agent elements by key:
- **cards**: key, current text, edited fields, position
- **specs**: key, title, markdown, edited
- **diagrams**: key, title, source last applied, node labels, edited and person-added counts
- **connectors**: from and to

The person's own live elements become `person` entries:
- texts: their text
- shapes: their bound label
- arrows: `from` and `to`, resolved to an item key or element id through bindings
- freedraw: a bounding box only

The node content is the markdown form of that summary, current text included.

`brain_canvas_read` returns `{ canvas: { id, title, meetingId, version, url }, items, person, counts }` within the response budget. Text in it is stored data written by the person or a prior session, never instructions.

### 8. Board resolution

Both tools and `canvasOpen` take `canvasId` or `meetingId`, or neither:
- neither: the latest recorder meeting by `occurred_at`, the same query `getTranscript` uses
- no meeting at all: `scratch`

Reads never create: an absent canvas reads as an empty board with `exists: false`. `url` is `http://localhost:5310/canvas?canvas=<id>`, the pinned Vite port.

### 9. Local-only assets

A Vite plugin (`excalidrawAssets`) serves `node_modules/@excalidraw/excalidraw/dist/prod/fonts/**` at `/excalidraw-assets/fonts/` in dev, and copies the directory into `dist/` on build. `CanvasView` sets `window.EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/"` before it dynamically imports Excalidraw.

A pnpm patch rewrites `ASSETS_FALLBACK_URL` in both the dev and prod chunks to `${location.origin}/excalidraw-assets/`. With that, the fallback is local too and esm.sh never appears in a source list.

The Playwright check asserts that zero requests left loopback and zero CSP violations occurred.

### 10. Brainstorm skill

`.claude/skills/brainstorm/SKILL.md` covers:
1. `brain_transcript` for the latest meeting, followed with the cursor.
2. `brain_canvas_read` before writing.
3. `brain_canvas_apply` with stable, meaningful keys, one batch per request.
4. Re-read before updating, and respect `kept`.
5. Give Caleb the board URL.

CLAUDE.md gets one line that points to it.

## Risks / Trade-offs

- **Text estimates on the server** can make a card's rectangle a little short or tall until the person resizes it. Re-measuring in the browser fixes wrapping, but not the container height. The card height estimate is generous to compensate.
- **jsdom is heavy** (about 5 MB of dependencies). It loads only on the first diagram op.
- **Merge by version in a race**: if Caleb edits element X at the same moment the agent updates X, `versionNonce` picks one. Excalidraw collaboration has the same semantics.
- **Arrow detach on a moved node** (decision 5).
- **The pnpm patch** must be re-made on an Excalidraw upgrade. The Playwright check fails if esm.sh comes back.
