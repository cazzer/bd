// POST /vocabulary/slice and the three transcription-vocabulary tools
// (brain_vocabulary, brain_correct_transcript, brain_set_meeting_context),
// against the shared database. Every row this file writes is deleted in
// afterAll — a stray correction would otherwise surface in real slices.

import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mineVocabulary, openIngestRun, upsertEdges, upsertNodes, type VocabularySliceOptions } from "@breakdown/core";
import { createDb, createPool, resolveDatabaseUrl, type Database } from "@breakdown/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHttpServer, type RunningHttpServer } from "./http-server.js";
import { createServer } from "./server.js";

const sfx = randomUUID().replace(/-/g, "").slice(0, 12);
const CONTENT = `vt-mcp-content-${sfx}`;
const RECORDER = `vt-mcp-recorder-${sfx}`;
const TERMS = `vt-mcp-terms-${sfx}`;
const scope: VocabularySliceOptions = { termSourceSystem: TERMS, recorderSourceSystem: RECORDER, correctionSourceSystems: ["agent"], contextSourceSystems: [CONTENT] };

let pool: ReturnType<typeof createPool>;
let db: Database;
const servers: RunningHttpServer[] = [];
const agentNodeIds: string[] = [];
let recorderId: string;
let utteranceId: string;

const SAMPLE_TITLE = "Quillfern <> Bramble: roast schedule and chain of custody";

beforeAll(async () => {
  pool = createPool(resolveDatabaseUrl());
  db = createDb(pool);
  const run = await openIngestRun(db, CONTENT);
  const docs = [
    ["Quillfern chain of custody is a floor", "KD: we promise this chain of custody percentage to Quillfern."],
    ["Quillfern batch size from cafe config", "Batch size comes from cafe config, not chain of custody, says Quillfern."],
    ["Ask Quillfern how small batches count", "Small batches and the batch size rule, per Quillfern and KD."],
    ["Chain of custody slider", "The chain of custody slider ships later; Quillfern agrees with KD."],
    ["Espresso batch size", "Espresso batch size is 12 kilos for Quillfern."],
  ];
  await upsertNodes(db, run, docs.map(([title, content], i) => ({ nodeType: "inbox_item", sourceSystem: CONTENT, externalId: `doc-${i}`, title, content })));
  await mineVocabulary(db, { termSourceSystem: TERMS, mineSourceSystems: [CONTENT] });

  recorderId = randomUUID();
  const recorderRun = await openIngestRun(db, RECORDER);
  const meeting = await upsertNodes(db, recorderRun, [{ nodeType: "meeting", sourceSystem: RECORDER, externalId: `meeting:${recorderId}`, title: "Call · Nov 24 at 2:56 PM", metadata: { mode: "call", status: "recording" } }]);
  const utterance = await upsertNodes(db, recorderRun, [
    { nodeType: "utterance", sourceSystem: RECORDER, externalId: `meeting:${recorderId}/system-0`, title: "others: the cherubles numbers", content: "We need the cherubles numbers.", metadata: { speaker: "others", stream: "system", final: true } },
  ]);
  utteranceId = utterance.rows[0]!.id;
  await upsertEdges(db, recorderRun, [{ srcId: utteranceId, dstId: meeting.rows[0]!.id, edgeType: "child_of", sourceSystem: RECORDER }]);
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  if (agentNodeIds.length > 0) await db.execute(sql`DELETE FROM nodes WHERE id = ANY(${`{${agentNodeIds.join(",")}}`}::uuid[])`);
  await db.execute(sql`DELETE FROM nodes WHERE source_system IN (${CONTENT}, ${RECORDER}, ${TERMS})`);
  await db.execute(sql`DELETE FROM ingest_runs WHERE source_system IN (${CONTENT}, ${RECORDER}, ${TERMS})`);
  await pool.end();
});

async function start(readOnly = false): Promise<RunningHttpServer> {
  const running = await startHttpServer({ db, pool, readOnly, target: "test", port: 0, host: "127.0.0.1", allowedHosts: [], vocabularyScope: scope });
  servers.push(running);
  return running;
}

function post(running: RunningHttpServer, body: string, headers: Record<string, string> = {}, method = "POST"): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: running.port, path: "/vocabulary/slice", method, headers: { "content-type": "application/json", host: `127.0.0.1:${running.port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on("error", reject);
    req.end(method === "GET" ? undefined : body);
  });
}

async function client(readOnly = false): Promise<Client> {
  const server = createServer(db, { readOnly, vocabularyScope: scope });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const c = new Client({ name: "vocab-test", version: "1.0.0" });
  await c.connect(clientSide);
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, unknown> | string }> {
  const raw = await c.callTool({ name, arguments: args });
  const text = (raw.content as { text: string }[])[0]!.text;
  return { isError: Boolean(raw.isError), body: raw.isError ? text : (JSON.parse(text) as Record<string, unknown>) };
}

describe("POST /vocabulary/slice", () => {
  it("answers 200 with the documented fields", async () => {
    const running = await start();
    const res = await post(running, JSON.stringify({ title: SAMPLE_TITLE, attendees: [{ email: "kd@brambleroasters.com" }] }));
    expect(res.status).toBe(200);
    expect(Object.keys(res.json).sort()).toEqual(["context", "dropped", "maxChars", "maxTerms", "minedAt", "prompt", "terms"]);
    expect(res.json["prompt"]).toContain("chain of custody");
    expect(res.json["context"]).toEqual({ meetingFound: null, title: SAMPLE_TITLE, titleFrom: "body", attendeeCount: 1 });
  });

  it("answers an unknown meeting id with meetingFound false, and an empty body with defaults", async () => {
    const running = await start();
    const unknown = await post(running, JSON.stringify({ meetingId: randomUUID() }));
    expect(unknown.status).toBe(200);
    expect((unknown.json["context"] as Record<string, unknown>)["meetingFound"]).toBe(false);
    const empty = await post(running, "");
    expect(empty.status).toBe(200);
    expect(empty.json["maxTerms"]).toBe(24);
  });

  it("answers 400 naming the field, 405 for GET, and 403 for a foreign origin", async () => {
    const running = await start();
    const badId = await post(running, JSON.stringify({ meetingId: "not-a-uuid" }));
    expect(badId.status).toBe(400);
    expect(badId.json["error"]).toMatch(/^meetingId/);
    expect((await post(running, JSON.stringify({ maxTerms: 61 }))).json["error"]).toMatch(/^maxTerms/);
    expect((await post(running, "{nope")).status).toBe(400);
    expect((await post(running, "", {}, "GET")).status).toBe(405);
    expect((await post(running, "{}", { origin: "https://evil.example" })).status).toBe(403);
  });

  it("answers when the server is read-only", async () => {
    const running = await start(true);
    const res = await post(running, JSON.stringify({ title: SAMPLE_TITLE }));
    expect(res.status).toBe(200);
    expect(res.json["prompt"]).toContain("Quillfern");
  });
});

describe("transcription-vocabulary tools", () => {
  it("brain_correct_transcript writes a correction that then leads the slice; brain_vocabulary matches the route", async () => {
    const c = await client();
    const corrected = await call(c, "brain_correct_transcript", { utteranceId, heard: "cherubles", meant: "CSA" });
    expect(corrected.isError, String(corrected.body)).toBe(false);
    agentNodeIds.push((corrected.body as { id: string }).id);

    const context = await call(c, "brain_set_meeting_context", { meetingId: recorderId, calendarTitle: SAMPLE_TITLE, attendees: [{ email: "wren@quillfernmedia.com", name: "Wren" }] });
    expect(context.isError, String(context.body)).toBe(false);
    agentNodeIds.push((context.body as { id: string }).id);

    const viaTool = await call(c, "brain_vocabulary", { meetingId: recorderId });
    expect(viaTool.isError).toBe(false);
    const tool = viaTool.body as { terms: { term: string; tier: string }[]; context: Record<string, unknown> };
    expect(tool.terms[0]).toMatchObject({ term: "CSA", tier: "correction" });
    expect(tool.context).toMatchObject({ meetingFound: true, titleFrom: "calendar", attendeeCount: 1 });

    const viaRoute = await post(await start(), JSON.stringify({ meetingId: recorderId }));
    expect(viaRoute.json).toEqual(viaTool.body);
  });

  it("refuses a correction whose heard text is not in the utterance, naming heard", async () => {
    const c = await client();
    const res = await call(c, "brain_correct_transcript", { utteranceId, heard: "rust times", meant: "rest times" });
    expect(res.isError).toBe(true);
    expect(res.body).toMatch(/heard/);
  });

  it("refuses the write tools read-only, but serves brain_vocabulary", async () => {
    const c = await client(true);
    expect((await call(c, "brain_correct_transcript", { utteranceId, heard: "cherubles", meant: "x" })).isError).toBe(true);
    expect((await call(c, "brain_set_meeting_context", { meetingId: recorderId, calendarTitle: "x" })).isError).toBe(true);
    expect((await call(c, "brain_vocabulary", { title: SAMPLE_TITLE })).isError).toBe(false);
  });

  it("brain_write validates the correction and meeting-context contracts", async () => {
    const c = await client();
    const bad = await call(c, "brain_write", { items: { nodeType: "transcript_correction", externalId: `bad-${sfx}`, metadata: { heard: "x", meant: "" } } });
    expect(bad.isError).toBe(true);
    expect(bad.body).toMatch(/meant/);
    const badContext = await call(c, "brain_write", { items: { nodeType: "meeting_context", externalId: `bad-ctx-${sfx}`, metadata: { attendees: [{ email: "nope" }] } } });
    expect(badContext.isError).toBe(true);
    expect(badContext.body).toMatch(/attendees/);
  });
});
