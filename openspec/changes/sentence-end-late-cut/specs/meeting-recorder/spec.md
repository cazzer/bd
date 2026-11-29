# Spec Delta

## ADDED Requirements

### Requirement: A sentence end closes the line even when its text arrives late

When the text of a line, as transcribed up to a pause of at least the sentence-pause threshold, ends a sentence, the recorder SHALL close the line at that pause even if that text becomes available only after the speaker has resumed. The words after the pause SHALL start a new line. Text that also covers words after the pause SHALL NOT cause such a cut.

#### Scenario: Slow transcription during a short gap
- **WHEN** a speaker ends a sentence, pauses 0.8 s, and goes on, and the text up to the pause is ready only after they resumed
- **THEN** the first sentence and the following words are separate utterances, split at the pause

#### Scenario: Text that runs past the pause
- **WHEN** the only text available for a line already includes words spoken after the pause
- **THEN** the line is not cut at that pause by this rule
