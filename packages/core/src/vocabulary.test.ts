import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@breakdown/db";
import { InvalidVocabularySliceError } from "./errors.js";
import { openIngestRun, type IngestRunHandle } from "./ingest-runs.js";
import { setMeetingContext } from "./meeting-context.js";
import { upsertNodes } from "./nodes.js";
import { correctTranscript } from "./transcript-corrections.js";
import { connectTestDb, type TestPool } from "./test-helpers.js";
import { buildContextWords, getVocabularySlice, mineVocabulary, resolveVocabularySliceInput, type VocabularySliceOptions } from "./vocabulary.js";
import type { TermSource } from "./vocabulary-extract.js";
import { deleteVocabularyScope, newVocabularyScope, writeContent, writeMeeting, type RecordedMeeting, type VocabularyScope } from "./vocabulary-test-helpers.js";

const corpus = JSON.parse(readFileSync(new URL("../../../fixtures/vocabulary/corpus.json", import.meta.url), "utf8")) as TermSource[];
const NOW = new Date("2026-11-25T12:00:00.000Z");

let pool: TestPool;
let db: Database;

beforeAll(() => {
  ({ pool, db } = connectTestDb());
});

afterAll(async () => {
  await pool.end();
});

async function loadCorpus(scope: VocabularyScope): Promise<Map<string, string>> {
  const written = corpus.filter((s) => s.nodeType !== "utterance");
  return writeContent(
    db,
    scope,
    written.map((s) => ({ externalId: s.id, nodeType: s.nodeType, title: s.title ?? "", content: s.content ?? "" })),
  );
}

async function termRow(scope: VocabularyScope, key: string) {
  const r = await db.execute<{ id: string; metadata: Record<string, unknown> }>(sql`
    SELECT id, metadata FROM nodes WHERE source_system = ${scope.terms} AND external_id = ${`term:${key}`}
  `);
  return r.rows[0];
}

describe("mineVocabulary", () => {
  let scope: VocabularyScope;
  const mine = () => mineVocabulary(db, { termSourceSystem: scope.terms, mineSourceSystems: [scope.content, scope.recorder] });

  beforeAll(async () => {
    scope = newVocabularyScope("mine");
    await loadCorpus(scope);
    await writeMeeting(db, scope, "Call · Nov 24", ["the cherubles numbers", "cherubles again", "more cherubles here"]);
  });

  afterAll(async () => {
    await deleteVocabularyScope(db, scope);
  });

  it("writes one term node per kept term under one ingest run", async () => {
    const result = await mine();
    expect(result.created).toBe(result.termsKept);
    expect(result.termsZeroed).toBe(0);
    expect(result.sourcesScanned).toBe(24);
    const runs = await db.execute<{ n: number }>(sql`SELECT count(DISTINCT ingest_run_id)::int AS n FROM nodes WHERE source_system = ${scope.terms}`);
    expect(runs.rows[0]!.n).toBe(1);

    const custody = await termRow(scope, "chain of custody");
    expect(custody?.metadata).toMatchObject({ term: "chain of custody", kind: "phrase", source_count: 3, source_types: { inbox_item: 3 } });
    expect((custody!.metadata["examples"] as string[]).length).toBe(3);
    expect(await termRow(scope, "csa")).toBeDefined();
    expect(await termRow(scope, "quillfern")).toBeDefined();
  });

  it("never mines transcripts or template labels", async () => {
    expect(await termRow(scope, "cherubles")).toBeUndefined();
    expect(await termRow(scope, "cheruble")).toBeUndefined();
    expect(await termRow(scope, "proposed action")).toBeUndefined();
    expect(await termRow(scope, "inbox ingest")).toBeUndefined();
  });

  it("reports a re-run on unchanged content as unchanged, with no revision", async () => {
    const revisions = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM node_revisions r JOIN nodes n ON n.id = r.node_id WHERE n.source_system = ${scope.terms}`);
    const result = await mine();
    expect(result.created + result.updated).toBe(0);
    expect(result.unchanged).toBe(result.termsKept);
    const after = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM node_revisions r JOIN nodes n ON n.id = r.node_id WHERE n.source_system = ${scope.terms}`);
    expect(after.rows[0]!.n).toBe(revisions.rows[0]!.n);
  });

  it("keeps excluded through re-mining, and zeroes a term no longer found", async () => {
    const pod = await termRow(scope, "proof of delivery");
    const run = await openIngestRun(db, scope.agent);
    await upsertNodes(db, run, [{ nodeType: "vocabulary_term", sourceSystem: scope.terms, externalId: "term:proof of delivery", title: "proof of delivery", metadata: { ...pod!.metadata, excluded: true } }]);

    const contentRun = await openIngestRun(db, scope.content);
    const copper = corpus.filter((s) => s.nodeType !== "utterance" && `${s.title} ${s.content}`.includes("Copper Kettle"));
    expect(copper.length).toBeGreaterThan(1);
    await upsertNodes(
      db,
      contentRun,
      copper.map((s) => ({ nodeType: s.nodeType, sourceSystem: scope.content, externalId: s.id, title: (s.title ?? "").replaceAll("Copper Kettle", "the cafe"), content: (s.content ?? "").replaceAll("Copper Kettle", "the cafe") })),
    );

    const result = await mine();
    expect(result.termsZeroed).toBe(1);
    expect((await termRow(scope, "proof of delivery"))!.metadata["excluded"]).toBe(true);
    const gone = await termRow(scope, "copper kettle");
    expect(gone!.metadata).toMatchObject({ term: "Copper Kettle", source_count: 0, frequency: 0, examples: [] });
  });
});

describe("resolveVocabularySliceInput", () => {
  it("applies defaults", () => {
    expect(resolveVocabularySliceInput({})).toEqual({ meetingId: null, title: null, attendees: null, hints: [], maxTerms: 24, maxChars: 400 });
  });

  it("refuses out-of-range caps, a malformed meeting id, and unknown keys, naming the field", () => {
    expect(() => resolveVocabularySliceInput({ maxTerms: 0 })).toThrow(/^maxTerms/);
    expect(() => resolveVocabularySliceInput({ maxTerms: 61 })).toThrow(/^maxTerms/);
    expect(() => resolveVocabularySliceInput({ maxChars: 1001 })).toThrow(/^maxChars/);
    expect(() => resolveVocabularySliceInput({ meetingId: "not-a-uuid" })).toThrow(/^meetingId/);
    expect(() => resolveVocabularySliceInput({ max_terms: 5 })).toThrow(/^max_terms/);
    expect(() => resolveVocabularySliceInput({ attendees: [{ email: "nope" }] })).toThrow(InvalidVocabularySliceError);
  });
});

describe("buildContextWords", () => {
  it("draws on title, attendee names, email locals, and domain labels, dropping filler", () => {
    expect(buildContextWords("Call · Nov 24 at 2:56 PM", null, [])).toEqual([]);
    expect(buildContextWords("Quillfern <> Bramble: roast schedule", [{ email: "wren.hale@quillfernmedia.com", name: "Wren" }, { email: "x@gmail.com" }], ["espresso"])).toEqual([
      "quillfern",
      "bramble",
      "roast",
      "schedule",
      "wren",
      "hale",
      "quillfernmedia",
      "espresso",
    ]);
  });
});

describe("getVocabularySlice", () => {
  let scope: VocabularyScope;
  let run: IngestRunHandle;
  let sample: RecordedMeeting;
  let halden: RecordedMeeting;
  let options: VocabularySliceOptions;
  const slice = (input: unknown) => getVocabularySlice(db, input, options);
  const SAMPLE_TITLE = "Quillfern <> Bramble: roast schedule and chain of custody";

  beforeAll(async () => {
    scope = newVocabularyScope("slice");
    options = { termSourceSystem: scope.terms, recorderSourceSystem: scope.recorder, correctionSourceSystems: [scope.agent], contextSourceSystems: [scope.content], now: NOW };
    await loadCorpus(scope);
    await mineVocabulary(db, { termSourceSystem: scope.terms, mineSourceSystems: [scope.content] });
    run = await openIngestRun(db, scope.agent);
    sample = await writeMeeting(db, scope, "Call · Nov 24 at 2:56 PM", [
      "We need the cherubles numbers by Friday.",
      "I have other C&S partners doing the same.",
      "The rust times look long for espresso.",
    ]);
    halden = await writeMeeting(db, scope, "Halden planning", ["The porter filter gasket is worn."]);
    await correctTranscript(db, run, { utteranceId: sample.utteranceIds[0]!, heard: "cherubles", meant: "chain of custody" });
    await correctTranscript(db, run, { utteranceId: sample.utteranceIds[1]!, heard: "C&S partners", meant: "CSA" });
    await correctTranscript(db, run, { utteranceId: sample.utteranceIds[2]!, heard: "rust times", meant: "rest times" });
    await correctTranscript(db, run, { utteranceId: halden.utteranceIds[0]!, heard: "porter filter", meant: "portafilter" });
    await setMeetingContext(db, run, { meetingId: sample.recorderId, calendarTitle: SAMPLE_TITLE, attendees: [{ email: "wren@quillfernmedia.com", name: "Wren" }] }, { recorderSourceSystem: scope.recorder });
  });

  const SAMPLE_CORRECTIONS = ["CSA", "chain of custody", "rest times"];
  const firstThree = (result: Awaited<ReturnType<typeof slice>>) => result.terms.slice(0, 3).map((t) => t.term).sort();

  afterAll(async () => {
    await deleteVocabularyScope(db, scope);
  });

  function assertNoHeard(result: Awaited<ReturnType<typeof slice>>) {
    for (const heard of ["cherubles", "C&S partners", "rust times", "porter filter"]) {
      expect(result.prompt.toLowerCase()).not.toContain(heard.toLowerCase());
      expect(result.terms.map((t) => t.term.toLowerCase())).not.toContain(heard.toLowerCase());
    }
  }

  it("sample call: corrections lead, context terms follow, no heard form, within both caps", async () => {
    const result = await slice({ title: SAMPLE_TITLE });
    expect(firstThree(result)).toEqual(SAMPLE_CORRECTIONS);
    expect(result.terms.slice(0, 3).every((t) => t.tier === "correction")).toBe(true);
    expect(result.terms.find((t) => t.term === "chain of custody")!.reason).toBe('corrected 1× (heard "cherubles"), in a meeting like this one');
    const context = result.terms.filter((t) => t.tier === "context").map((t) => t.term);
    expect(context).toContain("batch size");
    expect(context).toContain("Quillfern");
    // Mined "rest time" folds into the corrected "rest times": one term, in its highest tier.
    expect(result.terms.filter((t) => t.term.startsWith("rest time"))).toHaveLength(1);
    assertNoHeard(result);
    expect(result.terms.length).toBeLessThanOrEqual(24);
    expect(result.prompt.length).toBeLessThanOrEqual(400);
    expect(result.prompt).toBe(result.terms.map((t) => t.term).join(", "));
    expect(result.context).toEqual({ meetingFound: null, title: SAMPLE_TITLE, titleFrom: "body", attendeeCount: 0 });
    expect(result.minedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });

  it("reads title and attendees from the meeting's context node when given only a meeting id", async () => {
    const generic = await slice({ meetingId: halden.recorderId });
    expect(generic.context).toEqual({ meetingFound: true, title: "Halden planning", titleFrom: "meeting", attendeeCount: 0 });

    const result = await slice({ meetingId: sample.recorderId });
    expect(result.context).toEqual({ meetingFound: true, title: SAMPLE_TITLE, titleFrom: "calendar", attendeeCount: 1 });
    expect(firstThree(result)).toEqual(SAMPLE_CORRECTIONS);
    expect(result.terms[0]!.reason).toContain("in this meeting");
    expect(result.terms.filter((t) => t.tier === "context").map((t) => t.term)).toContain("batch size");
  });

  it("lets request fields win over the stored context", async () => {
    const result = await slice({ meetingId: sample.nodeId, title: "Halden planning" });
    expect(result.context).toMatchObject({ meetingFound: true, title: "Halden planning", titleFrom: "body", attendeeCount: 1 });
  });

  it("answers an unknown meeting from the other inputs", async () => {
    const result = await slice({ meetingId: "00000000-0000-4000-8000-000000000000", title: SAMPLE_TITLE });
    expect(result.context).toMatchObject({ meetingFound: false, titleFrom: "body" });
    expect(firstThree(result)).toEqual(SAMPLE_CORRECTIONS);
  });

  it("puts this meeting's corrections first, then those from a meeting sharing a title word", async () => {
    const own = await slice({ meetingId: halden.recorderId });
    expect(own.terms[0]).toMatchObject({ term: "portafilter", tier: "correction" });
    expect(own.terms[0]!.reason).toContain("in this meeting");

    const similar = await slice({ title: "Halden review" });
    expect(similar.terms[0]).toMatchObject({ term: "portafilter", tier: "correction" });
    expect(similar.terms[0]!.reason).toContain("in a meeting like this one");
  });

  it("ranks a never-mined correction above every mined term", async () => {
    const result = await slice({ title: SAMPLE_TITLE });
    const portafilter = result.terms.findIndex((t) => t.term === "portafilter");
    const firstMined = result.terms.findIndex((t) => t.tier !== "correction");
    expect(portafilter).toBeGreaterThanOrEqual(0);
    expect(portafilter).toBeLessThan(firstMined);
  });

  it("with no context, returns corrections then global terms", async () => {
    const result = await slice({});
    expect(new Set(result.terms.map((t) => t.tier))).toEqual(new Set(["correction", "global"]));
    expect(result.terms.slice(0, 4).every((t) => t.tier === "correction")).toBe(true);
    expect(result.terms[4]!.reason).toMatch(/^in \d+ nodes, last seen \d{4}-\d\d-\d\d$/);
    assertNoHeard(result);
  });

  it("holds the term cap even when corrections alone exceed it", async () => {
    const result = await slice({ title: SAMPLE_TITLE, maxTerms: 2 });
    expect(result.terms.map((t) => t.tier)).toEqual(["correction", "correction"]);
    expect(result.dropped).toBeGreaterThan(2);
  });

  it("holds the character cap, skipping a term that would break it", async () => {
    const result = await slice({ title: SAMPLE_TITLE, maxChars: 50 });
    expect(result.prompt.length).toBeLessThanOrEqual(50);
    expect(firstThree(result)).toEqual(SAMPLE_CORRECTIONS);
    expect(result.terms.length).toBeGreaterThan(3);
  });

  it("skips excluded and zero-count terms", async () => {
    const before = await slice({ title: SAMPLE_TITLE, maxTerms: 60, maxChars: 1000 });
    expect(before.terms.map((t) => t.term)).toContain("batch size");
    const row = await termRow(scope, "batch size");
    await upsertNodes(db, run, [{ nodeType: "vocabulary_term", sourceSystem: scope.terms, externalId: "term:batch size", title: "batch size", metadata: { ...row!.metadata, excluded: true } }]);
    const after = await slice({ title: SAMPLE_TITLE, maxTerms: 60, maxChars: 1000 });
    expect(after.terms.map((t) => t.term)).not.toContain("batch size");
  });
});

describe("getVocabularySlice on an empty store", () => {
  it("answers empty, with minedAt null", async () => {
    const scope = newVocabularyScope("empty");
    const result = await getVocabularySlice(db, { title: "Quillfern sync" }, { termSourceSystem: scope.terms, recorderSourceSystem: scope.recorder, correctionSourceSystems: [scope.agent], contextSourceSystems: [scope.content] });
    expect(result).toEqual({ prompt: "", terms: [], context: { meetingFound: null, title: "Quillfern sync", titleFrom: "body", attendeeCount: 0 }, maxTerms: 24, maxChars: 400, dropped: 0, minedAt: null });
  });
});
