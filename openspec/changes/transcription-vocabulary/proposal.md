# Proposal

## Why

The live recorder (crew/breakdown-recorder, `add-meeting-recorder`) transcribes with Whisper large-v3-turbo conditioned on a fixed vocabulary list. On the first real call, domain words slipped: "cherubles" for *chain of custody*, "C&S partners" for *CSA*, "rust times" for *rest times*. The brain already holds the right words, in the inbox items, work items, docs, and PRs Claude has written. A longer static list is not the fix: Whisper's prompt is capped at ~224 tokens, and a long hint list makes it hallucinate hint words during silence. What's needed is a short list chosen per meeting, built from the brain's own text and from the person's corrections. It has to be deterministic, with no model call.

## What Changes

- **Term mining** (`packages/core/src/vocabulary.ts`): a deterministic extractor pulls candidate terms out of written node text. Candidates are acronyms (`CSA`, `PoD`), proper nouns and capitalized phrases (`Quillfern`, `Copper Kettle`), and multi-word lowercase terms (`chain of custody`, `rest time`, `batch size`, `credits multiplier`). Each term gets a frequency, a source count (distinct nodes), a cohesion score, and example node ids, so every term can be explained. A new loader, `pnpm ingest:vocabulary`, writes the mined set as `vocabulary_term` nodes under source system `vocabulary`: bulk upsert, one ingest run, idempotent. Transcripts (`utterance`), code (`file`/`directory`/`repo`), and template boilerplate are excluded from mining, so mishearings and markdown labels never become vocabulary.
- **Corrections as nodes**: a `transcript_correction` node records heard → meant (`cherubles` → `chain of custody`) and has a `corrects` edge to the utterance it fixes. A new MCP tool, `brain_correct_transcript`, writes one, and refuses a `heard` text that the utterance does not contain. `brain_write` enforces the same metadata contract for this node type.
- **Meeting context, written by a session**: no calendar integration in the app or the recorder. A Claude session that has its own calendar connector matches the recording to a calendar event and writes a `meeting_context` node (`calendar_title`, `attendees: [{ email, name? }]`) with an `about` edge to the recorder's meeting, through a new tool `brain_set_meeting_context` or `brain_write`. This context is a separate node, not keys on the meeting itself, because the recorder re-sends the meeting with every batch and the re-send would erase them.
- **Per-meeting slice** (`getVocabularySlice`): given a recorder meeting id (its context node supplies title and attendees), or an explicit title, attendees, and optional hint text, returns a small ranked term list in three tiers. Corrections come first, then terms found in the nodes that match the meeting's context, then globally frequent recent terms. The list is cut at `maxTerms` and `maxChars`, which are request settings with server defaults and hard maximums. The cap is the guard against overfitting. A misheard form is never put in the prompt.
- **Read contract for the recorder**: `POST /vocabulary/slice` on the always-on MCP HTTP server (`127.0.0.1:5320`), behind the same loopback and request guard as `/ingest/recorder`, and also allowed in read-only mode. A matching MCP read tool, `brain_vocabulary`, lets a session preview the slice. The request/response shape is in design.md decision 6 and goes to foreman before the build.
- **Curation without a UI**: a `vocabulary_term` whose metadata says `excluded: true` (set by a session through `brain_write`) is never sliced, and re-mining keeps that flag.

Rejected alternatives, named:
- *An LLM picks the terms*: violates the architecture rule (no model credential, reads never depend on a model).
- *Mine on every slice request*: rescans all text at every meeting start, which grows with the store. Only the context tier (a few dozen nodes) is mined on read.
- *Postgres `ts_stat` over the existing `tsvector`*: it stems and lowercases, so `CSA`, `Quillfern`, and `chain of custody` are lost.
- *Mining transcripts too*: that reinforces Whisper's own mistakes ("cherubles" would become vocabulary).
- *A longer static list in the recorder's settings*: hits the prompt cap and causes hallucination in silence, which is the problem this change exists to avoid.
- *Calendar keys on the meeting node itself*: the recorder re-posts the meeting every 0.5 s and upsert replaces metadata, so the keys would vanish. Keeping them would need the recorder's batch writer to carry them forward, a change in another crew's code. It would also blur provenance: the calendar match is the agent's judgment, not the recorder's capture.
- *Calendar integration in the recorder or the server*: Caleb ruled it out for now.
- *Rewriting the utterance text when a correction is made*: the raw transcript stays what Whisper heard, and the correction lies over it as evidence. Corrected transcript reads are a follow-up.

## Capabilities

### New Capabilities
- `transcription-vocabulary`: term mining from written content, the `vocabulary_term`, `transcript_correction`, and `meeting_context` node contracts, the per-meeting slice and its cap, and the loopback slice endpoint the recorder calls.

### Modified Capabilities
- `brain-mcp`: adds the `brain_correct_transcript` and `brain_set_meeting_context` write tools and the `brain_vocabulary` read tool, and applies the correction and meeting-context contracts in `brain_write`.

## Impact

- New code: `packages/core/src/vocabulary.ts` (extractor, contracts, loader, slice), `packages/core/src/ingest-vocabulary.ts` (script), `apps/mcp/src/vocabulary-slice.ts` (HTTP route), new tools in `apps/mcp/src/tools/`. A root script `ingest:vocabulary`.
- No migration: `vocabulary_term`, `transcript_correction`, and `meeting_context` are new open-text `node_type` values, and `corrects` is a new edge type (`about` already exists).
- The recorder re-fetches the slice about every 2 minutes, so a slice must stay cheap: four small statements and a pure pass over at most 40 nodes, measured in the live check.
- Depends on the recorder's `utterance`/`meeting` node contract by node type and metadata only, with no import from its unmerged code. When both branches land, `http-server.ts` gains two routes side by side, a trivial merge.
- Architecture rule: no model, no credential, no new environment variable. Serving a slice is Postgres plus a pure TS function.
- Swift side (out of scope, the recorder crew wires it): call the endpoint with its meeting id at start and about every 2 minutes, and feed `prompt` into WhisperKit's `promptTokens`.
- Freshness: mined terms are as fresh as the last `pnpm ingest:vocabulary` run, and the slice reports `minedAt`. Scheduling the loader is a follow-up.
