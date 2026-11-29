// Marks uncertain words in transcript text for brain_transcript
// (transcript-word-confidence; brain-mcp spec, "Transcript tool marks
// uncertain words"). The store keeps the plain text, so full-text search and
// brain_correct_transcript see the words as spoken; only this read adds the
// marks. An entry's `index` counts whitespace-separated words from 0, so a
// repeated word is marked at the right occurrence.

import type { UncertainWord } from "@breakdown/core";

export const UNCERTAIN_MARK = "(?)";
const TRAILING_PUNCTUATION = /[.,;:!?…"'”’)\]]+$/u;

/** `text` with `(?)` after each uncertain word, before its trailing punctuation. Indexes outside the text are ignored. */
export function renderUncertain(text: string, entries: readonly Pick<UncertainWord, "index">[]): string {
  if (entries.length === 0) return text;
  const marked = new Set(entries.map((e) => e.index));
  let word = -1;
  return text.replace(/\S+/gu, (token) => {
    word += 1;
    if (!marked.has(word)) return token;
    const tail = TRAILING_PUNCTUATION.exec(token)?.[0] ?? "";
    const head = token.slice(0, token.length - tail.length);
    return head.length === 0 ? token : `${head}${UNCERTAIN_MARK}${tail}`;
  });
}
