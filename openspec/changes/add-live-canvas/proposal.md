# Proposal

## Why

Brainstorm mode: Caleb runs the recorder in solo mode and talks. Then, in his own terminal Claude session, he says "sketch out some tasks for what we just discussed", "draft a spec", or "draw the system block diagram". The session reads `brain_transcript` and draws on a freeform canvas in the breakdown web app. Caleb edits that canvas by hand, and the session can read the board back, including his edits, and keep updating it. A throwaway spike (`crew/canvas-spike`, SPIKE-NOTES.md) showed Excalidraw works for this. Claude-keyed ops landed live, looked clean at roughness 0, and survived hand edits. It also left four open problems: fonts loaded from esm.sh, which breaks the loopback-only rule; the board was a JSON file outside the store; updates went over ad-hoc HTTP/SSE; and diagrams could only be replaced whole.

## What Changes

- **Canvas node + scene table**: a `canvas` node per recorder meeting (source system `canvas`, external id `meeting:<uuid>`, an `about` edge to the meeting), plus one standalone `scratch` canvas for when no meeting exists. The Excalidraw scene lives in a new side table, `canvas_scenes` (`node_id`, `elements jsonb`, `version`). The node's `content` is a markdown summary of the board (cards, specs, diagrams, the person's text). That makes boards searchable through `brain_search`, and their history shows up in `node_revisions` through the existing trigger whenever the summary changes. Dragging a box doesn't write a revision.
- **Server-side ops**: a pure core function, `applyCanvasOps(elements, ops)`, turns keyed intent ops into Excalidraw element JSON. It runs inside one transaction that reads the scene `FOR UPDATE`. The ops:
  - `card` (native rectangle with bound text, for tickets)
  - `spec` (an embeddable rendering markdown)
  - `diagram` (mermaid, converted by `@excalidraw/mermaid-to-excalidraw`'s pele path with a jsdom shim; elements get stable ids derived from mermaid node ids)
  - `connect` (an arrow between two keyed items)
  - `remove`
  Calling an op again with the same key updates that item. No Excalidraw runtime runs on the server. Core builds element JSON directly, and the browser normalizes it with `restoreElements` (text re-measured, bindings repaired).
- **One ownership rule, every element**: each agent-written element records `customData.breakdown.wrote`, the field values the agent last wrote. An apply overwrites a field only while its current value still equals `wrote`. A field the person changed is theirs from then on. Elements the person deleted stay deleted. `remove` won't delete an item the person edited unless `force` is set. Elements the person drew themselves are never written. Diagram children compare position relative to their frame, so dragging a whole diagram still lets agent updates land.
- **MCP tools**: `brain_canvas_read` returns a summary Claude can reason over: keyed items with their current text, which fields the person edited, the person's own text, shapes and arrows (with what they connect), and the board URL. `brain_canvas_apply` validates and applies a batch of ops and reports a per-op outcome (`created`, `updated`, `unchanged`, `kept` with the fields kept, `removed`, `skipped`). Both resolve the board from `canvasId`, from `meetingId`, or by default from the latest recorder meeting, the same default `brain_transcript` uses.
- **Live updates through the store**: the MCP server and the web server are separate processes, so the change signal is Postgres. A trigger on `canvas_scenes` calls `pg_notify`. The web server holds one `LISTEN` connection and feeds a tRPC subscription (`canvasEvents`, the `board-live.ts` pattern). The browser reconciles with Excalidraw's `reconcileElements`. Hand edits go back through a `canvasSave` mutation, which merges per element by `version`/`versionNonce`, the same rule Excalidraw uses.
- **Fonts bundled locally**: Excalidraw's fonts are served by the app itself, `EXCALIDRAW_ASSET_PATH` points at them, and a pnpm patch replaces the hard-coded esm.sh fallback, so the canvas never fetches from a remote host.
- **Web view**: `/canvas` opens the latest meeting's board, and `/canvas?canvas=<id>` opens a specific one. It is a full-bleed, dark Excalidraw at roughness 0, lazy-loaded so other views don't pay for it.
- **Brainstorm skill**: `.claude/skills/brainstorm/SKILL.md`, plus a CLAUDE.md line. It tells a session how to run brainstorm mode: read the transcript, read the board, apply ops, then re-read before updating.

Rejected alternatives:
- *Materialize ops in the browser* (the spike): ops would queue until a tab opened, a read could return stale state, two tabs could apply the same op twice, and the merge logic couldn't be unit-tested in node. Server-side apply is deterministic and works with no tab open. Mermaid was the only part that needed a DOM, and pele plus jsdom covers it.
- *Run Excalidraw itself on the server*: its bundle doesn't import in Node (JSON import attributes, CSS, window).
- *Scene in node content or metadata*: every drag would write a full-snapshot revision.
- *Poll the database from the web server*: LISTEN/NOTIFY is already in Postgres and costs one connection.
- *A custom `diagram` op with server-side layout*: Claude already writes mermaid fluently, and pele's layout is good.
- *Embeddable ticket cards* (the spike's default): they need click-to-activate, show an external-link icon, and are invisible to Excalidraw search. Native rectangles edit with a double-click.
- *An in-app Ask box or a headless session*: out of scope. Caleb's own terminal session does the thinking.

## Capabilities

### New Capabilities
- `live-canvas`: the canvas node and scene contract, the ops and the ownership rule, the board summary, live delivery and hand-edit saves, the local-only asset rule, and the `/canvas` view.

### Modified Capabilities
- `brain-mcp`: adds the `brain_canvas_read` and `brain_canvas_apply` tools.

## Impact

- Migration `0006`: the `canvas_scenes` table and its notify trigger. `nodes` is untouched, so `resolved_nodes` needs no replacement.
- New dependencies:
  - core: `@excalidraw/mermaid-to-excalidraw`, `jsdom`, `fractional-indexing`
  - web: `@excalidraw/excalidraw`
  - a pnpm patch on `@excalidraw/excalidraw` for the font fallback
- New code: `packages/core/src/canvas/*`, `apps/mcp/src/tools/canvas.ts`, `apps/web/server/canvas-live.ts`, `apps/web/server/routers/canvas.ts`, and `apps/web/src/components/CanvasView.tsx`.
- Architecture rule holds: no model, no credential, no new environment variable. Applying an op is a pure function plus Postgres.
- Caleb's running MCP service on :5320 picks up the new tools only after he restarts it.
