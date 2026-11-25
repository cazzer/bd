# Spec Delta

## Purpose

Gives a live transcriber a short, meeting-specific list of the words this person actually uses. The list is mined deterministically from the brain's written content and the person's corrections, and capped so the hint list never grows long enough to cause hallucinations.

## ADDED Requirements

### Requirement: Terms are mined deterministically from written content

The system SHALL mine candidate terms from the title and content of canonical nodes with no model call. A candidate is an acronym, a proper noun or capitalized phrase, or a multi-word lowercase term. Mining the same content twice SHALL produce the same terms with the same counts.

#### Scenario: Domain phrases are mined
- **WHEN** several inbox items mention "chain of custody", "rest time", and "batch size", and work items mention "Quillfern" and "CSA"
- **THEN** the mined set contains those terms, each with its frequency, the count of distinct nodes it appears in, and example node ids

#### Scenario: Sentence-initial words are not proper nouns
- **WHEN** "Track" appears capitalized only at the start of sentences and lowercase elsewhere
- **THEN** "Track" is not mined as a proper noun

### Requirement: Mining excludes speech, code, and noise

Transcribed speech (`utterance`), meeting nodes, code (`file`, `directory`, `repo`), corrections, and mined terms SHALL NOT be mined. URLs, email addresses, identifiers, numbers, and markdown labels SHALL be stripped before extraction.

#### Scenario: Transcripts never become vocabulary
- **WHEN** only `utterance` nodes contain the word "cherubles"
- **THEN** "cherubles" is not a mined term

#### Scenario: Identifiers and links are ignored
- **WHEN** content contains `bd-55t`, a URL, and an email address
- **THEN** none of them, or any part of them, is a mined term

### Requirement: Mined terms need breadth and must not be boilerplate

A term SHALL be kept only if it appears in at least the minimum number of distinct source nodes. A term that appears in a large share of one node type's nodes SHALL be dropped as template boilerplate.

#### Scenario: One-off words are dropped
- **WHEN** a capitalized word appears in only one node
- **THEN** it is not a mined term

#### Scenario: Template labels are dropped
- **WHEN** most inbox items contain the labels "What happened" and "Proposed action"
- **THEN** neither label is a mined term

### Requirement: Mined terms are stored as nodes by an idempotent loader

A loader SHALL write the mined set as `vocabulary_term` nodes under source system `vocabulary`, keyed on the term's normalized form, in one ingest run and one bulk upsert. Metadata SHALL carry the display form, kind (`acronym`, `proper`, `phrase`), frequency, source count, source node types, example node ids, and when a source last changed. Re-running on unchanged content SHALL report every term unchanged.

#### Scenario: First load
- **WHEN** the loader runs over a store with written content
- **THEN** one `vocabulary_term` node exists per mined term, all written by one ingest run under source system `vocabulary`

#### Scenario: Re-run is a no-op
- **WHEN** the loader runs again with no content changed
- **THEN** it reports every term unchanged and records no revision

### Requirement: Stale and excluded terms are kept but never sliced

A stored term that is no longer mined SHALL be kept with a source count of zero. A term's `excluded` flag, set by a person or session, SHALL survive re-mining. Neither kind of term SHALL be returned by a slice, except as the `meant` of a correction.

#### Scenario: A term disappears from the content
- **WHEN** the only nodes that mentioned a term no longer do, and the loader runs
- **THEN** the term node remains with a source count of zero and is not returned by a slice

#### Scenario: Exclusion survives re-mining
- **WHEN** a session sets `excluded: true` on a term and the loader runs again
- **THEN** the term node still carries `excluded: true` and is not returned by a slice

### Requirement: Corrections record what was heard and what was meant

A correction SHALL be a `transcript_correction` node whose metadata carries `heard`, `meant` (each 1-100 characters after trimming, different from each other), and `occurred_at`. It SHALL have one `corrects` edge to its utterance. A correction SHALL NOT change the utterance's stored text. Correcting the same heard text in the same utterance again SHALL update the one correction.

#### Scenario: Correcting a misheard phrase
- **WHEN** a session corrects "cherubles" to "chain of custody" on an utterance whose text contains "cherubles"
- **THEN** a `transcript_correction` node exists with `heard = 'cherubles'`, `meant = 'chain of custody'`, and a `corrects` edge to that utterance, and the utterance text is unchanged

#### Scenario: Correcting the same mistake again
- **WHEN** the same heard text in the same utterance is corrected again with a different meant
- **THEN** there is still one correction for that utterance and heard text, holding the new meant, and a revision is recorded

### Requirement: A correction must match its utterance

Writing a correction SHALL be refused when the target is not an utterance, and when the utterance's text does not contain `heard` (compared case-insensitively). Nothing SHALL be stored on refusal.

#### Scenario: Heard text not in the utterance
- **WHEN** a session corrects "cherubles" on an utterance whose text does not contain it
- **THEN** the write is refused naming `heard`, and nothing is stored

#### Scenario: Target is not an utterance
- **WHEN** a session corrects a node of type `inbox_item`
- **THEN** the write is refused naming the utterance id, and nothing is stored

### Requirement: Meeting context is a session-written node about the meeting

A meeting's calendar context SHALL be a `meeting_context` node, one per meeting, whose metadata carries an optional `calendar_title` (1-500 characters) and optional `attendees` (up to 100 entries of `{ email, name? }`), at least one of them present. It SHALL have an `about` edge to the recorder's meeting node. The meeting node itself SHALL NOT be changed, and nothing in the app SHALL read a calendar.

#### Scenario: Session records the calendar match
- **WHEN** a session sets the context of a meeting to calendar title "Quillfern <> Bramble: roast schedule and chain of custody" with three attendees
- **THEN** one `meeting_context` node holds that title and those attendees, linked `about` the meeting, and the meeting node is unchanged

#### Scenario: Re-matching replaces the context
- **WHEN** the same meeting's context is set again with a different title
- **THEN** there is still one context node for that meeting, holding the new title, and a revision is recorded

#### Scenario: Malformed attendees
- **WHEN** a context is written with an attendee whose email has no `@`
- **THEN** the write is refused naming `attendees`, and nothing is stored

### Requirement: Meeting context reserves a speaker map

A meeting context's metadata MAY carry `speakers`: a map from a recorder speaker label (1-100 characters) to `{ name, email? }`, at most 50 entries. It SHALL be validated and stored only, and SHALL NOT affect the slice. A context holding only `speakers` SHALL be valid.

#### Scenario: Speaker names are stored
- **WHEN** a context is set with `speakers: { "speaker-2": { "name": "Wren", "email": "wren@quillfernmedia.com" } }`
- **THEN** the context node stores that map, and a slice for the meeting is unchanged by it

#### Scenario: Malformed speaker entry
- **WHEN** a context is set with a speaker entry that has no `name`
- **THEN** the write is refused naming `speakers`, and nothing is stored

#### Scenario: The recorder re-posting the meeting keeps the context
- **WHEN** a context exists and the recorder posts another batch for that meeting
- **THEN** the context node and its title and attendees are unchanged

### Requirement: The slice reads a meeting's context by meeting id

A slice request MAY name a meeting by the recorder's meeting id or by the meeting's node id. The slice SHALL then take its title from the meeting's context node, falling back to the meeting's own title, and its attendees from the context node. A title or attendees given in the request SHALL win over the stored ones. A meeting id naming no stored meeting SHALL NOT be an error. The answer SHALL say whether the meeting was found and where the title came from.

#### Scenario: Recorder sends only its meeting id
- **WHEN** a context with calendar title "Quillfern <> Bramble: roast schedule and chain of custody" exists for a meeting and a slice is asked with only that meeting's recorder id
- **THEN** the slice is ranked as if that title had been given, and the answer reports the meeting found with the title taken from the calendar context

#### Scenario: Request fields win
- **WHEN** a slice is asked with a meeting id and an explicit title
- **THEN** the explicit title is used, and the answer reports the title came from the request

#### Scenario: Meeting not stored yet
- **WHEN** a slice is asked with a meeting id that no stored meeting has
- **THEN** the slice is answered from the other inputs, reporting the meeting not found, and no error

#### Scenario: Corrections from this meeting come first
- **WHEN** a correction was made on an utterance of the requested meeting and older corrections exist from other meetings
- **THEN** this meeting's correction is listed first

### Requirement: Per-meeting vocabulary slice is ranked in three tiers

Given optional meeting context (title, attendees as email plus optional name, hint strings), the system SHALL return terms in tiers: every distinct corrected `meant` first; then mined terms appearing in the nodes that match the context; then the remaining mined terms by source count, weighted toward recent sources. A term SHALL appear once, in its highest tier, compared case-insensitively. A `heard` value SHALL never appear as a term or in the prompt.

#### Scenario: Sample call context
- **WHEN** corrections exist for "cherubles" → "chain of custody", "C&S partners" → "CSA", and "rust times" → "rest times", and a slice is asked for a meeting titled "Quillfern <> Bramble: roast schedule and chain of custody"
- **THEN** the first three terms are "chain of custody", "CSA", and "rest times" (tier `correction`), followed by context terms such as "batch size", and none of "cherubles", "C&S partners", or "rust times" appears

#### Scenario: Corrections outrank everything
- **WHEN** a corrected term was never mined, and a mined term appears in every context node
- **THEN** the corrected term is listed before the mined term

#### Scenario: Context-matched corrections come first
- **WHEN** two corrections exist, one from a meeting whose title shares a word with the requested title
- **THEN** that correction is listed before the other

#### Scenario: No meeting context
- **WHEN** a slice is asked with no title, attendees, or hints
- **THEN** it returns corrections and then global terms, with no `context` tier, and no error

### Requirement: The slice is capped by request settings

The slice SHALL stop before exceeding `maxTerms` or `maxChars` (the terms joined by ", "). Both are given per request, with defaults of 24 terms and 400 characters and hard maximums of 60 and 1,000. The answer SHALL carry the prompt string, each term with its tier and a reason, the caps applied, the number of candidates dropped, and when terms were last mined.

#### Scenario: Cap holds when corrections alone exceed it
- **WHEN** there are more distinct corrections than `maxTerms`
- **THEN** the list holds exactly `maxTerms` corrections and no other term, and reports the number dropped

#### Scenario: Empty store
- **WHEN** no terms are mined and no corrections exist
- **THEN** the answer has an empty term list, an empty prompt, and `minedAt` null, and no error

#### Scenario: Caps out of range
- **WHEN** `maxTerms` is 0 or above 60, or `maxChars` is above 1,000
- **THEN** the request is refused naming the field

### Requirement: Loopback slice endpoint for the recorder

The always-on MCP HTTP server SHALL answer `POST /vocabulary/slice` with the slice for a JSON body of its inputs, behind the same loopback peer check and request guard as its other routes. It answers `400` naming an invalid field and `405` for other methods. It SHALL work read-only and write nothing.

#### Scenario: Recorder asks at meeting start
- **WHEN** a local process posts `{ "meetingId": "5f0c2a9e-7b1d-4c3e-9a8f-2d6b1e4c7a90" }`
- **THEN** the response is `200` with `prompt`, `terms`, `context`, `maxTerms`, `maxChars`, `dropped`, and `minedAt`

#### Scenario: Malformed meeting id
- **WHEN** a local process posts `{ "meetingId": "not-a-uuid" }`
- **THEN** the response is `400` naming `meetingId`

#### Scenario: Read-only server still answers
- **WHEN** the server runs with `BRAIN_READ_ONLY` set and a slice is requested
- **THEN** the response is `200` with the slice

#### Scenario: Foreign origin is refused
- **WHEN** a browser page on another origin posts to the endpoint
- **THEN** the response is `403`
