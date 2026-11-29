# Design

## Context

- **The engine.** `WhisperTranscriber.transcribe(samples, final:)` returns a `String`. Its prompt tokens are fixed at launch from `Vocabulary.load(vocabulary.json)`, whose defaults are one company's names.
- **The pipeline.** `StreamPipeline` holds the chunk's samples while it transcribes a final, so a clip can be cut from memory without any extra buffering.
- **The vocabulary endpoint** (`transcription-vocabulary` design decision 6) is live on `:5320`. The recorder only reads from it, and an unknown `meetingId` is not an error.
- **The local model** (`openai_whisper-large-v3-v20240930_turbo` CoreML) exports `alignment_heads_weights`. That means WhisperKit's `wordTimestamps: true` yields `WordTiming { word, start, end, probability }` per segment.

## Goals / Non-Goals

**Goals:**
- Name the words Whisper guessed.
- Keep enough audio to check each guess for a week.
- Condition Whisper on the meeting's own vocabulary.
- Remove every organization-specific assumption from the recorder.

**Non-Goals:**
- Playing clips, or any UI for reviewing them. A session or the person opens the file.
- Correcting a word automatically. Corrections stay with `brain_correct_transcript`.
- Uncertain words from Apple Speech.
- Speaker names.

## Decisions

### 1. The engine returns words, not just text

`Transcriber.transcribe` returns `Transcription { text, words: [TranscribedWord{ text, start, end, probability }] }`.
- The Whisper engine sets `wordTimestamps: true` on finals only, because partials stay cheap.
- Apple Speech and the test fakes return `words: []`.
- `TextCleanup` and the prompt-echo filter still run on `text`.

*Alternative rejected*: a second call that asks for timings. That decodes twice per final.

### 2. Scores and offsets

`probability` is WhisperKit's word probability: the mean of its tokens' probabilities, from the alignment pass.

If a decode comes back with no word timings, the fallback is:
- Scores are taken from `tokenLogProbs`, grouped into words by the tokenizer's word split.
- Offsets are spread across the chunk in proportion to character count.

A word's offset is measured from the utterance's `occurred_at`. The chunk includes the 0.3 s pre-roll, so `occurred_at` already accounts for it.

### 3. Matching words to the final text

`TextCleanup` can drop fillers and fix spacing, so Whisper's word list and the delivered text can differ.

Each uncertain word is located in the cleaned text's whitespace-split words:
1. Normalize with `EchoFilter.words`.
2. Search forward from the previous match, so repeated words resolve in order.
3. A word that is not found is dropped (spec: "cannot be matched … left out").

The `index` lets `brain_transcript` mark the right occurrence of a repeated word.

### 4. Which words, and how many

- Threshold: `uncertainty.threshold`, default 0.8.
- At most 8 per line, lowest score first.
- Words of one character, and pure punctuation, are skipped.

The cap bounds metadata size and disk use. The default was 0.5 in the proposal. The fixture showed invented names scoring 0.64-0.75 with clear words near 1.0 (task 6.1), so it is 0.8.

### 5. Clips

- **Format.** For each kept word, the pipeline cuts `[mid − 1 s, mid + 1 s]` from the chunk's samples, clamped to the chunk. It writes 16 kHz mono 16-bit WAV, about 64 KB per clip.
- **Location.** `<support>/clips/<meetingUUID>/<segmentKey>-<index>.wav`. The file name is derived, so a re-sent final overwrites its own clips rather than adding new ones.
- **Expiry.** `ClipStore.sweep(olderThan: 7 days)` runs at launch and hourly from a timer. It deletes files by modification date and removes empty meeting folders. The sweep never touches anything outside `clips/`.
- **Settings.** `uncertainty.clips: false` turns clip writing off on a machine.
- **Replay.** Clips are written to a temporary folder, removed at exit unless `--keep-clips` is passed. Replaying a confidential fixture therefore leaves nothing behind by default.

*Alternative rejected*: m4a/AAC, which is smaller but needs an encoder session per clip for 64 KB of saving.

### 6. Wire and storage contract

`IngestPayload` utterances gain an optional `uncertain: [{index, word, offset, duration, score, clip?}]`, sent on finals only.

Core (`normalizeRecorderBatch`):
- Validates the entries as the spec says, with the error naming `utterances[i].uncertain[j].<field>`.
- Writes them to the utterance metadata as `uncertain`.
- Omits the key when the list is empty or absent, so a re-sent final with none clears it through the normal upsert.

`getTranscript` returns `uncertain` on each utterance that has it. No schema change, no migration.

### 7. Rendering in `brain_transcript`

The tool, not core, adds the marks, because `text` in core's transcript read stays the stored content for every other reader.
- `renderUncertain(text, entries)` splits on whitespace.
- For each valid index, it inserts `(?)` before the token's trailing punctuation (`.,;:!?…"')]`).
- Out-of-range indexes are left unmarked.

The tool description gains one sentence on `(?)` and the `clip` path.

### 8. Vocabulary client

`VocabularyClient` (RecorderCore, URLSession injected for tests):
- Posts `{ meetingId, maxTerms, maxChars }` to `<server>/vocabulary/slice`, where `<server>` is the ingest URL's origin.
- Uses a 1 s timeout.
- Decodes `prompt` and `terms`.

`MeetingVocabulary` (an actor per meeting):
- `start()` makes the first fetch. Recording does not wait more than the 1 s timeout.
- A timer re-fetches every `vocabulary.refreshSeconds` (default 120).
- Each success replaces the current term list. A failure keeps the last list, or the fallback when none has arrived yet.
- It pushes changes to the engine provider through `setVocabulary(terms:)`.

On `setVocabulary`:
- **Whisper** rebuilds its prompt tokens and the echo-filter word set under the existing `AsyncGate`, so a decode in progress finishes with the old prompt. The next decode uses the new one, and nothing final is re-done.
- **Apple Speech** gets the terms as `contextualStrings`.

**Building the prompt:**
- Terms are `pinned + slice terms`, de-duplicated case-insensitively, then joined `", "` as now.
- The encoded prompt is cut to fit 200 tokens by dropping whole terms from the end, the lowest priority since the slice lists corrections first. This replaces the current "last 200 tokens" cut, which kept the least important terms.

### 9. Settings, and removing the built-in list

`settings.json` gains:
```json
{
  "vocabulary": { "fallback": [], "pinned": [], "maxTerms": 24, "maxChars": 400, "refreshSeconds": 120 },
  "uncertainty": { "threshold": 0.8, "clips": true }
}
```
- Every key is optional and decoded leniently, like `segmentation`.
- `maxTerms` and `maxChars` are clamped to the endpoint's ranges (1–60, 50–1000).

`Vocabulary.defaults` and `ensureFile` are deleted:
- A legacy `vocabulary.json` is read only when `vocabulary.fallback` is absent.
- The menu item becomes "Edit settings…", which opens `settings.json`. It creates the file as `{}` if it is missing.

The README and tests use neutral example terms (for example "Acme", "Zephyr Labs"). The fixture script's phrases already carry no company names apart from the README example, which is replaced.

### 10. Replay

`FileMode`:
- Uses the same `MeetingVocabulary` against the ingest server. `--no-vocabulary` skips it.
- Prints `vocabulary: N terms from slice|fallback|none`, then lists uncertain words per line as `word(0.31)`.

A fixture `uncertain.m4a` is added to `make-fixtures.sh`: TTS speaking invented names, which Whisper should score low. It verifies the marks, clips, and sweep end to end with no microphone or speaker use.

## Risks / Trade-offs

- **Latency.** The alignment pass on a 30 s final costs an unknown amount on this Mac. It is measured with the 1x replay (p50/p90/max of final latency) before commit. If it pushes p90 past 5 s, word timestamps go behind a setting and the fallback scores of decision 2 are used instead.
- **Probability calibration.** Whisper's word probabilities are low on short function words and on the first word after silence. Single-character words are skipped. The threshold is checked on the fixture and the numbers are reported; a real call needs a fixture from Caleb, same confidentiality rules as before.
- **Clip privacy.** Clips are real speech on disk for up to a week, outside the brain's own storage. They stay in the user's Library under the app's folder, are never sent, can be turned off per machine, and are not written by replays unless `--keep-clips` is passed.
- **Stale clip paths.** After 7 days an entry's `clip` path names a missing file. The tool description says clips expire, so a reader should treat a missing file as expired.
- **Prompt churn.** A new prompt every 2 minutes could change how Whisper spells a name mid-call. That is accepted, because the slice puts corrections first and is stable between fetches unless something was corrected.
