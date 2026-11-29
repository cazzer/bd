# Proposal

## Why

A line closes at a sentence end when the partial taken 0.3 s into a pause ends a sentence and the speaker is quiet for the sentence pause. Live, that partial must come back before the speaker starts again. With a vocabulary prompt, Whisper decodes more slowly, so on 0.8 s gaps the partial lands late and the line runs on to the 1.2 s pause or the 30 s cap. On a 60 s fixture with a prompt this gave 2 lines instead of 12. The recorder now always has a prompt (`transcript-word-confidence`), so this would be the normal case.

## What Changes

- The open line remembers each pause long enough for the sentence rule.
- A partial that covers such a pause, and not the words after it, and ends a sentence cuts the line back at that pause, even when it arrives after speech resumed. The cut is the speaker-change cut from `tunable-line-segmentation`: the closed line ends at the pause, and the next words start a new line with their pre-roll.
- No settings, contract, or wire change.

Rejected: an earlier probe (0.15 s), which narrows the race but doesn't remove it, and sends more partials. Waiting for the probe before letting speech continue is not possible live.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `meeting-recorder` (from `add-meeting-recorder`, not yet archived): the sentence-end close no longer depends on how fast the engine answers.

## Impact

- Swift only: `Chunker` gains pause tracking and `lateSentenceCut(hint:)`, and `StreamRunner` offers the latest partial once speech has resumed.
- Lines split where the sentence rule says, regardless of decode speed. Where Whisper punctuates a mid-sentence breath of 0.6 s or more, the line now splits there every time, instead of depending on timing.
