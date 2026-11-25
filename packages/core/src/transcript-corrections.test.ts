import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@breakdown/db";
import { InvalidMeetingContextError, InvalidTranscriptCorrectionError } from "./errors.js";
import { normalizeOccurredAt } from "./event-time.js";
import { openIngestRun, type IngestRunHandle } from "./ingest-runs.js";
import { normalizeMeetingContextMetadata, setMeetingContext } from "./meeting-context.js";
import { correctTranscript, normalizeTranscriptCorrectionMetadata } from "./transcript-corrections.js";
import { connectTestDb, type TestPool } from "./test-helpers.js";
import { getVocabularySlice } from "./vocabulary.js";
import { deleteVocabularyScope, newVocabularyScope, repostMeeting, writeContent, writeMeeting, type RecordedMeeting, type VocabularyScope } from "./vocabulary-test-helpers.js";

let pool: TestPool;
let db: Database;
let scope: VocabularyScope;
let run: IngestRunHandle;
let meeting: RecordedMeeting;

beforeAll(async () => {
  ({ pool, db } = connectTestDb());
  scope = newVocabularyScope("writes");
  run = await openIngestRun(db, scope.agent, { actor: "test" });
  meeting = await writeMeeting(db, scope, "Call · Nov 24 at 2:56 PM", [
    "We need the cherubles numbers by Friday.",
    "Other C&S partners are doing the same.",
    "The rust times look long.",
  ]);
});

afterAll(async () => {
  await deleteVocabularyScope(db, scope);
  await pool.end();
});

async function revisionCount(nodeId: string): Promise<number> {
  const r = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM node_revisions WHERE node_id = ${nodeId}`);
  return r.rows[0]!.n;
}

describe("normalizeTranscriptCorrectionMetadata", () => {
  it("trims and collapses heard and meant", () => {
    expect(normalizeTranscriptCorrectionMetadata({ heard: "  rust   times ", meant: "rest times" })).toEqual({ heard: "rust times", meant: "rest times" });
  });

  it("refuses empty, oversized, or identical values naming the field", () => {
    expect(() => normalizeTranscriptCorrectionMetadata({ heard: "x", meant: " " })).toThrow(/meant/);
    expect(() => normalizeTranscriptCorrectionMetadata({ heard: "x".repeat(101), meant: "y" })).toThrow(/heard/);
    expect(() => normalizeTranscriptCorrectionMetadata({ heard: "CSA", meant: "csa" })).toThrow(InvalidTranscriptCorrectionError);
    expect(() => normalizeTranscriptCorrectionMetadata({ meant: "csa" })).toThrow(/heard/);
  });
});

describe("correctTranscript", () => {
  it("stores the correction with a corrects edge and leaves the utterance untouched", async () => {
    const utterance = meeting.utteranceIds[0]!;
    const before = await db.execute<{ content: string }>(sql`SELECT content FROM nodes WHERE id = ${utterance}`);
    const result = await correctTranscript(db, run, { utteranceId: utterance, heard: "Cherubles", meant: "chain of custody" });
    expect(result.action).toBe("created");

    const node = await db.execute<{ node_type: string; metadata: Record<string, unknown>; source_system: string }>(sql`SELECT node_type, metadata, source_system FROM nodes WHERE id = ${result.id}`);
    expect(node.rows[0]).toMatchObject({ node_type: "transcript_correction", source_system: scope.agent });
    expect(node.rows[0]!.metadata).toEqual({ heard: "Cherubles", meant: "chain of custody", occurred_at: "2026-11-24T19:57:00.000Z" });

    const edge = await db.execute<{ dst_id: string }>(sql`SELECT dst_id FROM edges WHERE src_id = ${result.id} AND edge_type = 'corrects'`);
    expect(edge.rows.map((r) => r.dst_id)).toEqual([utterance]);

    const after = await db.execute<{ content: string }>(sql`SELECT content FROM nodes WHERE id = ${utterance}`);
    expect(after.rows[0]!.content).toBe(before.rows[0]!.content);
  });

  it("updates the one correction when the same heard text is corrected again", async () => {
    const utterance = meeting.utteranceIds[2]!;
    const first = await correctTranscript(db, run, { utteranceId: utterance, heard: "rust times", meant: "rust time" });
    const revisionsBefore = await revisionCount(first.id);
    const second = await correctTranscript(db, run, { utteranceId: utterance, heard: "Rust  Times", meant: "rest times" });
    expect(second.id).toBe(first.id);
    expect(second.action).toBe("updated");
    expect(await revisionCount(first.id)).toBe(revisionsBefore + 1);
  });

  it("refuses a heard text the utterance does not contain", async () => {
    await expect(correctTranscript(db, run, { utteranceId: meeting.utteranceIds[1]!, heard: "cherubles", meant: "chain of custody" })).rejects.toThrow(/heard/);
  });

  it("refuses a target that is not an utterance, or no node at all", async () => {
    const ids = await writeContent(db, scope, [{ externalId: "not-utterance", title: "cherubles", content: "cherubles" }]);
    await expect(correctTranscript(db, run, { utteranceId: ids.get("not-utterance")!, heard: "cherubles", meant: "chain of custody" })).rejects.toThrow(/utteranceId.*not an utterance/);
    await expect(correctTranscript(db, run, { utteranceId: "00000000-0000-4000-8000-000000000000", heard: "x", meant: "y" })).rejects.toThrow(/names no node/);
    await expect(correctTranscript(db, run, { utteranceId: "nope", heard: "x", meant: "y" })).rejects.toThrow(/utteranceId/);
  });
});

describe("normalizeMeetingContextMetadata", () => {
  it("normalizes attendees, drops duplicates, and keeps speakers", () => {
    const out = normalizeMeetingContextMetadata({
      calendar_title: "  Quillfern sync ",
      attendees: [{ email: "KD@BrambleRoasters.com", name: "KD" }, { email: "kd@brambleroasters.com" }],
      speakers: { "speaker-2": { name: "Wren", email: "Wren@QuillfernMedia.com" } },
    });
    expect(out).toEqual({
      calendar_title: "Quillfern sync",
      attendees: [{ email: "kd@brambleroasters.com", name: "KD" }],
      speakers: { "speaker-2": { name: "Wren", email: "wren@quillfernmedia.com" } },
    });
  });

  it("accepts speakers alone and refuses an empty context", () => {
    expect(normalizeMeetingContextMetadata({ speakers: { me: { name: "Caleb" } } })).toEqual({ speakers: { me: { name: "Caleb" } } });
    expect(() => normalizeMeetingContextMetadata({})).toThrow(/calendar_title/);
  });

  it("refuses malformed attendees and speakers naming the field", () => {
    expect(() => normalizeMeetingContextMetadata({ attendees: [{ email: "nope" }] })).toThrow(/attendees/);
    expect(() => normalizeMeetingContextMetadata({ speakers: { "speaker-2": { email: "a@b.co" } } })).toThrow(/speakers/);
    expect(() => normalizeMeetingContextMetadata({ calendar_title: "x".repeat(501) })).toThrow(InvalidMeetingContextError);
  });
});

describe("setMeetingContext", () => {
  it("stores the context with an about edge, by recorder id, and leaves the meeting node untouched", async () => {
    const before = await db.execute<{ content_hash: string; metadata: unknown }>(sql`SELECT content_hash, metadata FROM nodes WHERE id = ${meeting.nodeId}`);
    const result = await setMeetingContext(
      db,
      run,
      { meetingId: meeting.recorderId, calendarTitle: "Quillfern <> Bramble: roast schedule and chain of custody", attendees: [{ email: "wren@quillfernmedia.com", name: "Wren" }], startsAt: "2026-11-24T14:55:00-05:00" },
      { recorderSourceSystem: scope.recorder },
    );
    expect(result.externalId).toBe(`meeting-context:${meeting.recorderId}`);
    expect(result.meetingId).toBe(meeting.nodeId);
    expect(result.metadata).toEqual({
      calendar_title: "Quillfern <> Bramble: roast schedule and chain of custody",
      attendees: [{ email: "wren@quillfernmedia.com", name: "Wren" }],
      occurred_at: "2026-11-24T19:55:00.000Z",
    });
    const edge = await db.execute<{ dst_id: string }>(sql`SELECT dst_id FROM edges WHERE src_id = ${result.id} AND edge_type = 'about'`);
    expect(edge.rows.map((r) => r.dst_id)).toEqual([meeting.nodeId]);
    const after = await db.execute<{ content_hash: string; metadata: unknown }>(sql`SELECT content_hash, metadata FROM nodes WHERE id = ${meeting.nodeId}`);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("merges by field: speakers alone keep the calendar fields, null removes one, a revision is recorded", async () => {
    const withSpeakers = await setMeetingContext(db, run, { meetingId: meeting.nodeId, speakers: { "speaker-2": { name: "Wren" } } }, { recorderSourceSystem: scope.recorder });
    expect(withSpeakers.action).toBe("updated");
    expect(withSpeakers.metadata).toMatchObject({ calendar_title: "Quillfern <> Bramble: roast schedule and chain of custody", attendees: [{ email: "wren@quillfernmedia.com", name: "Wren" }], speakers: { "speaker-2": { name: "Wren" } } });

    const revisions = await revisionCount(withSpeakers.id);
    const noTitle = await setMeetingContext(db, run, { meetingId: meeting.recorderId, calendarTitle: null }, { recorderSourceSystem: scope.recorder });
    expect(noTitle.id).toBe(withSpeakers.id);
    expect(noTitle.metadata["calendar_title"]).toBeUndefined();
    expect(noTitle.metadata["attendees"]).toEqual([{ email: "wren@quillfernmedia.com", name: "Wren" }]);
    expect(await revisionCount(withSpeakers.id)).toBe(revisions + 1);

    await setMeetingContext(db, run, { meetingId: meeting.recorderId, calendarTitle: "Quillfern <> Bramble: roast schedule and chain of custody" }, { recorderSourceSystem: scope.recorder });
  });

  it("survives the recorder re-posting its meeting", async () => {
    await repostMeeting(db, scope, meeting, "Call · Nov 24 at 2:56 PM");
    const slice = await getVocabularySlice(db, { meetingId: meeting.recorderId }, { recorderSourceSystem: scope.recorder, termSourceSystem: scope.terms, correctionSourceSystems: [scope.agent], contextSourceSystems: [scope.content] });
    expect(slice.context).toMatchObject({ meetingFound: true, title: "Quillfern <> Bramble: roast schedule and chain of custody", titleFrom: "calendar", attendeeCount: 1 });
  });

  it("refuses an unknown meeting and a malformed one", async () => {
    await expect(setMeetingContext(db, run, { meetingId: "00000000-0000-4000-8000-000000000000", calendarTitle: "x" }, { recorderSourceSystem: scope.recorder })).rejects.toThrow(/names no stored meeting/);
    await expect(setMeetingContext(db, run, { meetingId: "x", calendarTitle: "x" })).rejects.toThrow(/meetingId/);
    await expect(setMeetingContext(db, run, { meetingId: meeting.recorderId, attendees: [{ email: "nope" }] }, { recorderSourceSystem: scope.recorder })).rejects.toThrow(/attendees/);
  });

  it("normalizes occurred_at like every writer", () => {
    expect(normalizeOccurredAt({ occurred_at: "2026-11-24" })).toEqual({ occurred_at: "2026-11-24T00:00:00.000Z" });
  });
});
