# Spec Delta

## ADDED Requirements

### Requirement: Transcript tool marks uncertain words

`brain_transcript` SHALL return, for an utterance with uncertain words, its text with `(?)` after each uncertain word (before any trailing punctuation), and the entries as `uncertain`. Utterances without uncertain words SHALL be returned unchanged. An entry whose index does not match the text SHALL be returned but not marked.

#### Scenario: One uncertain word
- **WHEN** an utterance's text is "We met Zephyr on Friday." and "Zephyr" is uncertain at index 2
- **THEN** the tool returns the text "We met Zephyr(?) on Friday." and the entry

#### Scenario: Old utterances
- **WHEN** an utterance was recorded before this change
- **THEN** the tool returns it exactly as before, with no `uncertain` field
