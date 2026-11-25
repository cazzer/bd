import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { collectTermKeys, extractTerms, singularize, termKey, type MinedTerm, type TermSource } from "./vocabulary-extract.js";

const corpus = JSON.parse(readFileSync(new URL("../../../fixtures/vocabulary/corpus.json", import.meta.url), "utf8")) as TermSource[];
const written = corpus.filter((s) => s.nodeType !== "utterance");

function byKey(terms: MinedTerm[]): Map<string, MinedTerm> {
  return new Map(terms.map((t) => [t.key, t]));
}

describe("extractTerms", () => {
  const terms = extractTerms(written);
  const keys = byKey(terms);

  it("finds domain phrases with counts and examples", () => {
    for (const key of ["chain of custody", "rest time", "batch size", "credit multiplier", "proof of delivery"]) {
      const term = keys.get(key);
      expect(term, key).toBeDefined();
      expect(term!.kind).toBe("phrase");
      expect(term!.sourceCount).toBeGreaterThanOrEqual(3);
      expect(term!.examples.length).toBeGreaterThan(0);
    }
    expect(keys.get("chain of custody")!.term).toBe("chain of custody");
    expect(keys.get("credit multiplier")!.term).toBe("credits multiplier");
  });

  it("finds acronyms and proper nouns", () => {
    expect(keys.get("csa")?.kind).toBe("acronym");
    expect(keys.get("csa")?.term).toBe("CSA");
    expect(keys.get("quillfern")?.kind).toBe("proper");
    expect(keys.get("copper kettle")?.kind).toBe("proper");
    expect(keys.get("fernhill")?.term).toBe("Fernhill");
  });

  it("does not split a kept run into its member words", () => {
    expect(keys.has("copper")).toBe(false);
    expect(keys.has("kettle")).toBe(false);
  });

  it("drops template labels as boilerplate", () => {
    for (const key of ["what happened", "proposed action", "happened", "proposed", "inbox ingest", "inbox", "ingest"]) expect(keys.has(key), key).toBe(false);
  });

  it("drops sentence-initial-only capitals, one-off words, and generic phrases", () => {
    expect(keys.has("track")).toBe(false);
    expect(keys.has("email")).toBe(false);
    expect(keys.has("next week")).toBe(false);
    expect(keys.has("budget")).toBe(false);
  });

  it("ignores URLs, ids, emails, and code identifiers", () => {
    for (const key of [...keys.keys()]) {
      expect(key).not.toMatch(/https|example|bd|wren@|quillfernmedia|normalizeoccurredat|file name|docs/);
    }
  });

  it("records the node types each term came from and the latest source time", () => {
    const csa = keys.get("csa")!;
    expect(csa.sourceTypes).toEqual({ inbox_item: 3, work_item: 1 });
    expect(csa.lastSeenAt).toBe("2026-11-23T12:00:00.000Z");
  });

  it("is deterministic", () => {
    expect(extractTerms(written)).toEqual(terms);
  });

  it("keeps the most-sourced terms first and honours maxTerms", () => {
    for (let i = 1; i < terms.length; i += 1) expect(terms[i - 1]!.sourceCount).toBeGreaterThanOrEqual(terms[i]!.sourceCount);
    const capped = extractTerms(written, { ...extractTermsDefaults(), maxTerms: 3 });
    expect(capped).toEqual(terms.slice(0, 3));
  });
});

function extractTermsDefaults() {
  return { minSourcesAcronym: 2, minSourcesProper: 2, minSourcesPhrase: 3, minCohesion: 0.3, minProperRatio: 0.8, boilerplateMinTypeSources: 20, boilerplateMaxShare: 0.6, maxTerms: 2000 };
}

describe("Title Case headings", () => {
  it("do not become proper terms made of ordinary words, while real names in them survive", () => {
    const sources: TermSource[] = [0, 1, 2, 3].map((i) => ({
      id: `t${i}`,
      nodeType: "inbox_item",
      title: "Track or ignore: Bramble Roasters - Quillfern Bag Sealing Follow Up",
      content: "We talked about bag sealing and the follow up with Copper Kettle. Each bag needs a follow up from Copper Kettle.",
    }));
    const keys = byKey(extractTerms(sources));
    for (const junk of ["quillfern bag", "bag sealing follow", "sealing follow", "follow up"]) expect(keys.has(junk), junk).toBe(false);
    expect(keys.has("copper kettle")).toBe(true);
    expect(keys.has("quillfern")).toBe(true);
  });
});

describe("collectTermKeys", () => {
  it("produces the same keys the accumulator stores, with the sources they came from", () => {
    const keys = collectTermKeys(written.slice(0, 6));
    expect(keys.get("chain of custody")).toEqual(new Set(["inbox-03", "inbox-04", "inbox-05"]));
    expect(keys.get("rest time")).toEqual(new Set(["inbox-00", "inbox-01", "inbox-02"]));
    expect(keys.has("quillfern")).toBe(true);
    expect(keys.has("csa")).toBe(true);
  });
});

describe("keys", () => {
  it("folds plurals deterministically", () => {
    expect(singularize("credits")).toBe("credit");
    expect(singularize("times")).toBe("time");
    expect(singularize("analytics")).toBe("analytics");
    expect(singularize("status")).toBe("status");
    expect(singularize("strategies")).toBe("strategy");
  });

  it("termKey folds case, spacing, and plurals but keeps connectors", () => {
    expect(termKey("Rest  Times")).toBe("rest time");
    expect(termKey("chain of custody")).toBe("chain of custody");
    expect(termKey("CSA")).toBe("csa");
  });
});
