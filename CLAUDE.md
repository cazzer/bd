# Project Instructions for AI Agents

This file provides instructions and context for AI coding agents working on this project.

## Work Tracking

Work is tracked in breakdown itself, as `work_item` nodes (contract: `packages/core/src/work-items.ts`), through the brain MCP tools. Beads is retired in this repo (2026-11-25): don't run `bd`, and never `bd init`.

- Find work: `brain_ready` (pass `specId` to scope it to one OpenSpec change), or `brain_list` with `nodeTypes: ["work_item"]` and a `project` predicate.
- Create: `brain_write` with `nodeType: "work_item"`, `externalId: "breakdown:<change-name>"` (one item per OpenSpec change or task group), metadata `{status, priority, project, spec_id, assignee}`.
- Order and hierarchy: `brain_link` with `blocks` (source must close before target can be worked) or `child_of` (source is a child of target).
- Change status, priority or assignee with `brain_update_work_item`, never by re-sending the node. Close with a `closed_reason`.
- Don't use TodoWrite, TaskCreate or markdown TODO lists for project work.
- Work items are per machine. Breakdown is developed on more than one laptop, each with its own database and its own feature focus; git and OpenSpec are the only shared surface. An OpenSpec change with no work item in this machine's brain is being driven from another machine: leave it alone unless asked.

## Session Completion

Subordinate to explicit user and orchestrator instructions.

1. **File work items** for anything that needs follow-up.
2. **Run quality gates** if code changed: `pnpm check`.
3. **Update work item status:** close finished work, update in-progress items.
4. **Git:** don't commit or push unless the user asks. At handoff, report `git status` and the commands you'd run.
5. **Hand off:** changes, validation, work item status, and anything blocked.


## Project

**breakdown** — a personal knowledge system ("personal brain") that Claude writes into and queries for progressive context discovery. Background and the decision log: `docs/architecture-handoff.md`.

## Workflow

Specs are driven by **OpenSpec**; work is tracked by **breakdown work items** (see Work Tracking). OpenSpec is deliberately temporary — absorbing it into breakdown is an explicit goal.

- Spec of record: `openspec/changes/<change>/` — proposal, capability specs, design, tasks. Run `openspec list`, `openspec status --change <name>`, `openspec validate <name> --strict`.
- Work of record: `brain_ready` to find available work, `brain_get` for detail, `brain_update_work_item` to claim (`assignee`, `status: in_progress`) and close.
- Work items carry `spec_id: <change-name>` linking them back to the OpenSpec change. A task group in `tasks.md` maps to one work item; the checkbox list inside the group is the detail.
- New feature work starts with `/opsx:propose`, not with code.

## Build & Test

```bash
pnpm install
pnpm db:up        # docker: pgvector/pgvector:pg16 on :5432
pnpm db:migrate
pnpm check        # typecheck + tests
pnpm dev          # db:up + db:migrate, then the web app (API server + Vite client)
```

_Nothing is implemented yet — the first change (`add-knowledge-graph-core`) defines these scripts._

## Architecture Overview

pnpm monorepo, TypeScript, ESM, Node 22.

- `packages/db` — schema (drizzle) and SQL migrations. Postgres 16; the pgvector image is used only to keep embeddings additive later.
- `packages/core` — batch write path, full-text + graph retrieval.
- `apps/mcp` — MCP server: one shared Streamable HTTP server on loopback (`http.ts`, `127.0.0.1:5320/mcp`, a launchd service via `pnpm mcp:service`) that every session binds to, plus the stdio entrypoint (`index.ts`) as fallback. Both go through `bootstrap.ts`, and they differ only in transport.
- `apps/web` — later; React editor writing to the node store.

Data model: typed `nodes` joined by `edges` that carry provenance (source system, ingest run) and a confidence weight, because most edges are agent-asserted. Node title and content are indexed by a generated `tsvector` column. Retrieval is one SQL statement: full-text search picks seeds, a recursive CTE expands a bounded, score-decayed subgraph.

**No model credential, no per-token billing, and reads never depend on a model.** The app holds no API key; the only environment variables it reads are `DATABASE_URL`, `BRAIN_READ_ONLY`, and `WEB_SERVER_PORT`, and adding a credential of any kind is an architecture change, not a feature. The HTTP server's port and bind host are command-line flags (`--port`, `--host`), not environment variables. The host is loopback-only and enforced. Widening it is the cluster/funnel change, which must bring authentication.

Two things are allowed:

1. **Local on-device models with no credential** — speech-to-text, speaker diarization, embeddings later if `bd-55t` wants them. They run on the person's machine at no per-token cost, and nothing in the read path waits on one.
2. **Starting the person's own Claude session** through one explicit agent-runner boundary (their own login, e.g. headless Claude Code), never a credential the app holds. The session's writes still go through the `brain_*` tools, so provenance and history stay intact.

The agent is the loading and linking mechanism, not a runtime dependency: it reads source material, decides what matters and what relates to what, and writes nodes and explicit edges through MCP. The database stores that judgment and serves it deterministically.

Serving a query, and every write the app performs itself, is pure Postgres.

## Conventions & Patterns

- Writes are bulk-first: batched upsert keyed on `(source_system, external_id)`, idempotent across re-ingestion. Never row-at-a-time in an ingest path.
- `content_hash` drives the created/updated/unchanged counts reported back to a writing agent — never diff content in application code.
- A batch write is all-or-nothing. Partial success leaves an agent unable to tell what to retry.
- `node_type` is open text, not an enum — new kinds of node must not require a migration.
- Canonical-row joins go through the `resolved_nodes` view. Retrieval is the one deliberate exception: seed search scans `nodes` directly and folds via `coalesce(merged_into, id)`, because a text match on a merged-away row must return its survivor rather than vanish, and traversal folds edge endpoints the same way. Confined to the retrieval module; documented in its header.
- **Adding a column to `nodes` requires a `CREATE OR REPLACE VIEW resolved_nodes` in the same migration.** Postgres froze the view's `SELECT *` into an explicit column list at creation, so a new column is invisible to every read path until the view is replaced. This will bite when embeddings are revisited (`bd-55t`).
- No SQL passthrough tool is ever exposed to a model. New retrieval needs become real, validated tools.
- Every change to a node's type, title, content, metadata, or merge pointer appends a full-snapshot row to `node_revisions`, written by a trigger on `nodes` — no write path can skip it and none needs to remember it. Revisions are append-only; what changed is computed on read (`getNodeHistory`), never stored.
- `mergeNodes` requires an `IngestRunHandle` and stamps `ingest_run_id` on every row it repoints, so the revision it produces names the run that merged. No write to `nodes` happens outside an ingest run.
- Work items are ordinary nodes of type `work_item` whose metadata obeys the contract in `packages/core/src/work-items.ts` (`status`, `priority`, `assignee`, `closed_at`, `closed_reason`, `spec_id`). The contract is enforced by `normalizeWorkItemMetadata` at every writer (the MCP write tool, `patchWorkItem`, the beads importer), never by the database, so `node_type` stays open text. Change a work item's fields with `patchWorkItem` (row lock, upsert path, revision recorded), not by re-sending the node.
- Dependency edges: `blocks` (source must close before target can be worked) and `child_of` (source is a child of target). A `blocks` edge that would form a cycle is refused by a trigger on `edges`; cycles a merge creates are reported by `getWorkItemReadiness`, which folds edge endpoints through `merged_into` like `lookup.ts` does. `child_of` is the one containment relation along which node settings inherit (beginning with `default_view`): an importer whose source has a hierarchy writes it as `child_of` and nothing else. `child_of` has no acyclicity trigger — a reader that walks it must terminate on a cycle by itself.
- Structured selection goes through `listNodes` (`brain_list`): filters and metadata predicates are validated data compiled to jsonb containment, served by `nodes_metadata_gin_idx`. No predicate language beyond `equals` and `oneOf` on top-level keys; add a predicate kind when a caller needs one, never an expression string.
- Views are ordinary nodes of type `view` whose metadata obeys the contract in `packages/core/src/views.ts`: `renderer` is one of `graph`, `feed`, `code`, `timeline`, and `filter` is the `listNodes` selection minus `limit`/`cursor` (validated by `resolveListNodesOptions` itself, never a second copy). Enforced by `normalizeViewMetadata` at every writer (the MCP write tool), never by the database. A node's default view is a plain `default_view` edge to a view node, asserted through the ordinary edge paths and owned by whoever asserted it, so a re-import of the governed node never erases it; a mis-targeted edge is ignored at resolution, not refused at write. `resolveDefaultViews` answers a batch in one statement: the nearest declaration along `child_of` wins, then the heavier edge, then the lesser view id; endpoints fold through `merged_into`; a `child_of` cycle is terminated by the depth cap (`MAX_RESOLVE_DEPTH`), never by the statement timeout.
- Any node's metadata may carry `occurred_at`, the moment a person would place it at on a timeline, under the contract in `packages/core/src/event-time.ts`: stored only in the `toISOString()` form (`2026-03-04T08:00:00.000Z` — UTC, milliseconds, fixed width, so text order is time order and no reader parses), from a string that carries a zone (`Z` or `±HH:MM`) or is a date alone (UTC midnight), or from a `Date`; `null` or absent deletes the key; anything else is refused naming the item and `occurred_at`. Enforced by `normalizeOccurredAt` at every writer — the MCP write tool on every item before its type's contract, `patchWorkItem`, the web's human writes (`createNote`, `annotateNode`, `updateNodeContent`), and the beads and GitHub loaders (which write their source's creation instant) — never by the database.
- Loaders and their source systems: `pnpm db:seed` writes `docs/` and `openspec/` markdown under `repo`; `pnpm ingest:github` under `github`; `pnpm ingest:beads` under `beads`; `pnpm ingest:repo <path> [--key <k>]` mirrors a git checkout under `git` — one `file` node per loaded tracked file (generated, oversized, binary, and missing files are counted as skipped, not stored), one `directory` node per ancestor on a loaded file's path, and a `repo` root whose external id is `<key>` alone; every entry is `<key>:<path>` (`packages/core/src/git-repo.ts`). `child_of` is the containment relation for file trees exactly as for work items: source is a child of target, exactly one per non-root node, so a walk upward is one indexed probe per level. The markdown seed and the git loader both hold `docs/**/*.md` and `openspec/**/*.md`, under different source systems and node types — intended duplication across systems, the case `brain_merge` exists for, not something a loader dedupes. A file removed from the checkout keeps its `git` node until the stale-node sweep lands (`bd-aow.3`). `pnpm ingest:vocabulary` mines every canonical written node (never `utterance`, `meeting`, code, or its own node types) into `vocabulary_term` nodes under `vocabulary`, external id `term:<key>`; a term no longer found is kept with `source_count: 0`, and `excluded` survives re-mining (`packages/core/src/vocabulary.ts`).
- Brainstorm boards (`add-live-canvas`): a `canvas` node per recorder meeting (source system `canvas`, external id `meeting:<uuid>`, or `scratch`), with its Excalidraw scene in `canvas_scenes`. A trigger there runs `pg_notify('canvas_scene')`, which is how the web server hears writes from the MCP process. The node's content is the board summary, written only when it changes. Agents draw with `brain_canvas_apply` (keyed `card`/`spec`/`diagram`/`connect`/`remove` ops, applied server-side in `packages/core/src/canvas/`) and read with `brain_canvas_read`. A field the person edited is never overwritten (`customData.breakdown.wrote`). How a session runs brainstorm mode: `.claude/skills/brainstorm/SKILL.md`. Excalidraw's fonts are served locally (`vite.config.ts`, plus a pnpm patch on its esm.sh fallback), so a board makes no remote request.
- Transcription vocabulary has two session-written node types. A `transcript_correction` (`heard`, `meant`) has a `corrects` edge to its utterance and never changes the utterance's text. A `meeting_context` (`calendar_title`, `attendees`, reserved `speakers`) has an `about` edge to a recorder meeting. It is its own node because the recorder re-posts the meeting every ~0.5 s and upsert replaces metadata. `brain_set_meeting_context` merges it by field, while `brain_write` replaces it. Both contracts are enforced at every writer, never by the database. The recorder reads `POST /vocabulary/slice` on `:5320`. Its cap (`maxTerms`/`maxChars`) is the guard against overfitting the Whisper prompt.
