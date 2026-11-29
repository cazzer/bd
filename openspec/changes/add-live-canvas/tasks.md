# Tasks

## 1. Store

- [x] 1.1 Migration `0012`: `canvas_scenes` table (drizzle schema + SQL) and the `pg_notify('canvas_scene', …)` trigger (design.md decision 1)
- [x] 1.2 `packages/core/src/canvas/store.ts`: resolve a board (canvasId / meetingId / latest meeting / scratch), create under an advisory lock with the `about` edge, read the scene, and write the scene plus the summary in one transaction, with the summary written only when it changes
- [x] 1.3 Tests: first write creates one canvas (concurrent first writes still give one); a summary change records a revision and a move doesn't; reads never create

## 2. Ops

- [x] 2.1 `canvas/elements.ts`: element factories and fractional indices; `canvas/ops.ts`: the op contract, validation, placement, the ownership rule, and `card`/`spec`/`connect`/`remove` (decisions 2, 3)
- [x] 2.2 `canvas/mermaid.ts`: pele + jsdom shim, serialized, skeleton converter, and the per-element diagram merge (decisions 4, 5)
- [x] 2.3 `canvas/summary.ts`: `summarizeScene` and its markdown form (decision 7)
- [x] 2.4 Tests: cards, spec and diagram created without overlap; a hand edit is kept and outcomes name the field; a person-deleted item stays deleted; person elements are untouched; a dragged frame still updates; `remove` respects edits unless forced; bad mermaid refuses the batch; the summary reads the person's text and arrows

## 3. MCP tools

- [x] 3.1 `apps/mcp/src/tools/canvas.ts`: `brain_canvas_read` (read) and `brain_canvas_apply` (write, agent run), wired into the server instructions and tool lists
- [x] 3.2 Tests: apply then read round trip through the MCP client; read-only refuses apply; tool name lists updated

## 4. Web

- [x] 4.1 `server/canvas-live.ts` (LISTEN client, reconnect) and `routers/canvas.ts` (`canvasOpen`, `canvasEvents`, `canvasSave` with the version merge), started and stopped in `index.ts`
- [x] 4.2 Fonts: `excalidrawAssets` Vite plugin, asset path, pnpm patch for the fallback URL (decision 9)
- [x] 4.3 `CanvasView.tsx` + route `/canvas`: load, live reconcile, debounced save, spec embeddable render/edit, scroll to agent changes
- [x] 4.4 Tests: save merge rule, subscription yields on notify, route parse/format

## 5. Brainstorm mode and verification

- [x] 5.1 `.claude/skills/brainstorm/SKILL.md` and a CLAUDE.md line
- [x] 5.2 Playwright check: ops land live from a separate process; a hand edit survives an agent update; `brain_canvas_read` returns the edit; zero non-loopback requests and zero CSP errors
- [x] 5.3 `pnpm check` green (apart from the known `startup.test.ts` failure)
