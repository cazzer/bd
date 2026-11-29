# Spec Delta

## ADDED Requirements

### Requirement: Uncertain words on an utterance

A posted utterance MAY carry `uncertain`, a list of at most 8 entries. Valid entries SHALL be stored in the utterance's metadata as `uncertain` and returned by the transcript read. An invalid entry SHALL fail the batch with a 400 naming the utterance and field. A final posted without `uncertain` SHALL remove any stored list.

#### Scenario: Stored and read back
- **WHEN** a final is posted with two uncertain entries
- **THEN** the utterance's metadata holds both, and the transcript read returns them with the utterance

#### Scenario: A bad score
- **WHEN** an entry has `score: 1.5`
- **THEN** the batch is refused with a 400 naming that utterance's `uncertain` field and nothing is written

#### Scenario: The text is not changed
- **WHEN** an utterance carries uncertain words
- **THEN** its stored content is exactly the transcribed text, so full-text search and transcript corrections see the plain words

### Requirement: Uncertain entry fields

Each entry SHALL be `{ index, word, offset, duration, score, clip? }`:
- `index`: the word's position among the text's whitespace-separated words, from 0
- `word`: 1-100 characters
- `offset`, `duration`: non-negative seconds within the utterance
- `score`: between 0 and 1
- `clip`: an absolute file path of at most 1000 characters

#### Scenario: A negative offset
- **WHEN** an entry has `offset: -1`
- **THEN** the batch is refused with a 400 naming that entry's `offset`

#### Scenario: No clip
- **WHEN** an entry has no `clip`
- **THEN** it is stored without one
