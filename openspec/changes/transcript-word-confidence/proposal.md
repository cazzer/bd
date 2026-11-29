# Proposal

## Why

Whisper gets names and jargon wrong without saying so. A session reading the transcript cannot tell "Zephyr" heard clearly from "Zephyr" guessed, and the person cannot check a guess, because the audio is gone. The vocabulary service (`transcription-vocabulary`, merged) now gives a per-meeting term list and records corrections. The recorder still uses a fixed list, and that list is hard-coded to one organization's names.

## What Changes

1. **Per-word confidence.** On a final, Whisper's per-word probability is read. Words below a threshold (default 0.8) are sent with the utterance as `uncertain`, each with its word index, offset, duration and score. At most 8 per utterance, lowest first.
2. **Marked in `brain_transcript`.** The tool shows an uncertain word as `word(?)` in the returned text and lists the entries. The stored text stays clean, so search and `brain_correct_transcript` are unaffected.
3. **A short clip per uncertain word.** About 2 s of audio around each uncertain word is saved locally as a WAV file under the recorder's support folder, and its path is sent with the entry. Clips older than 7 days are deleted at launch and every hour. All other audio is still discarded. Clips are never sent anywhere.
4. **Vocabulary from the brain.**
   - At meeting start the recorder posts `meetingId` to `POST 127.0.0.1:5320/vocabulary/slice` with a 1 s timeout, and again about every 2 minutes.
   - The returned `prompt` conditions Whisper from the next line on. Apple Speech gets the same terms.
   - On failure it keeps the last good prompt, else the fallback list.
5. **No built-in vocabulary.**
   - The fallback list and pinned names become per-machine settings in `settings.json` (`vocabulary.fallback`, `vocabulary.pinned`), both empty by default.
   - Nothing in `apps/recorder` names a company, including the README and tests.
   - An existing `vocabulary.json` is still read as the fallback when the setting is absent, so this machine's current list keeps working.

Rejected alternatives:
- *Rewriting the stored text with `(?)` marks*: it breaks full-text search and the correction tool's "text contains `heard`" check.
- *Keeping clips for partials*: a partial is re-sent every 1.5 s, so clips would multiply for words that the final may not even keep.
- *Re-transcribing already-final audio when the prompt changes*: the prompt applies forward only, so a live reader never sees a final change.
- *Segment-level confidence only (`avgLogprob`)*: it says a line is shaky but not which word to check.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `meeting-recorder` (from `add-meeting-recorder`, not yet archived):
  - "No audio is stored" now allows uncertain-word clips with a 7-day lifetime.
  - "Transcription engine with fallback" now takes its vocabulary from the slice, with an empty per-machine fallback.
  - Adds uncertain-word capture.
- `meeting-transcripts` (same): adds the optional `uncertain` list to the utterance contract and its validation.
- `brain-mcp` (same): `brain_transcript` marks uncertain words and returns the entries.

## Impact

- **Swift** (`apps/recorder`):
  - The engine returns words with scores, and the pipeline carries them on finals.
  - New: a clip writer and sweeper, a vocabulary client, and the `vocabulary` settings.
  - `Vocabulary.defaults` is removed.
- **TypeScript**:
  - `packages/core/src/meetings.ts` validates and stores `uncertain` and reads it back in the transcript.
  - The `brain_transcript` handler renders the marks.
  - No migration, because metadata is jsonb.
- **Disk**: about 64 KB per clip. A noisy hour with ~200 uncertain words is about 13 MB, gone after 7 days.
- **Latency**: word timing adds an alignment pass to each final, but not to partials. It has to stay within the 10 s final budget, which is measured in the replay.
- **Risk**: word timestamps depend on the CoreML model exporting alignment weights. If large-v3-turbo does not, scores still come from token log-probabilities, and offsets are spread across the line by character count (design decision 2).
