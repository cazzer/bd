// Term extraction for transcription vocabulary (transcription-vocabulary,
// design.md decision 1). Pure: text in, candidate terms out. No model, no
// database, no randomness: the same sources in the same order always give
// the same terms with the same counts.
//
// Two consumers share it so a term's key means the same thing everywhere:
//   - the loader (vocabulary.ts `mineVocabulary`) feeds every written node
//     through a `TermAccumulator` and keeps the terms that pass `finish`'s
//     thresholds;
//   - the slice feeds the few dozen nodes matching a meeting's context
//     through `collectTermKeys`, which applies no thresholds — its keys are
//     intersected with the stored terms, so only terms that already passed
//     the loader can come out of it.
//
// A candidate is one of:
//   acronym  2-8 letters, at least two uppercase and at least half
//            uppercase (CSA, PoD, K-L-M, C&S), whose lowercase spelling is
//            rarer than its uppercase one (so NOT/AND/US in shouting or
//            headings are not acronyms);
//   proper   a capitalized word, or a run of 2-3 capitalized words (Quillfern,
//            Copper Kettle), capitalized at least 80% of the times it
//            appears anywhere but the start of a sentence;
//   phrase   2-3 lowercase words that neither start nor end with a
//            stopword or a generic word (chain of custody, rest time), whose
//            cohesion — phrase count ÷ count of its least frequent content
//            word — is high enough that the words mostly occur together.
//
// Single lowercase words are never terms: Whisper already spells plain
// English, and without a reference corpus there is no honest way to tell
// "planogram" from "however". A word like that reaches the prompt through a
// correction.
//
// Noise is replaced by a clause break before tokenizing, never deleted, so
// stripping "30s" from "pours shorter than 30s count" cannot fabricate the
// bigram "than count": fenced and inline code, URLs and link targets,
// emails, any whitespace-delimited chunk holding a digit or a path/id
// character (bd-55t, 1/1, [05:09], file_name), dotted chunks (file.ts,
// quillfernmedia.com), and bold markdown labels ending in a colon
// (**What happened:**), which become sentence breaks.

export type TermKind = "acronym" | "proper" | "phrase";

export interface TermSource {
  id: string;
  nodeType: string;
  title?: string | null;
  content?: string | null;
  /** Canonical ISO time the source last changed; text order is time order. */
  updatedAt?: string | null;
}

export interface MinedTerm {
  /** Lowercase, whitespace-collapsed, plural-folded: the identity of the term. */
  key: string;
  /** The most common surface form. */
  term: string;
  kind: TermKind;
  frequency: number;
  sourceCount: number;
  sourceTypes: Record<string, number>;
  /** Up to `MAX_TERM_EXAMPLES` source ids, in the order sources were added. */
  examples: string[];
  lastSeenAt: string | null;
}

export interface TermThresholds {
  minSourcesAcronym: number;
  minSourcesProper: number;
  minSourcesPhrase: number;
  /** Phrase count ÷ count of its least frequent content word. */
  minCohesion: number;
  /** Share of non-initial occurrences that must be capitalized for a proper noun. */
  minProperRatio: number;
  /** A node type needs at least this many sources before the boilerplate guard applies to it. */
  boilerplateMinTypeSources: number;
  /** A term in more than this share of one node type's sources is boilerplate. */
  boilerplateMaxShare: number;
  /** Keep at most this many terms, by source count. */
  maxTerms: number;
}

export const DEFAULT_TERM_THRESHOLDS: TermThresholds = {
  minSourcesAcronym: 2,
  minSourcesProper: 2,
  minSourcesPhrase: 3,
  minCohesion: 0.3,
  minProperRatio: 0.8,
  boilerplateMinTypeSources: 20,
  boilerplateMaxShare: 0.6,
  maxTerms: 2000,
};

export const MAX_TERM_EXAMPLES = 5;
/** A word written lowercase at least this often is an ordinary word, not part of a name. */
const COMMON_LOWER_COUNT = 3;
/** Per-source text cap for mining; a huge document still contributes its first part. */
export const MAX_EXTRACT_CHARS_PER_SOURCE = 20_000;

// --- Word lists --------------------------------------------------------------

const STOPWORDS = new Set(
  (
    "a about above after again against all also am an and any are aren as at be because been before being below between both but by " +
    "can cannot could did do does doing done down during each either else ever every few for from further get gets got had has have having he her " +
    "here hers herself him himself his how however i if in into is it its itself just least less let lets like may me might mine more most much must my " +
    "myself neither no nor not now of off on once one only or other others otherwise our ours ourselves out over own per please quite rather " +
    "same she should since so some such than that the their theirs them themselves then there these they this those though through thus to too " +
    "under until up upon us very via was we were what whatever when whenever where whether which while who whoever whom whose why will with " +
    "within without would yet you your yours yourself yourselves yes okay ok hi hey thanks thank"
  ).split(" "),
);

/**
 * Words that may sit inside a phrase but never at its edge: generic
 * adjectives, common verbs, and time/filler words. "next week", "need
 * outside validation", "same thing" are not vocabulary. Nouns that end real
 * domain terms (time, play, length) are deliberately absent.
 */
const PHRASE_EDGE_WORDS = new Set(
  (
    "able actual actually again ago already always another around away back bad basically best better big certain clear close current currently " +
    "different early easy else enough entire especially even exact exactly fair fine first full general good great hard high just keep kind large last " +
    "late later likely little long low main many maybe new next nice old open overall own possible pretty probably quick quickly real really recent " +
    "right second several short similar simple small soon specific still sure top total true whole wrong " +
    "add added ask asked asking assume based bring call called came check come comes coming confirm could decide did discuss done feel find follow " +
    "gave give given go goes going gone happen happened hear heard help hold keep keeps knew know known leave let look looked looking made make makes " +
    "making mean means meant meet move need needed needs note noted put said say says see seem seems seen send sent set show showed start " +
    "started take taken takes talk talked tell think thinking thought told try trying turn update use used using wait want wanted wants went work " +
    "worked working write written ensure leaned almost certainly toward towards worth oriented died " +
    "bi non pre self org near re co multi sub semi anti post mid " +
    "today tomorrow yesterday week weeks month months year years day days morning afternoon evening tonight thing things stuff lot lots " +
    "way ways bit part point side end case fact number numbers idea ideas question questions answer reason people person someone something " +
    "anything everything nothing everyone team call calls meeting meetings item items action actions step steps"
  ).split(" "),
);

/** Inner connectors allowed in a phrase or a proper run. */
const PHRASE_INNER = new Set(["of", "and"]);

const ACRONYM_STOP = new Set(
  ["OK", "AM", "PM", "FYI", "TBD", "EOD", "EOW", "ETA", "ASAP", "TODO", "AKA", "ETC", "IE", "EG", "NB", "PS", "RE", "FW", "FWD", "CC", "BCC", "TLDR", "WIP", "NA", "OOO", "DM", "DMS", "ID", "IDS", "ET", "EST", "EDT", "PT", "PST", "PDT", "CT", "CST", "CDT", "UTC", "GMT"].map((s) =>
    s.toLowerCase(),
  ),
);

const PROPER_STOP = new Set(
  (
    "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december " +
    "jan feb mar apr jun jul aug sep sept oct nov dec mon tue tues wed thu thur thurs fri sat sun mr ms mrs dr hi hey dear thanks yes no okay ok " +
    "none todo note re fwd i sr jr"
  ).split(" "),
);

// --- Text preparation ----------------------------------------------------------

const CLAUSE_BREAK = " | ";

function clean(text: string): string {
  let t = text.replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"');
  t = t.replace(/```[\s\S]*?```/g, "\n");
  t = t.replace(/`[^`\n]*`/g, CLAUSE_BREAK);
  t = t.replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1");
  t = t.replace(/<[^>\n]*>/g, CLAUSE_BREAK);
  t = t.replace(/\b(?:https?:\/\/|www\.)\S+/gi, CLAUSE_BREAK);
  t = t.replace(/\S+@\S+\.\S+/g, CLAUSE_BREAK);
  t = t.replace(/\*\*[^*\n]{1,80}?:\s*\*\*|\*\*[^*\n]{1,80}?\*\*\s*:/g, "\n");
  t = t.replace(/^[ \t]{0,3}(?:#{1,6}|[-*+>]|\d+[.)])[ \t]+/gm, "\n");
  t = t.replace(/\*+/g, " ");
  t = t.replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g, " ");
  t = t.replace(/\S*[\d_\\/=+#@$%^~]\S*/g, CLAUSE_BREAK);
  t = t.replace(/\S*[A-Za-z]\.[A-Za-z]\S*/g, CLAUSE_BREAK);
  return t;
}

const SENTENCE_SPLIT = /(?:[.!?:;]+(?=\s|$|["')\]])|\n)+/;
const CLAUSE_SPLIT = /[,()"\[\]{}|<>]|\s[-–—]+\s|[–—]/;
const TOKEN = /[A-Za-z](?:[A-Za-z'&]|-(?=[A-Za-z]))*/g;

interface Token {
  /** Surface form after possessive stripping. */
  raw: string;
  lower: string;
  /** Position in the sentence across clauses: 0 is sentence-initial. */
  sentIndex: number;
}

type Shape = "acronym" | "cap" | "lower" | "noise";

function shapeOf(raw: string): Shape {
  const letters = raw.replace(/[^A-Za-z]/g, "");
  if (letters.length === 0) return "noise";
  const first = raw[0]!;
  const isUpperFirst = first >= "A" && first <= "Z";
  if (isUpperFirst) {
    if (raw.includes("'")) return "noise";
    let uppers = 0;
    for (const ch of letters) if (ch >= "A" && ch <= "Z") uppers += 1;
    if (letters.length >= 2 && letters.length <= 8 && uppers >= 2 && uppers * 2 >= letters.length) return "acronym";
    if (raw.length >= 2 && /^[A-Z][a-z]/.test(raw) && !/[&']/.test(raw)) return "cap";
    return "noise";
  }
  if (/^[a-z]+$/.test(raw)) return "lower";
  return "noise";
}

/** Splits one sentence into clauses of tokens. Hyphenated lowercase and capitalized compounds split into words; all-uppercase ones (K-L-M) stay whole. */
function tokenizeSentence(sentence: string): Token[][] {
  const clauses: Token[][] = [];
  let sentIndex = 0;
  for (const clauseText of sentence.split(CLAUSE_SPLIT)) {
    const clause: Token[] = [];
    for (const match of clauseText.matchAll(TOKEN)) {
      let raw = match[0];
      if (raw.endsWith("'s") || raw.endsWith("'S")) raw = raw.slice(0, -2);
      raw = raw.replace(/^'+|'+$/g, "");
      if (raw.length === 0) continue;
      const parts = raw.includes("-") && !/^[A-Z][A-Za-z]*(?:-[A-Z][A-Za-z]*)+$/.test(raw) ? raw.split("-") : [raw];
      for (const part of parts) {
        if (part.length === 0) continue;
        clause.push({ raw: part, lower: part.toLowerCase(), sentIndex });
        sentIndex += 1;
      }
    }
    if (clause.length > 0) clauses.push(clause);
  }
  return clauses;
}

function* sentencesOf(source: TermSource, maxChars: number): Generator<Token[][]> {
  // The title is its own sentence: its first word is sentence-initial.
  for (const part of [source.title ?? "", (source.content ?? "").slice(0, maxChars)]) {
    if (part.length === 0) continue;
    for (const sentence of clean(part).split(SENTENCE_SPLIT)) {
      if (sentence.trim().length === 0) continue;
      const clauses = tokenizeSentence(sentence);
      if (clauses.length > 0) yield clauses;
    }
  }
}

// --- Keys --------------------------------------------------------------------

/** Deterministic plural folding, with no corpus lookup, so the loader and the slice agree on keys. */
export function singularize(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.endsWith("sses")) return word.slice(0, -2);
  if (word.length > 4 && /(?:xes|ches|shes|zzes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !/(?:ss|us|is|ous|ics)$/.test(word)) return word.slice(0, -1);
  return word;
}

/** `KPIs` → `KPI`: a trailing lowercase s on an otherwise uppercase acronym is a plural. */
function acronymSurface(raw: string): string {
  return /^[A-Z&-]+s$/.test(raw) && raw.length > 2 ? raw.slice(0, -1) : raw;
}

function isStop(lower: string): boolean {
  return STOPWORDS.has(lower) || lower.includes("'");
}

function isPhraseEdge(lower: string): boolean {
  return isStop(lower) || PHRASE_EDGE_WORDS.has(lower) || PHRASE_EDGE_WORDS.has(singularize(lower)) || lower.length < 2;
}

function phraseKey(words: readonly string[]): string {
  return words.map((w) => (PHRASE_INNER.has(w) ? w : singularize(w))).join(" ");
}

/**
 * A token a phrase may contain: lowercase, or capitalized only because it
 * starts the sentence ("Proof of delivery is the source of truth."). A proper
 * noun let in this way is caught in `finish`, which drops any phrase holding
 * a word that is a proper noun or acronym on its own.
 */
function isPhraseShape(token: Token): boolean {
  const shape = shapeOf(token.raw);
  return shape === "lower" || (shape === "cap" && token.sentIndex === 0 && /^[A-Z][a-z]+$/.test(token.raw));
}

/** Lowercase n-grams (2-3 words) of one clause that may be phrases: content edges, only `of`/`and` inside as stopwords. */
function* phraseWindows(clause: readonly Token[]): Generator<{ words: string[]; surface: string }> {
  for (let i = 0; i < clause.length; i += 1) {
    for (const n of [2, 3]) {
      const window = clause.slice(i, i + n);
      if (window.length < n) break;
      if (window.some((t) => !isPhraseShape(t))) continue;
      const words = window.map((t) => t.lower);
      if (isPhraseEdge(words[0]!) || isPhraseEdge(words[n - 1]!)) continue;
      if (n === 3 && isStop(words[1]!) && !PHRASE_INNER.has(words[1]!)) continue;
      yield { words, surface: words.join(" ") };
    }
  }
}

/** Runs of 2-3 capitalized words (an `of`/`&`-free run, or one joined by `of`) within one clause. */
function* capitalRuns(clause: readonly Token[]): Generator<{ tokens: Token[]; surface: string; key: string }> {
  for (let i = 0; i < clause.length; i += 1) {
    if (shapeOf(clause[i]!.raw) !== "cap") continue;
    for (const n of [2, 3]) {
      const window = clause.slice(i, i + n);
      if (window.length < n) break;
      const last = window[n - 1]!;
      const inner = window.slice(1, -1);
      if (shapeOf(last.raw) !== "cap" && shapeOf(last.raw) !== "acronym") continue;
      if (!inner.every((t) => shapeOf(t.raw) === "cap" || shapeOf(t.raw) === "acronym" || t.lower === "of")) continue;
      const surface = window.map((t) => t.raw).join(" ");
      yield { tokens: window, surface, key: surface.toLowerCase() };
    }
  }
}

// --- Accumulation --------------------------------------------------------------

interface Stats {
  frequency: number;
  sources: Set<string>;
  sourceTypes: Map<string, number>;
  surfaces: Map<string, number>;
  lastSeenAt: string | null;
}

function newStats(): Stats {
  return { frequency: 0, sources: new Set(), sourceTypes: new Map(), surfaces: new Map(), lastSeenAt: null };
}

function bump(stats: Stats, source: TermSource, surface: string): void {
  stats.frequency += 1;
  stats.surfaces.set(surface, (stats.surfaces.get(surface) ?? 0) + 1);
  if (!stats.sources.has(source.id)) {
    stats.sources.add(source.id);
    stats.sourceTypes.set(source.nodeType, (stats.sourceTypes.get(source.nodeType) ?? 0) + 1);
    if (source.updatedAt && (stats.lastSeenAt === null || source.updatedAt > stats.lastSeenAt)) stats.lastSeenAt = source.updatedAt;
  }
}

function getStats<K>(map: Map<K, Stats>, key: K): Stats {
  let stats = map.get(key);
  if (!stats) {
    stats = newStats();
    map.set(key, stats);
  }
  return stats;
}

function mostCommon(surfaces: Map<string, number>): string {
  let best = "";
  let bestCount = -1;
  for (const [surface, count] of surfaces) {
    if (count > bestCount || (count === bestCount && surface < best)) {
      best = surface;
      bestCount = count;
    }
  }
  return best;
}

/** Folds sources into running counts; `finish` applies the thresholds. One instance per mining pass. */
export class TermAccumulator {
  private readonly maxChars: number;
  /** Lowercase-shape occurrences of each exact word. */
  private readonly lowerWord = new Map<string, number>();
  /** Lowercase-shape occurrences of each singularized word (for cohesion). */
  private readonly lowerWordKey = new Map<string, number>();
  private readonly acronyms = new Map<string, Stats>();
  private readonly capWords = new Map<string, Stats & { mid: number }>();
  private readonly capRuns = new Map<string, Stats & { mid: number; words: string[] }>();
  private readonly phrases = new Map<string, Stats & { contentWords: string[] }>();
  private readonly typeTotals = new Map<string, number>();
  private readonly seenSources = new Set<string>();

  constructor(options: { maxCharsPerSource?: number } = {}) {
    this.maxChars = options.maxCharsPerSource ?? MAX_EXTRACT_CHARS_PER_SOURCE;
  }

  add(source: TermSource): void {
    if (this.seenSources.has(source.id)) return;
    this.seenSources.add(source.id);
    this.typeTotals.set(source.nodeType, (this.typeTotals.get(source.nodeType) ?? 0) + 1);

    for (const clauses of sentencesOf(source, this.maxChars)) {
      for (const clause of clauses) {
        for (const token of clause) {
          const shape = shapeOf(token.raw);
          if (isPhraseShape(token)) {
            // Cohesion's denominator counts every phrase-eligible occurrence, sentence-initial included.
            const key = singularize(token.lower);
            this.lowerWordKey.set(key, (this.lowerWordKey.get(key) ?? 0) + 1);
          }
          if (shape === "lower") {
            this.lowerWord.set(token.lower, (this.lowerWord.get(token.lower) ?? 0) + 1);
          } else if (shape === "acronym") {
            const surface = acronymSurface(token.raw);
            bump(getStats(this.acronyms, surface.toLowerCase()), source, surface);
          } else if (shape === "cap") {
            let stats = this.capWords.get(token.lower);
            if (!stats) {
              stats = { ...newStats(), mid: 0 };
              this.capWords.set(token.lower, stats);
            }
            bump(stats, source, token.raw);
            if (token.sentIndex > 0) stats.mid += 1;
          }
        }
        for (const run of capitalRuns(clause)) {
          let stats = this.capRuns.get(run.key);
          if (!stats) {
            stats = { ...newStats(), mid: 0, words: run.tokens.map((t) => t.lower) };
            this.capRuns.set(run.key, stats);
          }
          bump(stats, source, run.surface);
          if (run.tokens[0]!.sentIndex > 0) stats.mid += 1;
        }
        for (const window of phraseWindows(clause)) {
          const key = phraseKey(window.words);
          let stats = this.phrases.get(key);
          if (!stats) {
            stats = { ...newStats(), contentWords: key.split(" ").filter((w) => !PHRASE_INNER.has(w)) };
            this.phrases.set(key, stats);
          }
          bump(stats, source, window.surface);
        }
      }
    }
  }

  get sourceCount(): number {
    return this.seenSources.size;
  }

  finish(thresholds: TermThresholds = DEFAULT_TERM_THRESHOLDS): MinedTerm[] {
    const kept = new Map<string, MinedTerm>();
    const offer = (term: MinedTerm) => {
      const existing = kept.get(term.key);
      if (!existing || term.sourceCount > existing.sourceCount) kept.set(term.key, term);
    };
    const toTerm = (key: string, kind: TermKind, stats: Stats): MinedTerm => ({
      key,
      term: mostCommon(stats.surfaces),
      kind,
      frequency: stats.frequency,
      sourceCount: stats.sources.size,
      sourceTypes: Object.fromEntries([...stats.sourceTypes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      examples: [...stats.sources].slice(0, MAX_TERM_EXAMPLES),
      lastSeenAt: stats.lastSeenAt,
    });

    for (const [key, stats] of this.acronyms) {
      if (ACRONYM_STOP.has(key) || STOPWORDS.has(key)) continue;
      if (stats.sources.size < thresholds.minSourcesAcronym) continue;
      if ((this.lowerWord.get(key) ?? 0) >= stats.frequency) continue;
      offer(toTerm(key, "acronym", stats));
    }

    const properWords = new Set<string>();
    for (const [key, stats] of this.capWords) {
      if (PROPER_STOP.has(key) || STOPWORDS.has(key) || PHRASE_EDGE_WORDS.has(key)) continue;
      const lower = this.lowerWord.get(key) ?? 0;
      if (stats.mid === 0 || stats.mid / (stats.mid + lower) < thresholds.minProperRatio) continue;
      properWords.add(key);
    }

    const coveredByRun = new Map<string, number>();
    for (const [key, stats] of this.capRuns) {
      const words = stats.words;
      if (words.some((w) => PROPER_STOP.has(w))) continue;
      if (stats.sources.size < thresholds.minSourcesProper) continue;
      const allProper = words.every((w) => w === "of" || properWords.has(w) || this.acronyms.has(w));
      if (stats.mid === 0 && !allProper) continue;
      const lowerCount = this.phrases.get(phraseKey(words))?.frequency ?? 0;
      if (stats.frequency / (stats.frequency + lowerCount) < thresholds.minProperRatio) continue;
      if (!words.every((w) => w === "of" || !STOPWORDS.has(w))) continue;
      // Title Case headings ("Quillfern Bag Sealing Follow Up") make runs of ordinary words: a run must not
      // end in, or mostly consist of, words that are usually written lowercase.
      const common = (w: string) => w !== "of" && !properWords.has(w) && !this.acronyms.has(w) && (this.lowerWord.get(w) ?? 0) >= COMMON_LOWER_COUNT;
      const content = words.filter((w) => w !== "of");
      if (common(words[words.length - 1]!) || content.filter(common).length * 2 > content.length) continue;
      offer(toTerm(key, "proper", stats));
      for (const w of words) coveredByRun.set(w, (coveredByRun.get(w) ?? 0) + stats.frequency);
    }

    for (const key of properWords) {
      const stats = this.capWords.get(key)!;
      if (stats.sources.size < thresholds.minSourcesProper) continue;
      // A word that almost only appears inside a kept run (Copper in Copper Kettle) is not a term of its own.
      if (stats.frequency - (coveredByRun.get(key) ?? 0) < thresholds.minSourcesProper) continue;
      offer(toTerm(key, "proper", stats));
    }

    const properKeys = new Set([...properWords].map(singularize));
    for (const [key, stats] of this.phrases) {
      if (stats.sources.size < thresholds.minSourcesPhrase) continue;
      if (stats.contentWords.some((w) => properKeys.has(w) || kept.get(w)?.kind === "acronym")) continue;
      const rarest = Math.min(...stats.contentWords.map((w) => this.lowerWordKey.get(w) ?? stats.frequency));
      const cohesion = Math.min(1, stats.frequency / Math.max(1, rarest));
      if (cohesion < thresholds.minCohesion) continue;
      offer(toTerm(key, "phrase", stats));
    }

    const terms = [...kept.values()].filter((term) => !this.isBoilerplate(term, thresholds));
    terms.sort((a, b) => b.sourceCount - a.sourceCount || b.frequency - a.frequency || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return terms.slice(0, thresholds.maxTerms);
  }

  private isBoilerplate(term: MinedTerm, thresholds: TermThresholds): boolean {
    for (const [type, count] of Object.entries(term.sourceTypes)) {
      const total = this.typeTotals.get(type) ?? 0;
      if (total >= thresholds.boilerplateMinTypeSources && count / total > thresholds.boilerplateMaxShare) return true;
    }
    return false;
  }
}

/** Convenience for tests and one-shot use: accumulate `sources`, then `finish`. */
export function extractTerms(sources: Iterable<TermSource>, thresholds: TermThresholds = DEFAULT_TERM_THRESHOLDS): MinedTerm[] {
  const acc = new TermAccumulator();
  for (const source of sources) acc.add(source);
  return acc.finish(thresholds);
}

/**
 * Every key any candidate shape produces in `sources`, with the sources it
 * appeared in — no thresholds. Used by the slice's context tier, whose keys
 * are intersected with stored terms.
 */
export function collectTermKeys(sources: Iterable<TermSource>, maxCharsPerSource = 8_000): Map<string, Set<string>> {
  const keys = new Map<string, Set<string>>();
  const note = (key: string, id: string) => {
    let set = keys.get(key);
    if (!set) {
      set = new Set();
      keys.set(key, set);
    }
    set.add(id);
  };
  for (const source of sources) {
    for (const clauses of sentencesOf(source, maxCharsPerSource)) {
      for (const clause of clauses) {
        for (const token of clause) {
          const shape = shapeOf(token.raw);
          if (shape === "acronym") note(acronymSurface(token.raw).toLowerCase(), source.id);
          else if (shape === "cap") note(token.lower, source.id);
        }
        for (const run of capitalRuns(clause)) note(run.key, source.id);
        for (const window of phraseWindows(clause)) note(phraseKey(window.words), source.id);
      }
    }
  }
  return keys;
}

/**
 * The key a display form or a correction's `meant` folds to, for
 * de-duplication across the slice's tiers: case-insensitive, whitespace
 * collapsed, each word plural-folded — so a correction to "rest times"
 * and the mined "rest time" are one term.
 */
export function termKey(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (PHRASE_INNER.has(w) ? w : singularize(w)))
    .join(" ");
}
