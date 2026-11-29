# breakdown

A personal knowledge system — a "personal brain" that Claude can write into and query for progressive context discovery.

Content is stored as typed **nodes** joined by **edges** that carry provenance and a confidence weight. Retrieval combines two modes in a single Postgres query: full-text search picks the entry points, graph traversal supplies the surrounding context.

There are no embeddings and no model calls in the read path. An agent on a model subscription is the *loading* mechanism — it reads source material, decides what matters, and writes nodes and explicit edges through MCP tools. Serving a query afterwards is pure Postgres, needing no credential beyond a connection string.

## Status

Schema, write path, retrieval, and the MCP server are implemented and seeded with the repo's own docs (see Quickstart below). Dogfooding the MCP tools from a live session is next.

- Background and decisions: [`docs/architecture-handoff.md`](docs/architecture-handoff.md)
- Current change: [`openspec/changes/add-knowledge-graph-core/`](openspec/changes/add-knowledge-graph-core/)
- Work queue: `bd ready`

## Stack

Postgres 16 (plain Docker container, not the Supabase CLI stack) · TypeScript, Node 22, ESM · pnpm monorepo · Model Context Protocol server · React editor, later.

```
packages/db     schema + migrations
packages/core   batch writes, full-text + graph retrieval
apps/mcp        MCP server (shared HTTP, loopback by default, + stdio)
apps/web        later
```

## Quickstart

Requires Docker, Node ≥22.23.1, and pnpm (`packageManager` in `package.json` pins the exact version — `corepack enable` will pick it up).

### 1. Install and start Postgres

```bash
pnpm install
pnpm db:up        # starts pgvector/pgvector:pg16 on localhost:5442, waits for healthy
pnpm db:migrate   # applies schema migrations
```

`pnpm db:up`/`db:migrate` read `DATABASE_URL` from `.env` (copy `.env.example` if `.env` doesn't exist yet — the default already matches `docker-compose.yml`).

### 2. Seed the brain with this repo's own docs

```bash
pnpm db:seed
```

`db:seed` loads every `*.md` file under `docs/` and `openspec/` as a node, and derives edges from real structure: a markdown link between two ingested files becomes a `links-to` edge (weight 0.9), and OpenSpec's own directory convention — a change's `proposal.md`/`design.md`/`tasks.md`/`README.md` are the same change, and each capability's `specs/*/spec.md` belongs to that change's proposal, design, and tasks — becomes `part-of-change` edges (0.6); two files sharing a plain directory with no stronger signal get a `sibling` edge (0.3). It's idempotent — re-running it reports the same nodes as `unchanged` and creates no duplicate rows. Real output from this repo:

```
[seed] found 9 markdown file(s) under docs/, openspec/
[seed] nodes: 9 created, 0 updated, 0 unchanged
[seed] edges: 16 created, 0 updated (0 markdown link target(s) found, 0 resolved to an in-corpus node)
[seed]   by type: part-of-change=15, sibling=1
[seed] ingest run 93caa584-dcc2-439c-8577-4ca6c8f5fd4d (source_system=repo) closed: 9 nodes, 16 edges attributed
[seed] store totals: 9 nodes, 16 edges
[seed]   node types: openspec-spec=3, doc=2, openspec-design=1, openspec-proposal=1, openspec-readme=1, openspec-tasks=1
[seed]   edge types: part-of-change=15, sibling=1
```

Running it again reports `nodes: 0 created, 0 updated, 9 unchanged` and the same store totals (9 nodes, 16 edges) — edges have no `unchanged` state in the write path (an existing node/edge with no change still reports `updated`), but no row count grows.

### 3. Run the shared MCP server and point clients at it

One long-running server on this machine serves every agent session, from any folder or herdr workspace, at `http://127.0.0.1:5320/mcp`. It listens on loopback unless told otherwise (see [Reaching Breakdown over the tailnet](#reaching-breakdown-over-the-tailnet)). Each client gets its own MCP session, so writes are still attributed to the client that made them.

Install it as a login service (macOS LaunchAgent: starts at login, restarted on any exit, retried every 10s until Postgres is up):

```bash
pnpm mcp:service install [--port 5320]   # also: status, restart, uninstall
curl -s http://127.0.0.1:5320/healthz     # 200 {"ready":true,...} or 503 naming the failure
```

- **Logs:** `~/Library/Logs/breakdown/brain.err.log`.
- **Running code:** the service runs whatever is checked out in the repo it was installed from, so run `pnpm mcp:service restart` after pulling. `status` reports the running process, its node and entrypoint, and whether it's behind `HEAD`.
- **Other platforms:** off macOS, run `pnpm mcp:serve --port <n>` under any supervisor. The server reads no macOS-specific path, and the port and host are command-line flags, not environment variables.

Then register it once per client, at user scope so every session sees it:

```bash
claude mcp add -s user --transport http brain http://127.0.0.1:5320/mcp
codex mcp add brain --url http://127.0.0.1:5320/mcp
```

Sessions that were already running need one reconnect (`/mcp`, or `claude --resume <id>`). After that, a server restart costs a client at most one transparent re-initialize. If a client doesn't re-initialize, run `/mcp` to reconnect.

**Stdio fallback.** For a client that can only launch a local process (the Claude desktop app's `claude_desktop_config.json`), or when the service is down, run the stdio entrypoint with absolute paths. GUI apps don't inherit the login shell's `PATH`, so the bare `pnpm`/`node` won't be found:

```json
{
  "mcpServers": {
    "brain": {
      "command": "/absolute/path/to/node",
      "args": ["--import", "/path/to/bd/apps/mcp/node_modules/tsx/dist/loader.mjs", "/path/to/bd/apps/mcp/src/index.ts"]
    }
  }
}
```

Use `command -v node` for the first path. Stdio output carries only JSON-RPC, so never wrap it in plain `pnpm run`: its `> pkg@version` preamble breaks the connection.

Either way, the server needs only `DATABASE_URL`, read from this repo's `.env`, and startup fails fast with an actionable message if the database is unreachable. Set `BRAIN_READ_ONLY=1` to disable `brain_write`/`brain_link`/`brain_merge`.

**Rollback.** Run `pnpm mcp:service uninstall`, then `claude mcp remove -s user brain` and re-add the stdio form: `claude mcp add -s user brain -- pnpm --silent --dir /path/to/bd --filter @breakdown/mcp run start`.

### 4. First query

Ask Claude something the seeded docs actually answer — e.g. "search the brain for why there are no embeddings." Claude calls `brain_search`; real output from this repo, trimmed for length:

```jsonc
{
  "mode": "exact",
  "seedCount": 4,
  "nodeCount": 9,
  "truncated": false,
  "nodes": [
    {
      "nodeType": "openspec-design",
      "externalId": "openspec/changes/add-knowledge-graph-core/design.md",
      "title": "add-knowledge-graph-core: Design",
      "score": 2,
      "isSeed": true,
      "snippet": "### No [[embeddings]]; full-text search plus explicit edges\n\nRetrieval seeds come from Postgres full..."
    },
    {
      "nodeType": "doc",
      "externalId": "docs/architecture-handoff.md",
      "title": "Personal Brain — Architecture Handoff",
      "score": 1.6,
      "isSeed": true,
      "snippet": "No [[embeddings]]. No model calls in the read path... no re-[[embedding]] when models change."
    },
    { "nodeType": "openspec-proposal", "externalId": "openspec/changes/add-knowledge-graph-core/proposal.md", "score": 0.8, "isSeed": true },
    { "nodeType": "openspec-spec", "externalId": "openspec/changes/add-knowledge-graph-core/specs/brain-mcp/spec.md", "score": 0.72, "isSeed": false, "edgePath": ["part-of-change"] }
    // ... 5 more nodes reached by traversal (README, the other two capability specs,
    // tasks.md, and docs/retrieval-query-design.md via the sibling edge), 16 edges total
  ]
}
```

The top two hits are exact full-text matches on `design.md` and `architecture-handoff.md` (both discuss "no embeddings" directly); everything else was reached by following `part-of-change`/`sibling` edges outward — no vector search involved.

## Reaching Breakdown over the tailnet

Both servers bind `127.0.0.1` by default and nothing changes for local sessions: a loopback request with a loopback `Host` needs no token. Exposing either one to other machines takes two flags and one token per client.

**Flags.** `--host <addr>` picks the bind address and `--allow-host <name>` (repeatable) names each hostname remote clients will use; both are flags under any supervisor, never environment variables.

```bash
pnpm mcp:serve --host 0.0.0.0 --allow-host breakdown.tail1234.ts.net
pnpm --filter @breakdown/web dev:server --host 0.0.0.0 --allow-host breakdown.tail1234.ts.net
```

A request whose `Host` is neither loopback nor allowed is refused with 403, token or not. An allowed name is accepted at the server's own port or with no port (a fronting proxy such as `tailscale serve` on 443), and a browser write must come from one of those same origins, so a page on another port of the host can't write. Bound off loopback with no `--allow-host`, the server starts but warns that every remote request will get 403.

Give Breakdown a dedicated hostname: browsers send a host's cookies to every port on it, so any other app served under the same name would receive Breakdown's token cookie. Never point a forwarder that adds no forwarding header at either server's loopback port: L4 forwarders (socat, `ssh -R`) and nginx's default `proxy_pass` (which rewrites Host and sends no `X-Forwarded-For`) make remote requests look local and bypass tokens entirely.

**Tokens.** Every request from off loopback needs a client token, on every path including `/healthz`, or gets 401. So does a loopback request whose `X-Forwarded-For`, `X-Real-IP`, or `Forwarded` header names a remote address: a proxy acting for someone else isn't the local machine. Mint one per client on the host, choosing its scope:

```bash
pnpm -s client-token create phone --scope human     # prints bdt_… once on stdout; only its hash is stored
pnpm -s client-token create worker-1 --scope agent
pnpm -s client-token list                           # client, scope, bound session, created, last used, live/revoked; never the token
pnpm -s client-token revoke phone
```

The scope is required. `human` is for a person's devices (phone, laptop): it works on the web API and MCP. `agent` is for workers and the driver: it works on MCP, and on the web API it reaches only what `bin/inbox`, `bin/inbox-watch`, and `bin/review-request` call — filing an inbox request (`inboxRequest`), completing one a person accepted (`inboxComplete`), listing the inbox (`inbox`), and listing beads projects (`beadsProjects`), plus uploading and removing review media under `/review-uploads/`. Every other procedure, and reading the review images (`/review-images/`), answer an `agent` token with 403, so an agent can't approve its own inbox request, decide a review, or edit the graph from the web API. Each tRPC procedure declares the scopes it accepts. A tokenless loopback request counts as `human`. The third scope, `hangar`, belongs to the hangar service alone and reaches only its endpoints under `/hangar/v1/` (see [Hangar](#hangar)). The fourth, `relay`, belongs to the laptop relay alone and reaches only `/relay/v1/` (see [Laptop relay](#laptop-relay)).

The inbox scripts send `$BREAKDOWN_TOKEN` as `Authorization: Bearer` when it is set, so a worker on another tailnet machine runs them with `BREAKDOWN_API=https://<host> BREAKDOWN_TOKEN=bdt_… bin/inbox request …`; `BREAKDOWN_UI` is the board the link `bin/inbox request` prints opens (default `http://localhost:5310`). `bin/inbox`, `bin/inbox-watch`, and `bin/review-request` resolve the three the same way: an empty value is unset, a trailing slash is dropped, and a URL that is not http(s) is refused. The variables belong to the scripts; the server reads none of them.

`-s` keeps pnpm's `> pkg@version` banner off stdout, so `TOKEN=$(pnpm -s client-token create phone --scope human)` captures the token alone. The token is shown once and can't be recovered; lose it and revoke and re-create. Tokens can only be managed here: no MCP tool and no web API procedure creates, lists, or revokes one. A revoked token is refused on its next request, with no cache to wait out. `last_used_at` is updated at most once a minute per client, and still is when the server runs with `BRAIN_READ_ONLY=1`.

**MCP clients** send the token as a static header:

```bash
claude mcp add -s user --transport http brain http://breakdown.tail1234.ts.net:5320/mcp \
  --header "Authorization: Bearer bdt_…"
```

Without the header, a 401 may send Claude Code into OAuth discovery, which this server doesn't offer; check the header first when a remote client reports an auth flow. Writes from a token are attributed to its client and the MCP client's own name, e.g. `worker-1 via claude-code 2.1.0`.

**Browsers** connect once. A board opened from the tailnet with no cookie shows a connect screen; paste the client's token, and the server answers with an HttpOnly, SameSite=Strict cookie that carries every later request, images included. The token never goes in a URL (a query-string token is ignored), and revoking it ends the cookie too. Web writes from that browser are attributed to the client, e.g. `phone`. Only a `human` token can connect a browser. Remote browsers get the board from the web server itself once it serves the built client. Don't expose the Vite dev server with `--host`: its proxy passes the phone's address in `X-Forwarded-For`, so reads still need a token, but writes come from Vite's port, which isn't the API's origin, and are refused.

Host-side firewall and tailnet ACLs live in skyos (`sky-brx`), not here.

## Deploying as two containers

On a shared host (the SkyOS Jetson), Breakdown runs as two single-container apps configured by env, with data in named volumes:

- **`breakdown-db`**: the stock `pgvector/pgvector:pg16` image, with the Postgres settings below.
- **`breakdown`**: this repo's image (`Dockerfile`). Its entrypoint, `bin/container-launch.mjs`, runs migrations (retrying while the database starts: up to 30 attempts 2 s apart, each killed after 15 s), then the web server (serving the built client) and the MCP HTTP server as two children. If either one exits, the container exits non-zero so its supervisor restarts it.

The SkyOS app definitions live in skyos (`sky-brx.2`). `docker-compose.app.yml` runs the same two containers locally with the same env, caps, and volumes, under its own compose project (`breakdown`), so the dev database (`docker-compose.yml`, project `bd`) is never touched:

```bash
export BREAKDOWN_DB_PASSWORD=$(openssl rand -hex 24)   # keep it: it is fixed when the volume is first initialized
export BREAKDOWN_WEB_PORT=14310 BREAKDOWN_MCP_PORT=15320
docker compose -f docker-compose.app.yml up -d --build --wait
docker compose -f docker-compose.app.yml exec -T breakdown node dist/token.mjs create phone --scope human
```

Always name the file with `-f docker-compose.app.yml`. A bare `docker compose` in this directory is the dev database.

On a development machine the default ports are already taken: 4310 by `pnpm dev`'s API server and 5320 by the launchd MCP service. The two `BREAKDOWN_*_PORT` variables move both what the servers listen on and what compose publishes, which must be the same number (see [Environment](#environment)). On the Jetson the defaults are fine.

**Run it on a bridge network with its ports published**, as `docker-compose.app.yml` does, never with host networking (`network_mode: host`). Inside the container the servers bind `0.0.0.0`, which on a bridge means only the container's own interfaces. Under host networking it means every interface on the host, and every process on the host becomes a loopback peer, which admission trusts without a token. The launcher logs a warning at start when the bind is a wildcard and the container has any non-loopback interface other than `eth<n>` (a bridge network gives a container only those). That is a heuristic, and it warns without refusing.

The compose file also runs `breakdown` with a read-only root filesystem (a `tmpfs` at `/tmp`; only the media volume is writable), every capability dropped, `no-new-privileges`, an init as PID 1, and a 15 s stop grace period, past the launcher's own 10 s deadline for its children. Mirror these in the SkyOS app definition where it allows.

### Caps

| App | memory (`mem_limit` = `memswap_limit`) | cpus | Inside |
| --- | --- | --- | --- |
| `breakdown-db` | 384m | 1.0 | Postgres with the settings below; `shm_size: 128m` |
| `breakdown` | 512m | 1.5 | V8 heap caps set by the launcher: web 160 MB, MCP 128 MB, migrate 96 MB (runs and exits before the servers start) |
| **total** | **896m** | | under 1 GB |

The heap caps bound the V8 heap only. Buffers and code space sit outside them, which is why they stay well under half the container's cap. Swap equals the memory limit, so a container at its cap is OOM-killed and restarted rather than paged.

`breakdown-db` runs with:

```
-c shared_buffers=96MB -c effective_cache_size=192MB -c work_mem=4MB
-c maintenance_work_mem=32MB -c max_connections=30 -c wal_buffers=4MB
```

`shared_buffers` is a quarter of the cap, and `effective_cache_size` tells the planner to expect half. The live pools (web 10 + MCP 10, plus a one-connection token CLI) stay under `max_connections`.

**Measured** by `pnpm smoke:app` on an Apple-silicon Mac (Docker Desktop, cgroup v2 `memory.peak`), after 51 `brain_map` calls and 100 tRPC reads against an empty store: `breakdown` peaked at 108.4 MiB of 512 MiB (21%) and `breakdown-db` at 87.9 MiB of 384 MiB (23%), with no OOM kills or restarts. This is a Mac measurement on an empty store. The Jetson figures come from `sky-brx`.

### Environment

The launcher reads these on the `breakdown` container and turns them into the servers' flags. The servers themselves still read only `DATABASE_URL`, `BRAIN_READ_ONLY`, and `WEB_SERVER_PORT`. An unset or empty variable takes its default.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | required | `postgres://breakdown:<password>@breakdown-db:5432/breakdown` |
| `BREAKDOWN_HOST` | `0.0.0.0` | bind address for both servers |
| `BREAKDOWN_WEB_PORT` | `4310` | web server port |
| `BREAKDOWN_MCP_PORT` | `5320` | MCP server port (`/mcp`, `/healthz`) |
| `BREAKDOWN_ALLOW_HOSTS` | empty | comma-separated hostnames remote clients use; each becomes `--allow-host` on both servers |
| `BREAKDOWN_MEDIA_DIR` | `/data/media` | review media directory, one volume |
| `BRAIN_READ_ONLY` | unset | `1` refuses every write, as on the host |

`docker-compose.app.yml` also reads these on the machine running compose:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BREAKDOWN_DB_PASSWORD` | required | the database password. Use hex (`openssl rand -hex 24`): it goes into `DATABASE_URL` unescaped. Postgres applies it only when the data volume is first initialized, so changing it later means changing it inside the database too. |
| `BREAKDOWN_PGDATA` | `breakdown-pgdata` | named volume or host path for Postgres data |
| `BREAKDOWN_MEDIA` | `breakdown-media` | named volume or host path mounted at `/data/media` |
| `BREAKDOWN_PUBLISH_ADDR` | `127.0.0.1` | host address both ports are published on |

**Publish each port at the number it listens on.** Admission accepts an allowed name only at the server's own listen port (or bare, behind a proxy that sends no port), so a port published as `8080:4310` makes every remote request a 403. To move a port, set `BREAKDOWN_WEB_PORT` or `BREAKDOWN_MCP_PORT`. Compose publishes the same number on both sides.

**Keep loopback in `BREAKDOWN_HOST`.** The image's healthcheck probes `http://127.0.0.1:<port>/healthz` inside the container, which admission trusts without a token. A bind that excludes loopback (a single tailnet address, say) leaves the container permanently unhealthy. The default `0.0.0.0` includes it.

A bind-mounted `BREAKDOWN_MEDIA` must be readable (and, for new reviews, writable) by uid 1000, the image's `node` user.

### Tokens in the container

The image carries the same token CLI, run with `exec` so it uses the container's `DATABASE_URL`:

```bash
docker compose -f docker-compose.app.yml exec -T breakdown node dist/token.mjs create phone --scope human
docker compose -f docker-compose.app.yml exec -T breakdown node dist/token.mjs create worker-1 --scope agent
docker compose -f docker-compose.app.yml exec -T breakdown node dist/token.mjs list
docker compose -f docker-compose.app.yml exec -T breakdown node dist/token.mjs revoke phone
```

`-T` keeps a TTY from adding a carriage return, so `TOKEN=$(…)` captures `bdt_…` alone. Requests from the host to the published ports are off loopback as far as the container is concerned, so they need a token too.

### Media

A `review-request` run with `BREAKDOWN_API` pointing here uploads its media into this volume. Reviews filed before that existed, from the host's review directory, need seeding once:

```bash
docker cp ~/.local/share/breakdown/reviews/. "$(docker compose -f docker-compose.app.yml ps -q breakdown)":/data/media/
```

The reverse doesn't hold: a review filed against a remote host stores its media there, so a board on the Mac can't show it.

### Building for the Jetson

The image builds for linux/arm64 and linux/amd64 from one Dockerfile. A multi-platform build needs a `docker-container` builder:

```bash
docker buildx create --name breakdown-multi --driver docker-container
docker buildx build --builder breakdown-multi --platform linux/arm64,linux/amd64 -t <registry>/breakdown:<tag> --push .
```

### Smoke test

`pnpm smoke:app` (not part of `pnpm check`; it needs Docker) builds the image and starts the stack as project `breakdown-smoke` with a random password and ports 14310/15320. It mints a `human` and an `agent` token in the container and checks, from the host: `/healthz` on both servers is 401 with `WWW-Authenticate: Bearer` without a token, the human and agent tokens each get 200 on the web (`/healthz` admits any scope), and the agent token gets 200 on MCP. It also checks that the board's HTML and hashed assets are public, that the HTML is sent with `X-Frame-Options: DENY` and a `Content-Security-Policy` with `frame-ancestors 'none'` and no inline script (and has none), a tRPC read without a token is 401, and an MCP session initializes, calls `brain_map`, and closes. After some load it inspects both containers (memory limit set, swap equal to it, cpus set, not OOM-killed, never restarted, peak under the cap, total under 1 GB), checks that `breakdown` runs hardened (read-only root it cannot write, all capabilities dropped, `no-new-privileges`, init), and prints the limits-and-peaks table. It always removes its project and volumes at the end, on Ctrl-C or SIGTERM too (exiting 130 or 143). `--keep` leaves them up. It refuses to run against the projects `bd` and `breakdown`.

## Board and roadmap

Register a beads checkout once with `pnpm ingest:beads <path> --project <key>`, or without database access through the `brain_register_project` MCP tool (or the `registerBeadsProject` tRPC mutation), which writes only the registration and on a Breakdown without `bd` leaves the loading to the laptop relay (`docs/relay.md`); from then the server watches it and both views stay current as `bd` changes it. With `pnpm dev` running, `http://localhost:5310/board` shows its work items as columns crossed with epic lanes, and `http://localhost:5310/roadmap` shows its plan over time. Every view shares one header: the project switcher (one project at a time or "All projects"), nav links to Graph, Board, Roadmap, Inbox and Search, a Views menu of the saved feeds, code views, timelines and boards, search, the hangar and relay status, and the review control, which counts pending reviews and the inbox items that need you and opens the review queue with a "Go to inbox" link. The chosen project lives in the address and every header link carries it, so moving from the board to the graph and on to the roadmap keeps it; the board, roadmap and search are filtered by it, and the other views say they are not. The open item lives in the address too (`/roadmap?project=<key>&item=<bead-id>`), so a reload or a shared link shows the same thing.

Plan with milestones, which are ordinary beads of type `milestone` with a due date, and put epics under them:

```bash
bd create "Beta launch" -t milestone --due 2026-12-15
bd create "Billing" -t epic --parent <milestone-id>    # a new epic under it
bd update <epic-id> --parent <milestone-id>             # or move an existing one
bd update <epic-id> --due 2026-12-01                    # an epic's own target (else its milestone's)
```

The roadmap lists each project's milestones by due date, each above its epics, then the epics with no milestone, on one week-scaled timeline with a line at today. An epic's bar runs from when it or its first item was claimed to when it closed (or to today), a dashed span runs on to its target, and an open epic or milestone past its target is marked overdue (the span turns red). Projects and milestones fold, and the fold is remembered in that browser. Progress rolls up from items: an epic counts every item under it, nested epics' too, a milestone counts every item under it through an epic or directly, and the share is closed ÷ (all − deferred), with in-progress and deferred counts shown beside it. A row opens the same drawer as a board card. On the board, a lane names its epic's milestone, and milestones are never cards.

## Inbox

A review queue for everything that needs a decision: email, Asana, Slack, Notion, Google Docs comments, GitHub reviews, Fathom action items, drafts from live Claude sessions, and the board's open reviews from every registered project. Open `http://localhost:5310/inbox` (with `pnpm dev` running). Keys: `j`/`k` move, `a` accept (the recommended option on a card), `c` message, `d` dismiss, `o` open session; `Ctrl/⌘+Enter` accepts and `+Shift` requests changes.

- **Needs me** lists pending inbox items and open board reviews together, by priority then age. A review counts as P1, since an agent is waiting on it. The chips above the list filter by source (`?source=review`, `?source=gmail`, …). A review decided here is written and notified exactly as from the board's drawer.
- **Cards.** An inbox item can carry the same decision card a review does (`question`, `options`, `recommend`, `on_accept`), shown and decided the same way. Accepting names the option, and the executor acts on it.
- **Undigested.** An item whose agent didn't declare reading its `url` (`metadata.read`, or `inbox request --read 'full|<url>'`) is held in the Undigested tab, out of Needs me. The next ingest pass reads it and releases it. You can also release it by hand or dismiss it.

Items are `inbox_item` nodes (`packages/core/src/inbox.ts`). The app makes no model call. Claude sessions fill and work the queue:

| What | How |
|---|---|
| Fill it from your connectors | `/inbox-ingest` in a Claude session in this repo (rules: `local/needs-me.yaml`, copied from `config/needs-me.example.yaml`) |
| Carry out accepted items | `/inbox-execute` |
| Queue a draft from any session | `inbox request --key session:<slug> --title ... --url <u> --read 'full|<u>' < body.md` (decision is prompted back into that herdr pane) |
| Close an item after acting | `inbox done <id> "<what you did>"` |
| Go deep on one item | **Talk it through ↗** (`o`): a new tab in herdr's `inbox` workspace with Claude primed on the item. It sends its draft back here with `inbox request`, and your Accept is prompted back into that tab. `pnpm dev` has to run inside herdr (or herdr's default socket must exist). |
| Make Accept act on its own | `inbox-watch` in a spare terminal: runs `claude -p` with `inbox-execute` (accepted) or the revise step (changes) for items no session owns |

Headless, e.g. from launchd/cron: `claude -p --mcp-config .mcp.json "/inbox-ingest"`. Put the CLIs on `PATH` once: `ln -sf "$PWD/bin/inbox" "$PWD/bin/inbox-watch" ~/.local/bin/`.

## Transcription vocabulary

The live recorder asks the brain for a short list of words to put in Whisper's prompt, so domain words ("chain of custody", "CSA", "rest time") are spelled right. The list is chosen per meeting and capped, because a long hint list makes Whisper hallucinate hint words during silence. No model is involved anywhere.

| What | How |
|---|---|
| Mine terms from written content | `pnpm ingest:vocabulary`: acronyms, proper nouns, and multi-word phrases from every written node (not transcripts or code), written as `vocabulary_term` nodes under `vocabulary`. Re-run after big ingests. The slice reports when it last ran (`minedAt`). |
| Fix a misheard word | Tell your Claude session ("cherubles was chain of custody"). It calls `brain_correct_transcript` on the utterance. Corrections always come first in the list. |
| Attach the calendar event | A session with a calendar connector calls `brain_set_meeting_context` (title, attendees, optional speaker names). The recorder never reads a calendar. |
| Keep a term out | Set `excluded: true` on its `vocabulary_term` node through `brain_write`. Re-mining keeps the flag. |
| Preview a meeting's list | `brain_vocabulary` with the meeting id, or a title |

The recorder calls `POST http://127.0.0.1:5320/vocabulary/slice` with `{ "meetingId": "<its meeting uuid>" }` at meeting start and about every 2 minutes. The response is `{ prompt, terms: [{ term, tier, reason }], context, maxTerms, maxChars, dropped, minedAt }`. Tiers come in this order: corrections, then terms found in nodes matching the meeting's title and attendees, then the most-used recent terms. `maxTerms` (default 24, max 60) and `maxChars` (default 400, max 1,000) are request settings. The contract is in `apps/mcp/src/vocabulary-slice.ts` and `openspec/changes/transcription-vocabulary/design.md`.

## Visual reviews

An agent asks a person to accept screenshots with one command, run from a registered checkout or any git worktree of one:

```bash
review-request <item-id> --summary 'what to look at' shot-1.png shot-2.png [--board-url http://localhost:5310]
```

It files (or refreshes) a `review` child bead of the item, copies the images under `~/.local/share/breakdown/reviews/<project>/<bead-id>/`, opens the board's drawer for it in a new Chrome tab unless a breakdown tab is already open (then the review appears in that tab's review queue instead), and shows a herdr notification either way. It needs `pnpm dev` running here (it reads registered projects from the API server) and the checkout registered with `pnpm ingest:beads <path> --project <key>`. Put it on `PATH` once, from this repo:

```bash
ln -sf "$PWD/bin/review-request" ~/.local/bin/review-request
```

To file against another Breakdown (the Jetson over the tailnet), set the same variables as `bin/inbox`: `BREAKDOWN_API` (the web server, e.g. `http://skyos-jetson.tailfa708d.ts.net:4310`), `BREAKDOWN_TOKEN` (an `agent` or `human` token, sent as `Authorization: Bearer`), and `BREAKDOWN_UI` (the board URL the link and Chrome tab use; `--board-url` still wins). With `BREAKDOWN_API` set, images, videos, and posters are uploaded to that server (`PUT /review-uploads/...`) instead of copied here, all of them before any bead is written; a failed upload files nothing. Re-running `review-request` for a review, in either form, removes that review's earlier uploads from the server.

For a decision rather than a look (an architecture choice, a risky operational step, a pick between layouts), file a decision card instead: `review-request <item-id> <card.md>`. The card is one markdown file whose YAML frontmatter holds a `question`, `options` (each with a `label`, `what`, and `risk`), the `recommend`ed option, `on_accept` steps, and `attachments` (images, optionally a `before`/`after` pair; `mermaid` diagrams; `diff`s), and whose body is the evidence in markdown (tables, `diff` and `mermaid` fences), at most 300 words outside its fenced blocks: evidence for the decision, not a build log. The board shows the question and the recommendation first, with the evidence one expand away; Accept takes the recommended option and "Choose X" another, and the decision written back names it (`Accepted: B — <message>`). Examples and the full contract: [`fixtures/review-cards/`](fixtures/review-cards/README.md). A `--summary` over 280 characters is still filed, with a warning pointing to the card form.

One card is one decision. Several decisions about one item are several cards in one call, `review-request <item-id> city.md budget.md logos.md` (up to six). Each card becomes its own review under the item, with its own Accept and its own prompt back to the requesting pane. Every card is validated, and every image copied, before anything is filed, and one notification and one board link cover the call. A review is found again by its card's key: the frontmatter `key`, else the filename stem (`budget.md` → `budget`). Re-running one card replaces only that review, so keep a card's filename, or set `key`, across revisions. A review filed before keys existed (and every `--summary` review) has none: a single card or the image form still reuses it, and a multi-card call leaves it alone and says so. A card review's title is its question. In the inbox's Needs me, reviews under the same item show together, grouped like inbox items about the same work item, and with them. Never render text, tables, or code to an image: put them in the card.

A card can carry video too: `{ kind: video, path: reel.mp4, poster: reel.jpg, caption: "Cut 1", option: A }`, where `path` and the optional `poster` image are relative to the card, as images are. Videos are mp4 or webm, at most 200 MB each (a `.mov` is refused with the `ffmpeg -i reel.mov -c copy reel.mp4` remux that fixes it); encode with `-movflags +faststart` so playback starts before the whole file loads. `option` names the card option the video is the cut of: the board shows every option's cut side by side in option order, the recommended one marked, so "which cut" is one card with one video per option. Each plays as a muted vertical reel with a Loop toggle and an Enlarge button, and while the review is open a "Note 0:07" button beside it adds its time (`B 0:07 ` for option B's cut) on a new line of the changes-requested message.

## Hangar

Hangar (`cazzer/hangar`) runs remote Claude sessions on a machine that only connects out and is often offline. Breakdown is its control plane: a session is requested here, queues until hangar polls for it, and is tracked here as it runs. Breakdown never connects to hangar. The HTTP contract between them is [`docs/hangar-api.md`](docs/hangar-api.md).

**Mint the hangar's token** on the Breakdown host and give it to the hangar service:

```bash
pnpm -s client-token create hangar-desktop --scope hangar   # the client name is the hangar's identity
pnpm -s client-token revoke hangar-desktop                  # stops it at once
```

**What the service does** with it, over the web server's `/hangar/v1/` API: it checks in every 30 seconds (version and capacity), claims the oldest queued session of a flavor it can run by long-poll, reports each session `running`, then `stopped` or `failed`, with its container, host, and disk path, requeues one it can't start with a reason, and lists what it holds to reconcile after a restart. It must reach Breakdown off loopback (the tailnet hostname, or a proxy that sets `X-Forwarded-For`): a loopback request is the local person and its token is never read, so every hangar endpoint refuses it.

**Session tokens.** Each claim returns a new `agent` token bound to that session, once. Hangar hands it to the worker it starts, and it dies when the session stops, fails, or is requeued. With it, the worker:

- uses MCP with `Authorization: Bearer <session token>`; its writes are attributed to `session-<id> via <client>`;
- files and completes inbox requests: `BREAKDOWN_API=https://<host> BREAKDOWN_TOKEN=<session token> bin/inbox request …`. The item is bound to the session, so the person's decision goes to the worker as a message, read with `GET /hangar/v1/messages`, instead of into a herdr pane.

**Asking for a session and watching it.** An agent queues one with the MCP tool `brain_hangar_request` (repo, work item, flavor `headless`, `display-godot`, or `display-browser`), which answers hangar's status, and reads with `brain_hangar_status` and `brain_hangar_sessions`; none of the three claims, changes a session, or returns a token. The board's header shows a chip, "hangar online", "hangar offline since 09:00", or "hangar never checked in", followed by the open counts when there are any ("· 1 queued, 1 running", shown on phones too), with the hangar's version and every count in its tooltip. It is hidden while no hangar has ever checked in and nothing is queued. Hangar counts as offline once its last check-in is older than three intervals (90 seconds). The tooltip also shows the free slots and blocked flavors from hangar's latest capacity and when it was reported, and a queued session says why it waits — in `brain_hangar_sessions` (`waiting`) and on its row in the board drawer, which links each ended session still holding a full disk to its work item, or offers Accept and Table right there when there is no board to link to.

**Releasing sessions.** Hangar keeps an ended session's disk and stopped container until a person decides what became of it: the session's outcome, `accepted` (the work is done or kept) or `tabled` (set aside). Only a person sets it, on a `stopped` or `failed` session — in the board's item drawer, whose "Hangar sessions" section lists the item's sessions with their state, failure reason, and outcome and offers Accept and Table on an ended one (Table asks first), or by accepting an inbox item an agent filed with `brain_hangar_outcome_request`. An agent can only ask; hangar never sets it. Either outcome releases the session: at its next check-in hangar removes the container, deletes the disk, and acknowledges by clearing `container` and `disk_path`. From then the session reads **released** (the drawer says so; until then it says "disk held"), and its outcome can no longer change. Before that the person can change it. The contract is [`docs/hangar-api.md`](docs/hangar-api.md#releasing-sessions).

**End-to-end check.** `pnpm hangar:e2e --web http://127.0.0.1:<port> --mcp http://127.0.0.1:<port>/mcp` drives the whole loop against running servers with a throwaway hangar token: check-in, a request over MCP claimed by long-poll, a session-token write over MCP, an inbox request and decision delivered as a message, and the token dying with the session. It refuses to start while real requests are queued, since it would claim one. It is not part of `pnpm check`.
`DATABASE_URL=<throwaway> pnpm hangar:release-e2e` checks releasing with a fake hangar: it starts its own web and MCP servers on a throwaway database (it refuses the database named in `.env`), then a person tables one session and hangar acks it to released, an agent's outcome request is accepted from the inbox, and a failure's reason reaches the board. Create, migrate, and drop the database around it. It is not part of `pnpm check` either.

**Tests and a live hangar.** `pnpm check` queues hangar sessions of its own in the database it runs against. They are requested far in the future (2999) so an oldest-first claim reaches them last, its check-ins are named `test-…` and deleted afterwards, and its own claims take only its fixtures. A real hangar polling that database with nothing else queued would still claim a fixture. Stop the hangar service, or point it at another Breakdown, before running `pnpm check` against a shared database.

## Laptop relay

A Breakdown without `bd`, `herdr`, or the beads checkouts (the Jetson) still takes review decisions, sends replies to agents' herdr panes, and keeps the beads board live. It queues that work as relay actions, and a relay on the Mac, which has all three, claims each one, runs it, and reports it. The relay also watches the Mac's beads checkouts and pushes each change, so open boards move as they do locally. On a Breakdown that has `bd` and `herdr`, nothing is queued and the relay isn't needed. The HTTP contract and the operations guide are [`docs/relay.md`](docs/relay.md).

**Set it up.** Mint the token on the Breakdown host, put it in a file only you can read on the Mac, and install the LaunchAgent from this checkout:

```bash
pnpm -s client-token create relay-laptop --scope relay      # on the Breakdown host; prints bdt_… once
# on the Mac, into ~/.config/breakdown/relay-token, mode 0600
pnpm relay:service install --url https://<breakdown-host> --name relay-laptop
pnpm relay:service status                                    # loaded?, its bd and herdr, last check-in
pnpm relay:service uninstall
```

The relay refuses a token file that is a symlink, not yours, or readable by group or others. launchd's PATH lacks Homebrew and `~/.local/bin`, so install writes the directories of `bd` and `herdr`, as they resolve in your shell, into the plist; run it again after moving either. Logs are `~/Library/Logs/breakdown/relay.{out,err}.log` and never carry the token or a person's message.

**On the board.** A decision waiting for the relay shows as pending on its card until it is done or failed, with the failure's message. The relay pill next to hangar's reads "relay online", "relay offline since …", or "relay never checked in", and shows whenever the server lacks `bd` or `herdr` or actions are queued. While the Mac sleeps, decisions wait, and the relay runs them oldest first when it wakes. A `relay` token reaches only `/relay/v1/` and `/healthz`.

**End-to-end check.** `pnpm relay:e2e` runs the loop on this Mac, in queue mode and then direct mode, with a scratch beads checkout and a stub `herdr`. It refuses to start while any relay action is queued. It is not part of `pnpm check`.

## Working on it

Specs live in OpenSpec, work lives in beads.

```bash
openspec list                      # active changes
openspec show add-knowledge-graph-core
bd ready                           # what can be worked on now
bd show bd-vt2                     # the core epic
```
