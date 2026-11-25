# Design

## Context

See proposal.md for why. What exists today that shapes the approach:

- **The live brain**: ~1,360 `inbox_item` nodes (mostly Fathom recaps written by the inbox-ingest skill), 72 `work_item`s, and the recorder's `meeting`/`utterance` nodes. "chain of custody", "rest time", "batch size", and "credit(s) multiplier" appear across many inbox items. "CSA" appears only in one utterance, so it can reach a slice only through a correction, which is the intended path.
- **The inbox item template**: inbox items share markdown labels (`**What happened:**`, `**Proposed action:**`), which would otherwise top any frequency count.
- **The recorder** (`add-meeting-recorder`, unmerged) owns the `utterance`/`meeting` contract: `external_id = 'meeting:<uuid>/<segment>'`, text in `content`, a `child_of` edge to the meeting. It also owns `POST /ingest/recorder` in `http-server.ts`, a plain route after the peer and request guards. Meeting titles are generic (`Call · Nov 24 at 2:56 PM`). The recorder re-posts its meeting node with every batch (every ~0.5 s), and `upsertNodes` replaces metadata wholesale (`nodes.ts`, `metadata = excluded.metadata`).
- **No calendar integration** (Caleb, via foreman): neither the recorder nor the server reads a calendar. A Claude session with its own calendar connector supplies the calendar title and attendees after the fact (decision 7). Every context input is therefore optional, and the recorder re-fetches the slice about every 2 minutes so it picks that context up once it lands.
- **WhisperKit**: takes `promptTokens`. The recorder encodes its vocabulary text with the model tokenizer and filters special tokens. Whisper's prompt window is ~224 tokens, and long hint lists make it hallucinate hint words during silence.
- **Write kit**: composite node-plus-edge writes in one transaction already exist (`annotateNode`, `loadGitRepoTree`, the recorder's `writeRecorderBatch`). `upsertNodes` alone is the bulk path for a single-type load.

## Goals / Non-Goals

**Goals:**
- Every term in a slice comes with a reason a person can check ("in 14 nodes", "corrected 2×, heard 'cherubles'").
- A slice is cheap enough to re-fetch every ~2 minutes for the length of a call: at most four small statements plus a pure TS pass over at most 40 nodes, with a target p50 under 50 ms on the live brain (decision 8).
- No model, no credential, no new environment variable, no migration.

**Non-Goals:**
- Swift code. The recorder crew wires the call.
- Word-level confidence, audio clips, a corrections UI, rewriting utterance text.
- Calendar access of any kind in the app. A session supplies the calendar context (decision 7).
- Caching slices on the server. Decision 8 keeps a slice cheap enough that no cache is needed.
- Scheduling the loader. It is run by hand (`pnpm ingest:vocabulary`) and the slice reports `minedAt`.
- Exact Whisper token counting on the server (it would add a BPE tokenizer dependency). `maxChars` is a conservative proxy, and the recorder still truncates by tokens.

## Decisions

### 1. Extractor: one pure function, used by the loader and the slice

`extractTerms(texts) → Map<key, Candidate>` in `packages/core/src/vocabulary.ts`, pure and unit-tested. Steps:

1. **Strip noise**: fenced and inline code, URLs and markdown link targets, emails, UUIDs and hex hashes, tokens mixing letters and digits (`bd-55t`, `30s`, `#123`), transcript timestamps (`[05:09]`), and bold markdown labels ending in a colon (`**What happened:**`).
2. **Split** into clauses at sentence ends, newlines, and `, ; : ( ) " “ ” — – | /`. N-grams never cross a clause.
3. **Tokenize** words as `[A-Za-z][A-Za-z'&.-]*[A-Za-z]|[A-Za-z]`, which keeps `K-L-M`, `MK's`, `C&S`. A trailing possessive `'s` is dropped, except where the possessive is part of the name in uppercase forms like `MK's`.
4. **Classify**:
   - **acronym**: 2-8 characters, at least two uppercase letters, at least half uppercase (`CSA`, `PoD`, `COC`, `K-L-M`), and not in a short stoplist (`OK`, `AM`, `PM`, `FYI`, `TBD`, `EOD`, `ETA`, `ASAP`, `TODO`).
   - **proper**: a capitalized token (`Quillfern`) counted only at mid-clause positions. It is kept when its mid-clause capitalized occurrences are at least 80% of its non-initial occurrences, which drops `Track`/`Email` that are capitalized only because they start a sentence. Runs of 2-3 capitalized tokens, optionally joined by `of`/`&` (`Copper Kettle`, `Inventory Insights`), form one proper phrase when the run does not start the clause, or when each of its words is proper on its own. Days, months, and pronouns are stoplisted.
   - **phrase**: lowercase 2-3 word n-grams that neither start nor end with a stopword and allow only `of`/`and` inside (`chain of custody`, `proof of delivery`, `rest time`). **Cohesion** = phrase frequency ÷ the frequency of its least frequent content word. `rest time` scores high because `rest` rarely appears without it, and `next week` scores low. A phrase is kept at cohesion ≥ 0.3.
5. **Count per candidate**: frequency (all occurrences), the set of source node ids, a per-node-type source count, and the latest `updated_at` of a source node. The display form is the most common surface form. The key is the lowercase form with whitespace collapsed. Simple plurals (`rest times` → `rest time`) fold into the singular key when the singular also occurs.

*Alternatives rejected*: a POS tagger or noun-phrase chunker library (a dependency with opaque behavior, weaker explanations); TF-IDF against a bundled English corpus (a large data file, and it would rank "rest time" low because both words are common English. Common-word phrases are exactly what Whisper mishears).

### 2. Loader thresholds and boilerplate guard

`mineVocabulary(db)` pages canonical nodes (`resolved_nodes`, keyset on id, 1,000 rows a page). It excludes the node types `utterance`, `meeting`, `file`, `directory`, `repo`, `vocabulary_term`, and `transcript_correction`, and folds each page into the running counts. Then it filters:
- source count ≥ 2 for acronyms and proper terms, ≥ 3 for phrases;
- **boilerplate**: for any node type with ≥ 20 nodes, a term found in more than 60% of that type's nodes is dropped (template footers, sign-offs). The first draft said 30%, but on a small corpus that dropped real high-frequency names (Quillfern in more than half of a type's nodes). Template text sits near 100%, and bold markdown labels are already stripped before extraction;
- at most 2,000 terms are kept, by source count, so one huge import cannot bloat the table.

All thresholds are exported constants, tuned against the live brain during the build (task 6), with the values recorded there.

### 3. `vocabulary_term` node contract

- `node_type = 'vocabulary_term'`, `source_system = 'vocabulary'`, `external_id = 'term:<key>'`.
- `title` = display form. `content` = one line: `Mined from 14 nodes (inbox_item 12, work_item 2).` This is searchable, which is useful ("is 'Tidemark' a term?") and short enough to barely affect other searches.
- `metadata`: `{ term, kind: acronym|proper|phrase, frequency, source_count, source_types: { <node_type>: n }, examples: [≤5 node ids], last_seen_at, excluded? }`. `last_seen_at` is the latest source `updated_at` in canonical form.
- No per-term `mined_at`: it would change every run, make every term "updated", and write a revision per term per run. `minedAt` in the slice is the `finished_at` of the latest successful ingest run under source system `vocabulary`.
- **Stale terms**: the loader reads the stored terms once (`external_id`, metadata). A stored term missing from the new mining is re-upserted with `frequency: 0, source_count: 0, examples: []`, keeping `term`, `kind`, `last_seen_at`, and `excluded`.
- **`excluded`**: carried over from the stored row on every upsert. Only a session (`brain_write`) or a person sets it.
- Written with `upsertNodes` in one call (one transaction, chunked internally) under one ingest run (`vocabulary`, actor `ingest-vocabulary`). No edges: term → source edges would be thousands of rows that `examples` already covers for explaining a term.

*Alternative rejected*: `mentions` edges from each term to every source node. That is 10-100× the rows, and it would make `brain_neighbors` on a busy inbox item unreadable.

### 4. Corrections: `transcript_correction` + `corrects` edge, written by a dedicated tool

Contract (`normalizeTranscriptCorrectionMetadata`, enforced in `brain_write` for this node type and in the tool):
- `metadata`: `{ heard, meant, occurred_at }`. `heard`/`meant` are trimmed, 1-100 chars, and must differ case-insensitively. `occurred_at` goes through `normalizeOccurredAt`.
- `brain_correct_transcript { utteranceId, heard, meant }`:
  1. Resolve `utteranceId` through `merged_into` and require `node_type = 'utterance'`, otherwise refuse naming `utteranceId`.
  2. Require the utterance content to contain `heard`, compared case-insensitively with whitespace collapsed, otherwise refuse naming `heard`. This catches a correction pinned to the wrong utterance.
  3. Write in one transaction under the session's agent ingest run, using the same unsafe kit `annotateNode` uses: node `external_id = 'correction:<utterance id>:<heard key>'`, `source_system = 'agent'`, title `heard → meant`, `occurred_at` = the utterance's `occurred_at` (when it was said), plus edge `corrects` correction → utterance.
- Re-correcting the same heard text in the same utterance hits the same external id and updates it, which records a revision.
- A correction written through plain `brain_write` gets the contract checks but no edge check. It can be linked with `brain_link`. The tool is the documented path.

*Alternative rejected*: patching the utterance text. It loses what Whisper actually heard, and the recorder owns that node (a late re-send would overwrite the fix).

### 5. Slice algorithm (`getVocabularySlice(db, input)`)

Input: `{ meetingId?, title?, attendees?: [{ email, name? }], hints?: string[], maxTerms?, maxChars? }`, validated (`meetingId` a UUID, title ≤ 500 chars, ≤ 100 attendees, ≤ 20 hints of ≤ 200 chars, `maxTerms` 1-60 with default 24, `maxChars` 50-1,000 with default 400).

0. **Resolve the meeting** (one statement, only when `meetingId` is given). `meetingId` is normally the recorder's own meeting UUID, the `meeting.id` it posts to `/ingest/recorder`. A meeting's node id is accepted too, so a session can pass what `brain_transcript` returned. The statement finds the canonical `meeting` node with `source_system = 'recorder' AND external_id = 'meeting:<uuid lowercased>'`, or with `id = <uuid>` (folded through `merged_into`), together with its newest `meeting_context` node reached by an `about` edge (decision 7). Effective title = body `title` if given, else the context's `calendar_title`, else the meeting's own title. Effective attendees = body `attendees` if given, else the context's `attendees`. Body fields always win. A meeting not stored yet (the first batch may not have landed at start) is not an error: the slice proceeds with the body fields alone, and `context.meetingFound` says so.
1. **Corrections** (one statement): group canonical `transcript_correction` nodes by lowercase `meant`, with the count, the latest `updated_at`, the most common surface form of `meant`, the distinct `heard` values (used only in the reason), and the ids and titles of meetings reached through `corrects` → utterance → `child_of` → meeting (endpoints folded through `merged_into`). In TS, corrections sort in this order: those from this same meeting (live corrections mid-call), then those whose meeting title or calendar title shares a non-stopword with the effective title, then by count, then by recency.
2. **Context words**: from the effective title (stopwords and date/time tokens such as `Nov`, `24`, `PM`, `Call` dropped), attendee names, email local parts split on `.`/`_`/`-` (generic locals like `info`, `team`, `noreply` dropped), email domain labels (`quillfernmedia.com` → `quillfernmedia`, plus `quillfern` with a trailing `media|group|inc|hq|corp|app|labs|co` removed), and hint words.
3. **Context nodes** (one statement, skipped when there are no context words): the top 40 canonical nodes, minus the excluded node types, by `ts_rank_cd(search, to_tsquery(word1 | word2 | …))`. The words go in as bound parameters, each passed through `plainto_tsquery` and OR-ed together, so nothing is parsed as syntax.
4. **Context terms**: `extractTerms` over those nodes' title and content (no thresholds), keeping only keys present in the stored term table with `source_count > 0` and not excluded. They are ranked by the number of context nodes they appear in, then by global source count.
5. **Global terms**: the top 300 stored terms by `source_count` (not excluded, `source_count > 0`), scored in TS as `source_count × max(0.25, 2^(−age_days / 30))` with age from `last_seen_at`.
6. **Merge**: tiers in order, deduplicated case-insensitively against everything already taken. Terms are appended while `count < maxTerms` and `len(prompt joined by ", ") ≤ maxChars`. A term that would break `maxChars` is skipped, and a shorter later term may still fit. `dropped` counts every candidate not taken.

Each term carries a `reason`: `corrected 2× (heard "cherubles")`, `in 6 of 40 nodes matching this meeting`, or `in 31 nodes, last seen 2026-11-24`.

**Why 24 terms and 400 characters by default**: 400 characters is roughly 100 Whisper tokens, under half the ~224-token window, which leaves the recorder room for its own pinned names and keeps the hint list short enough to limit hallucination during silence. Both are per-request settings, so the recorder's settings file can tune them without a server change. The hard maximums (60 terms, 1,000 characters ≈ 250 tokens) stop a caller from asking for a list long enough to cause hallucination.

### 6. Read contract: `POST /vocabulary/slice` (reported to foreman before the build)

Request (all fields optional):
```json
{
  "meetingId": "5f0c2a9e-7b1d-4c3e-9a8f-2d6b1e4c7a90",
  "title": "Quillfern <> Bramble: roast schedule and chain of custody",
  "attendees": [{ "email": "kd@brambleroasters.com", "name": "KD" }, { "email": "wren@quillfernmedia.com" }],
  "hints": ["espresso credits"],
  "maxTerms": 24,
  "maxChars": 400
}
```
The recorder normally sends only `meetingId` plus its cap settings. `title`/`attendees` are for callers that have them, such as a session previewing a slice. When given, they win over the meeting's context node.

Response `200`:
```json
{
  "prompt": "chain of custody, CSA, rest times, batch size, credits multiplier, Quillfern, …",
  "terms": [
    { "term": "chain of custody", "tier": "correction", "reason": "corrected 1× (heard \"cherubles\")" },
    { "term": "batch size", "tier": "context", "reason": "in 6 of 40 nodes matching this meeting" },
    { "term": "Fernhill", "tier": "global", "reason": "in 212 nodes, last seen 2026-11-24" }
  ],
  "context": {
    "meetingFound": true,
    "title": "Quillfern <> Bramble: roast schedule and chain of custody",
    "titleFrom": "calendar",
    "attendeeCount": 4
  },
  "maxTerms": 24,
  "maxChars": 400,
  "dropped": 37,
  "minedAt": "2026-11-25T18:00:00.000Z"
}
```
`context.titleFrom` is one of `body`, `calendar` (from the `meeting_context` node), `meeting` (the recorder's own title), or `none`. `context.meetingFound` is `false` when `meetingId` was given but no such meeting is stored yet, and `null` when no `meetingId` was given. The context block shows whether the session's calendar match has landed, so a stale context can be spotted.

Errors: `400 { "error": "<field>: <why>" }` (including a `meetingId` that is not a UUID), `405` for a method other than POST, `403` from the request guard, `500` for a database failure. An unknown `meetingId` is *not* an error. Allowed under `BRAIN_READ_ONLY`, and writes nothing. Body capped at 64 KiB.

Recorder guidance (for the recorder crew, documented in the module header):
1. Call at meeting start with `meetingId` and a ~1 s timeout, then about every 2 minutes during the recording. Context or corrections a session writes mid-call show up at the next re-fetch.
2. On any failure, keep the last good prompt, or the static vocabulary list if there is none.
3. Prefix `prompt` with any pinned names from the settings file, then encode it and truncate by tokens.
4. Apply a new prompt from the next chunk on. Never re-transcribe audio that is already final.

Routing follows `/ingest/recorder`: `apps/mcp/src/vocabulary-slice.ts` exports `VOCABULARY_SLICE_PATH` and `answerVocabularySlice(body, { db })`, and `http-server.ts` dispatches to it after `/healthz`. `brain_vocabulary` calls the same `getVocabularySlice`. Validation is core's `resolveVocabularySliceInput` alone (core takes no zod dependency). The tool's zod schema only describes the input for the advertised JSON schema, so the two cannot drift.

*Alternatives rejected*: `GET` with query parameters (attendee arrays are awkward and they would land in logs); an MCP tool only (the recorder would need an MCP session handshake for one read, which the recorder crew already rejected for ingest); the web server (only up under `pnpm dev`).

### 7. Meeting context: a `meeting_context` node a session writes, linked `about` the meeting

A session with a calendar connector (the person's own, never the app's) matches a recording to a calendar event by time and writes:
- **Node**: `node_type = 'meeting_context'`, `source_system = 'agent'`, `external_id = 'meeting-context:<meeting uuid>'` (one per meeting, so re-matching updates it in place and records a revision).
- **Title**: `calendar_title`, or `Context: <meeting title>` when there is none.
- **Content**: optional free text, e.g. the event description. It is searchable but not used by the slice.
- **Metadata** (`normalizeMeetingContextMetadata`, enforced in `brain_write` for this type and in the tool):
  - `calendar_title`: 1-500 chars, optional.
  - `attendees`: optional, ≤ 100 entries of `{ email, name? }`, with email lowercased and loosely checked (`x@y.z`, ≤ 254 chars) and name ≤ 200 chars. Duplicates by email are dropped.
  - `calendar_event_id`: optional opaque string ≤ 500 chars, so a later pass can tell it already matched this event.
  - `occurred_at`: the event start time, optional, normalized through `normalizeOccurredAt`.
  - `speakers`: optional, **reserved for the speaker-names work** (work item `1d319bb3`). It is an object keyed by the recorder's `speaker` label (1-100 chars, the utterance's free-text `speaker`, e.g. `"speaker-2"`), at most 50 entries, each `{ name, email? }` (name 1-200 chars, email lowercased and checked like attendees). It is validated and stored only. Nothing in this change reads it, and the slice ignores it.
  - At least one of `calendar_title`, `attendees`, or `speakers` is required.
- **Edge**: `about` from the context node to the meeting node, source system `agent`.

`brain_set_meeting_context { meetingId, calendarTitle?, attendees?, calendarEventId?, startsAt?, description?, speakers? }` writes the node and the edge in one transaction under the session's agent run.

The tool **merges by field**. A field the call omits keeps its stored value, `null` removes it, and a given value replaces it. `speakers` is replaced as a whole map, not merged per label, so a writer that wants to add one name re-sends the map. This matters because two different sessions write the same node: one matches the calendar, and later the speaker-names work fills `speakers`. Neither may erase the other's fields. The stored row is read under `SELECT … FOR UPDATE` in the same transaction as the upsert, following `patchWorkItem`'s row-lock pattern. `brain_write` stays whole-node replacement, as it is for every type, and the tool description says so. It uses the same unsafe kit as `correctTranscript`, and it refuses a `meetingId` that resolves to no recorder meeting. Here `meetingId` accepts either the recorder's UUID or the meeting's node id, because a session reading `brain_transcript` holds the node id. The slice (decision 5, step 0) reads the newest context node `about` the meeting.

*Alternatives rejected*:
- *Keys on the meeting node* (`calendar_title`, `attendees` in its metadata), which was foreman's first suggestion. The recorder re-posts the meeting every ~0.5 s and `upsertNodes` replaces metadata wholesale, so a session's keys would be erased within a second. Keeping them would need `writeRecorderBatch` (recorder crew, unmerged) to carry them forward. It would also mix two provenances in one row: what the recorder captured and what an agent inferred from a calendar. A separate node keeps the inference attributable and revertible, and needs no change to the recorder.
- *A context node under `source_system = 'recorder'`*: a session would be impersonating the recorder.

### 8. Cost per slice (the recorder re-fetches every ~2 minutes)

One slice runs at most four statements, all indexed:
1. Meeting plus context: one lookup on `(source_system, external_id)`, then one `about` edge probe.
2. Corrections: there are few, a scan of one node type through the metadata GIN index or the type index.
3. Context nodes: one GIN `tsvector` search, `LIMIT 40`, skipped when there are no context words.
4. Terms: the stored terms with `source_count > 0` and not excluded, either `external_id = ANY($contextKeys)` or among the top 300 by source count.

The TS work is extraction over at most 40 nodes' text (content truncated to 8,000 characters each for this pass) plus sorting. The target is p50 < 50 ms and p99 < 200 ms on the live brain, measured in task 6.2 with 100 back-to-back requests. If it misses, the first lever is caching extracted context terms per `(meetingId, effective title, attendees)` for 5 minutes in the server process. It is not built until measured.

## Risks / Trade-offs

- [Generic phrases slip through, such as "next steps"] → the cohesion threshold, the boilerplate guard, and the 2,000-term cap. A session can set `excluded: true`, and thresholds are tuned against the live brain in task 6.
- [Corrections accumulate and crowd out context terms] → this is accepted by the spec ("corrections outrank everything"). Context-matched corrections sort first, so the cap drops unrelated old corrections first. Decay or a per-tier budget is a follow-up if it bites.
- [Mined terms go stale between loader runs] → `minedAt` is visible in every slice. Scheduling is a follow-up.
- [Fathom-derived inbox items quote transcripts, which may contain Fathom's own mishearings] → these are agent-curated summaries. The minimum source count drops one-off mishearings, and `excluded` catches the rest.
- [Term nodes appear in `brain_search` results] → short content, one line. If they turn out noisy, searches can pass `nodeTypes`, or a follow-up can exclude the type by default.
- [The context query on a generic recorder title finds nothing] → date/time words and `Call`/`Solo brainstorm` are dropped, so the slice falls back to corrections plus global terms until a session writes the meeting context. The 2-minute re-fetch picks that up mid-call.
- [The session matches the wrong calendar event] → the slice shows `context.title`/`titleFrom`, so a wrong match is visible. Re-running `brain_set_meeting_context` replaces the context in place, and the harm is limited to one meeting's hint ranking.
- [Several context nodes `about` one meeting, e.g. a `brain_write` with another external id] → the slice reads the newest by `updated_at`. The tool always uses the one external id.
- [The prompt changes mid-call, so Whisper's conditioning shifts between chunks] → the change is small (the same corrections and global tier, plus context terms) and applies only to new chunks.
- [The live check writes to the real brain] → task 6 runs the loader against the live database (about 1,000-2,000 `vocabulary_term` nodes under source system `vocabulary`) and writes the sample call's three corrections. Both are removable by source system and node type. Needs Caleb's OK at proposal review.

## Migration Plan

No schema migration. Deploy = merge, run `pnpm ingest:vocabulary`, then restart the launchd service so `:5320` serves the route and tools. Rollback = revert. Term and correction nodes are ordinary nodes and can be left in place or deleted by source system or node type.

## Open Questions

- Who writes the meeting context, and when: the person asking their session ("that was the Quillfern call"), or a live-mode session that matches the calendar at recording start? This change only provides the tool. The trigger belongs to live breakdown mode.

- Should the loader run on a schedule (launchd, alongside the MCP service) or after each inbox-ingest pass? Deferred until dogfooding shows how stale it gets.
