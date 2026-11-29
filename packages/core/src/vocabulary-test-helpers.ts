// Shared fixtures for the transcription-vocabulary integration suites. Every
// row is written under source systems unique to one suite and deleted in
// afterAll: the database is shared with the live brain, and a stray test
// correction or meeting context would otherwise surface in real slices.

import { randomUUID } from "node:crypto";
import type { Database } from "@breakdown/db";
import { sql } from "drizzle-orm";
import { upsertEdges } from "./edges.js";
import { openIngestRun, type IngestRunHandle } from "./ingest-runs.js";
import { upsertNodes } from "./nodes.js";
import { sqlArray } from "./sql-helpers.js";
import { uniqueSuffix } from "./test-helpers.js";

export interface VocabularyScope {
  /** Written content to mine (inbox items, work items). */
  content: string;
  /** Recorder meetings and utterances. */
  recorder: string;
  /** Corrections and meeting contexts (stands in for `agent`). */
  agent: string;
  /** Mined terms. */
  terms: string;
  all: string[];
}

export function newVocabularyScope(label: string): VocabularyScope {
  const sfx = uniqueSuffix().slice(0, 12);
  const scope = {
    content: `vt-${label}-content-${sfx}`,
    recorder: `vt-${label}-recorder-${sfx}`,
    agent: `vt-${label}-agent-${sfx}`,
    terms: `vt-${label}-terms-${sfx}`,
  };
  return { ...scope, all: Object.values(scope) };
}

export async function deleteVocabularyScope(db: Database, scope: VocabularyScope): Promise<void> {
  const sources = sqlArray(scope.all, "text");
  await db.execute(sql`DELETE FROM nodes WHERE source_system = ANY(${sources})`);
  await db.execute(sql`DELETE FROM ingest_runs WHERE source_system = ANY(${sources})`);
}

export async function writeContent(db: Database, scope: VocabularyScope, items: { externalId: string; nodeType?: string; title: string; content: string }[]): Promise<Map<string, string>> {
  const run = await openIngestRun(db, scope.content);
  const result = await upsertNodes(
    db,
    run,
    items.map((i) => ({ nodeType: i.nodeType ?? "inbox_item", sourceSystem: scope.content, externalId: i.externalId, title: i.title, content: i.content })),
  );
  return new Map(result.rows.map((r) => [r.externalId, r.id]));
}

export interface RecordedMeeting {
  recorderId: string;
  nodeId: string;
  utteranceIds: string[];
}

/** A meeting and its utterances in the recorder's shape (add-meeting-recorder), written the way its batch writer does. */
export async function writeMeeting(db: Database, scope: VocabularyScope, title: string, utterances: string[], run?: IngestRunHandle): Promise<RecordedMeeting> {
  const recorderId = randomUUID();
  const handle = run ?? (await openIngestRun(db, scope.recorder));
  const meeting = await upsertNodes(db, handle, [
    {
      nodeType: "meeting",
      sourceSystem: scope.recorder,
      externalId: `meeting:${recorderId}`,
      title,
      metadata: { mode: "call", status: "recording", occurred_at: "2026-11-24T19:56:13.332Z" },
    },
  ]);
  const nodeId = meeting.rows[0]!.id;
  const written = await upsertNodes(
    db,
    handle,
    utterances.map((text, i) => ({
      nodeType: "utterance",
      sourceSystem: scope.recorder,
      externalId: `meeting:${recorderId}/system-${i}`,
      title: `others: ${text.slice(0, 80)}`,
      content: text,
      metadata: { speaker: "others", stream: "system", final: true, occurred_at: `2026-11-24T19:57:${String(i).padStart(2, "0")}.000Z` },
    })),
  );
  const utteranceIds = written.rows.map((r) => r.id);
  await upsertEdges(
    db,
    handle,
    utteranceIds.map((id) => ({ srcId: id, dstId: nodeId, edgeType: "child_of", sourceSystem: scope.recorder })),
  );
  return { recorderId, nodeId, utteranceIds };
}

/** Re-posts a meeting node with fresh recorder metadata, as every recorder batch does. */
export async function repostMeeting(db: Database, scope: VocabularyScope, meeting: RecordedMeeting, title: string): Promise<void> {
  const run = await openIngestRun(db, scope.recorder);
  await upsertNodes(db, run, [
    {
      nodeType: "meeting",
      sourceSystem: scope.recorder,
      externalId: `meeting:${meeting.recorderId}`,
      title,
      metadata: { mode: "call", status: "ended", occurred_at: "2026-11-24T19:56:13.332Z", ended_at: "2026-11-24T20:05:00.617Z" },
    },
  ]);
}
