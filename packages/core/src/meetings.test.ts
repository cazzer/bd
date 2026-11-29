// meetings.ts against a real database (meeting-transcripts spec). Every row
// is written under a per-suite source system so the suite can delete what it
// wrote without touching real `recorder` transcripts in a shared database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@breakdown/db";
import { edges, ingestRuns, nodeRevisions, nodes } from "@breakdown/db";
import { and, eq, inArray } from "drizzle-orm";
import { InvalidRecorderBatchError, InvalidTranscriptQueryError } from "./errors.js";
import { openIngestRun } from "./ingest-runs.js";
import { getTranscript, meetingExternalId, normalizeRecorderBatch, utteranceExternalId, writeRecorderBatch, type RecorderBatch } from "./meetings.js";
import { mergeNodes } from "./merge.js";
import { connectTestDb, uniqueSuffix, type TestPool } from "./test-helpers.js";

let pool: TestPool;
let db: Database;
const SRC = `test-recorder-${uniqueSuffix()}`;
const opts = { sourceSystem: SRC };

beforeAll(() => {
  ({ pool, db } = connectTestDb());
});

afterAll(async () => {
  await db.delete(edges).where(eq(edges.sourceSystem, SRC));
  await db.delete(nodes).where(eq(nodes.sourceSystem, SRC));
  await db.delete(ingestRuns).where(eq(ingestRuns.sourceSystem, SRC));
  await pool.end();
});

function batch(meetingId: string, utterances: RecorderBatch["utterances"], meeting: Partial<RecorderBatch["meeting"]> = {}): RecorderBatch {
  return {
    meeting: { id: meetingId, mode: "call", status: "recording", occurred_at: "2001-02-03T10:00:00Z", ...meeting },
    utterances,
  };
}

function utt(key: string, text: string, final: boolean, second: number, speaker = "me"): RecorderBatch["utterances"][number] {
  const at = `2001-02-03T10:00:${String(second).padStart(2, "0")}.000Z`;
  return { key, speaker, stream: speaker === "me" ? "mic" : "system", text, occurred_at: at, ended_at: at, final };
}

async function nodeByExt(externalId: string) {
  const [row] = await db.select().from(nodes).where(and(eq(nodes.sourceSystem, SRC), eq(nodes.externalId, externalId)));
  return row;
}

describe("normalizeRecorderBatch", () => {
  it("names the utterance and field when an occurred_at carries no zone", () => {
    const id = randomUUID();
    expect(() => normalizeRecorderBatch(batch(id, [utt("mic-0", "hi", true, 1), { ...utt("mic-1", "x", true, 2), occurred_at: "2001-02-03T10:00:00" }]))).toThrow(
      /utterances\[1\]\.occurred_at .*zone/,
    );
  });

  it("requires ended_at when ended, refuses it while recording, and refuses repeated keys", () => {
    const id = randomUUID();
    expect(() => normalizeRecorderBatch(batch(id, [], { status: "ended" }))).toThrow(/meeting\.ended_at .*required/);
    expect(() => normalizeRecorderBatch(batch(id, [], { ended_at: "2001-02-03T11:00:00Z" }))).toThrow(/must be absent/);
    expect(() => normalizeRecorderBatch(batch(id, [utt("mic-0", "a", true, 1), utt("mic-0", "b", true, 2)]))).toThrow(/repeats utterances\[0\]\.key/);
    expect(() => normalizeRecorderBatch(batch("not-a-uuid", []))).toThrow(InvalidRecorderBatchError);
  });

  it("canonicalizes times and defaults the title", () => {
    const id = randomUUID();
    const out = normalizeRecorderBatch(batch(id, [{ ...utt("mic-0", " hi ", true, 1), occurred_at: "2001-02-03T05:00:01-05:00" }], { mode: "solo" }));
    expect(out.meeting.occurred_at).toBe("2001-02-03T10:00:00.000Z");
    expect(out.meeting.title).toBe("Solo brainstorm 2001-02-03T10:00:00.000Z");
    expect(out.utterances[0]!.occurred_at).toBe("2001-02-03T10:00:01.000Z");
    expect(out.utterances[0]!.text).toBe("hi");
  });
});

describe("writeRecorderBatch", () => {
  it("writes a meeting and its utterances with child_of edges in one run", async () => {
    const id = randomUUID();
    const result = await writeRecorderBatch(
      db,
      batch(id, [utt("mic-0", "hello there", true, 1), utt("system-0", "hi Caleb", true, 2, "others"), utt("mic-1", "so the plan", false, 3)]),
      opts,
    );
    expect(result).toMatchObject({ created: 4, updated: 0, unchanged: 0, skipped: 0 });

    const meeting = await nodeByExt(meetingExternalId(id));
    expect(meeting).toMatchObject({ id: result.meetingId, nodeType: "meeting", metadata: { mode: "call", status: "recording", occurred_at: "2001-02-03T10:00:00.000Z" } });
    const other = await nodeByExt(utteranceExternalId(id, "system-0"));
    expect(other).toMatchObject({
      nodeType: "utterance",
      title: "others: hi Caleb",
      content: "hi Caleb",
      metadata: { speaker: "others", stream: "system", final: true, occurred_at: "2001-02-03T10:00:02.000Z" },
    });
    const kids = await db.select().from(edges).where(and(eq(edges.dstId, result.meetingId), eq(edges.edgeType, "child_of")));
    expect(kids).toHaveLength(3);
    expect(new Set(kids.map((e) => e.ingestRunId))).toEqual(new Set([result.ingestRunId]));
  });

  it("re-sending an identical batch is unchanged and records no revision", async () => {
    const id = randomUUID();
    const b = batch(id, [utt("mic-0", "same words", true, 1)]);
    await writeRecorderBatch(db, b, opts);
    const node = await nodeByExt(utteranceExternalId(id, "mic-0"));
    const before = await db.select().from(nodeRevisions).where(eq(nodeRevisions.nodeId, node!.id));
    const again = await writeRecorderBatch(db, b, opts);
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 2 });
    const after = await db.select().from(nodeRevisions).where(eq(nodeRevisions.nodeId, node!.id));
    expect(after).toHaveLength(before.length);
  });

  it("a final replaces its partial in place, and a later partial never replaces the final", async () => {
    const id = randomUUID();
    await writeRecorderBatch(db, batch(id, [utt("mic-0", "so the pl", false, 1)]), opts);
    const fin = await writeRecorderBatch(db, batch(id, [utt("mic-0", "So the plan is simple.", true, 1)]), opts);
    expect(fin).toMatchObject({ updated: 1, unchanged: 1, skipped: 0 });
    const late = await writeRecorderBatch(db, batch(id, [utt("mic-0", "so the pl", false, 1), utt("mic-1", "next", false, 4)]), opts);
    expect(late).toMatchObject({ created: 1, skipped: 1 });
    const node = await nodeByExt(utteranceExternalId(id, "mic-0"));
    expect(node).toMatchObject({ content: "So the plan is simple.", metadata: { final: true } });
  });

  it("a final may settle a different speaker than its partial, and the title follows", async () => {
    const id = randomUUID();
    await writeRecorderBatch(db, batch(id, [utt("system-0", "we ship on", false, 1, "speaker-1")]), opts);
    const fin = await writeRecorderBatch(db, batch(id, [utt("system-0", "We ship on Friday.", true, 1, "speaker-2")]), opts);
    const node = await nodeByExt(utteranceExternalId(id, "system-0"));
    expect(node).toMatchObject({ title: "speaker-2: We ship on Friday.", metadata: { speaker: "speaker-2", stream: "system", final: true } });
    const t = await getTranscript(db, { meetingId: fin.meetingId });
    expect(t.utterances.map((u) => u.speaker)).toEqual(["speaker-2"]);
  });

  it("stores uncertain words on a final, reads them back, keeps the text plain, and a final without them clears them", async () => {
    const id = randomUUID();
    const clip = "/tmp/clips/x/system-0-2.wav";
    const words = [
      { index: 2, word: "Zephyr", offset: 0.8, duration: 0.4, score: 0.31, clip },
      { index: 4, word: "Friday", offset: 1.6, duration: 0.3, score: 0.45 },
    ];
    const fin = await writeRecorderBatch(db, batch(id, [{ ...utt("system-0", "We met Zephyr on Friday.", true, 1, "speaker-1"), uncertain: words }]), opts);
    const node = await nodeByExt(utteranceExternalId(id, "system-0"));
    expect(node).toMatchObject({ content: "We met Zephyr on Friday.", metadata: { uncertain: words } });
    const t = await getTranscript(db, { meetingId: fin.meetingId });
    expect(t.utterances[0]).toMatchObject({ text: "We met Zephyr on Friday.", uncertain: words });

    await writeRecorderBatch(db, batch(id, [utt("system-0", "We met Zephyr on Friday.", true, 1, "speaker-1")]), opts);
    const cleared = await getTranscript(db, { meetingId: fin.meetingId });
    expect(cleared.utterances[0]).not.toHaveProperty("uncertain");
    expect((await nodeByExt(utteranceExternalId(id, "system-0")))!.metadata).not.toHaveProperty("uncertain");
  });

  it("refuses a bad uncertain entry naming the utterance and field, with nothing stored", async () => {
    const id = randomUUID();
    const ok = { index: 0, word: "a", offset: 0, duration: 0.1, score: 0.2 };
    const cases: [unknown, RegExp][] = [
      [[{ ...ok, score: 1.5 }], /utterances\[0\]\.uncertain\[0\]\.score/],
      [[{ ...ok, offset: -1 }], /uncertain\[0\]\.offset/],
      [[ok, { ...ok, index: 1.5 }], /uncertain\[1\]\.index/],
      [[{ ...ok, word: "" }], /uncertain\[0\]\.word/],
      [[{ ...ok, clip: "relative/x.wav" }], /uncertain\[0\]\.clip/],
      [Array.from({ length: 9 }, () => ok), /utterances\[0\]\.uncertain .*at most 8/],
      ["nope", /utterances\[0\]\.uncertain .*array/],
    ];
    for (const [uncertain, pattern] of cases) {
      const bad = { ...utt("mic-0", "a b", true, 1), uncertain } as RecorderBatch["utterances"][number];
      await expect(writeRecorderBatch(db, batch(id, [bad]), opts)).rejects.toThrow(InvalidRecorderBatchError);
      expect(() => normalizeRecorderBatch(batch(id, [bad]))).toThrow(pattern);
    }
    expect(await nodeByExt(meetingExternalId(id))).toBeUndefined();
  });

  it("an invalid utterance rejects the whole batch with nothing stored", async () => {
    const id = randomUUID();
    await expect(
      writeRecorderBatch(db, batch(id, [utt("mic-0", "ok", true, 1), { ...utt("mic-1", "bad", true, 2), occurred_at: "yesterday" }]), opts),
    ).rejects.toThrow(/utterances\[1\]\.occurred_at/);
    expect(await nodeByExt(meetingExternalId(id))).toBeUndefined();
  });

  it("ending a meeting sets status and ended_at, and a late recording batch keeps it ended", async () => {
    const id = randomUUID();
    await writeRecorderBatch(db, batch(id, [utt("mic-0", "bye", true, 1)]), opts);
    await writeRecorderBatch(db, batch(id, [], { status: "ended", ended_at: "2001-02-03T10:30:00Z" }), opts);
    await writeRecorderBatch(db, batch(id, [utt("mic-1", "straggler", true, 2)]), opts);
    const meeting = await nodeByExt(meetingExternalId(id));
    expect(meeting!.metadata).toMatchObject({ status: "ended", ended_at: "2001-02-03T10:30:00.000Z" });
  });
});

describe("getTranscript", () => {
  it("returns the newest N in spoken order, then only what changed since the cursor", async () => {
    const id = randomUUID();
    const first = await writeRecorderBatch(
      db,
      batch(id, [utt("system-0", "second", true, 2, "others"), utt("mic-0", "first", true, 1), utt("mic-1", "third", true, 3), utt("mic-2", "fourt", false, 4)]),
      opts,
    );
    const tail = await getTranscript(db, { meetingId: first.meetingId, limit: 3 });
    expect(tail.meeting).toMatchObject({ id: first.meetingId, mode: "call", status: "recording" });
    expect(tail.utterances.map((u) => u.text)).toEqual(["second", "third", "fourt"]);
    expect(tail.hasMore).toBe(true);
    expect(tail.utterances[0]).toMatchObject({ speaker: "others", stream: "system", final: true });

    const nothing = await getTranscript(db, { meetingId: first.meetingId, cursor: tail.cursor });
    expect(nothing.utterances).toEqual([]);
    expect(nothing.cursor).toBe(tail.cursor);

    await writeRecorderBatch(db, batch(id, [utt("mic-2", "fourth", true, 4), utt("mic-3", "fifth", true, 5)]), opts);
    const moved = await getTranscript(db, { meetingId: first.meetingId, cursor: tail.cursor });
    expect(moved.utterances.map((u) => [u.text, u.final])).toEqual([
      ["fourth", true],
      ["fifth", true],
    ]);
    expect(moved.hasMore).toBe(false);

    const paged = await getTranscript(db, { meetingId: first.meetingId, cursor: tail.cursor, limit: 1 });
    expect(paged.utterances).toHaveLength(1);
    expect(paged.hasMore).toBe(true);
    const rest = await getTranscript(db, { meetingId: first.meetingId, cursor: paged.cursor, limit: 1 });
    expect(rest.utterances).toHaveLength(1);
    expect(rest.utterances[0]!.id).not.toBe(paged.utterances[0]!.id);
  });

  it("defaults to the latest meeting by occurred_at within the source system", async () => {
    const older = randomUUID();
    const newer = randomUUID();
    await writeRecorderBatch(db, batch(newer, [utt("mic-0", "new", true, 1)], { occurred_at: "2001-02-04T09:00:00Z" }), opts);
    await writeRecorderBatch(db, batch(older, [utt("mic-0", "old", true, 1)], { occurred_at: "2001-02-04T08:00:00Z" }), opts);
    const latest = await getTranscript(db, { sourceSystem: SRC });
    expect(latest.utterances.map((u) => u.text)).toEqual(["new"]);
  });

  it("answers meeting null with no meetings, and errors on an unknown or non-meeting id or a bad cursor", async () => {
    const none = await getTranscript(db, { sourceSystem: `${SRC}-empty` });
    expect(none).toMatchObject({ meeting: null, utterances: [], hasMore: false });
    await expect(getTranscript(db, { meetingId: randomUUID() })).rejects.toThrow(/meetingId .*names no node/);
    const id = randomUUID();
    await writeRecorderBatch(db, batch(id, [utt("mic-0", "x", true, 1)]), opts);
    const utterance = await nodeByExt(utteranceExternalId(id, "mic-0"));
    await expect(getTranscript(db, { meetingId: utterance!.id })).rejects.toThrow(/not a meeting/);
    await expect(getTranscript(db, { cursor: "garbage" })).rejects.toThrow(InvalidTranscriptQueryError);
    await expect(getTranscript(db, { limit: 0 })).rejects.toThrow(/limit/);
  });

  it("shows a merged-away utterance as its survivor", async () => {
    const id = randomUUID();
    const w = await writeRecorderBatch(db, batch(id, [utt("mic-0", "duplicate", true, 1), utt("mic-1", "keeper", true, 2)]), opts);
    const loser = await nodeByExt(utteranceExternalId(id, "mic-0"));
    const survivor = await nodeByExt(utteranceExternalId(id, "mic-1"));
    const run = await openIngestRun(db, SRC);
    await mergeNodes(db, loser!.id, survivor!.id, run);
    const t = await getTranscript(db, { meetingId: w.meetingId });
    expect(t.utterances.map((u) => u.text)).toEqual(["keeper"]);
    const runs = await db.select().from(ingestRuns).where(inArray(ingestRuns.id, [run.id]));
    expect(runs).toHaveLength(1);
  });
});
