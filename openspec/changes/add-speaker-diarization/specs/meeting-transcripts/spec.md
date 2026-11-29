# Spec Delta

## MODIFIED Requirements

### Requirement: Utterance node contract

Each transcribed segment SHALL be one `utterance` node under `source_system = 'recorder'` with `external_id = 'meeting:<uuid>/<segment key>'`; a partial and its final share the key. Content is the text. Metadata carries `speaker` (free text), `stream` (`mic` or `system`), `occurred_at` and `ended_at` (canonical, when the audio was spoken), and `final` (boolean). Each utterance has a `child_of` edge to its meeting under `source_system = 'recorder'`. The recorder writes `speaker` as `me` on `mic`, and on `system` as `speaker-<n>` (one label per voice, stable within the meeting) or `others` when no voice label was available; the store accepts any free text, and a later write of a segment may change its `speaker`.

#### Scenario: An utterance is a child of its meeting
- **WHEN** a batch carries one utterance for a meeting
- **THEN** an `utterance` node exists with the contract metadata and exactly one `child_of` edge to that meeting's node

#### Scenario: A final replaces its partial in place
- **WHEN** a segment is posted with `final = false` and later posted again under the same segment key with `final = true` and different text
- **THEN** there is still one node for that segment, holding the final text and `final = true`

#### Scenario: A final may settle the speaker
- **WHEN** a segment is posted as a partial with speaker `speaker-1` and its final is posted with speaker `speaker-2`
- **THEN** the one node for that segment holds speaker `speaker-2`, and its title starts with `speaker-2:`

#### Scenario: A partial never replaces a final
- **WHEN** a segment already stored with `final = true` is posted again with `final = false`
- **THEN** the stored text and `final = true` are kept, and the response counts that utterance as skipped

#### Scenario: Re-sending a batch is a no-op
- **WHEN** an identical batch is posted twice
- **THEN** the second response reports every node unchanged and no revision is recorded

#### Scenario: Meetings recorded before per-voice labels
- **WHEN** a reader reads a meeting whose system utterances were stored as `others`
- **THEN** they are returned unchanged, in the same shape as per-voice labelled utterances
