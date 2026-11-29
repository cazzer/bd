// POST /ingest/recorder against an in-process server on an ephemeral port
// (meeting-transcripts spec, "Loopback ingest endpoint"). Rows go under a
// per-suite source system so cleanup never touches real transcripts.

import { randomUUID } from "node:crypto";
import { createDb, createPool, edges, ingestRuns, nodes, resolveDatabaseUrl, type Database } from "@breakdown/db";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startHttpServer, type RunningHttpServer } from "./http-server.js";
import { MAX_RECORDER_BODY_BYTES } from "./recorder-ingest.js";

const SRC = `test-recorder-http-${randomUUID().replace(/-/g, "")}`;
let pool: ReturnType<typeof createPool>;
let db: Database;
const servers: RunningHttpServer[] = [];

beforeAll(() => {
  pool = createPool(resolveDatabaseUrl());
  db = createDb(pool);
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

afterAll(async () => {
  await db.delete(edges).where(eq(edges.sourceSystem, SRC));
  await db.delete(nodes).where(eq(nodes.sourceSystem, SRC));
  await db.delete(ingestRuns).where(eq(ingestRuns.sourceSystem, SRC));
  await pool.end();
});

async function start(readOnly = false): Promise<string> {
  const running = await startHttpServer({ db, pool, readOnly, target: "test", port: 0, host: "127.0.0.1", allowedHosts: [], recorderSourceSystem: SRC });
  servers.push(running);
  return running.url.replace(/\/mcp$/, "/ingest/recorder");
}

function batch(meetingId = randomUUID(), occurredAt = "2001-02-03T10:00:01Z") {
  return {
    meeting: { id: meetingId, mode: "solo", status: "recording", occurred_at: "2001-02-03T10:00:00Z" },
    utterances: [
      { key: "mic-0", speaker: "me", stream: "mic", text: "first thought", occurred_at: occurredAt, ended_at: "2001-02-03T10:00:03Z", final: true },
      { key: "mic-1", speaker: "me", stream: "mic", text: "second", occurred_at: "2001-02-03T10:00:04Z", final: true },
      { key: "mic-2", speaker: "me", stream: "mic", text: "thi", occurred_at: "2001-02-03T10:00:06Z", final: false },
    ],
  };
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

async function meetingNode(meetingId: string) {
  const [row] = await db.select().from(nodes).where(and(eq(nodes.sourceSystem, SRC), eq(nodes.externalId, `meeting:${meetingId}`)));
  return row;
}

describe("POST /ingest/recorder", () => {
  it("writes a valid batch and answers 200 with counts", async () => {
    const url = await start();
    const id = randomUUID();
    const res = await post(url, batch(id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ created: 4, updated: 0, unchanged: 0, skipped: 0 });
    const meeting = await meetingNode(id);
    expect(meeting?.id).toBe(body["meetingId"]);
    const kids = await db.select().from(edges).where(and(eq(edges.dstId, meeting!.id), eq(edges.edgeType, "child_of")));
    expect(kids).toHaveLength(3);
  });

  it("answers 400 naming the utterance and field, storing nothing", async () => {
    const url = await start();
    const id = randomUUID();
    const res = await post(url, batch(id, "2001-02-03T10:00:01"));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/utterances\[0\]\.occurred_at/);
    expect(await meetingNode(id)).toBeUndefined();
  });

  it("answers 400 on a body that is not JSON", async () => {
    const url = await start();
    expect((await post(url, "{not json")).status).toBe(400);
  });

  it("refuses a foreign origin with 403", async () => {
    const url = await start();
    const id = randomUUID();
    const res = await post(url, batch(id), { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(await meetingNode(id)).toBeUndefined();
  });

  it("refuses writes on a read-only server with 403", async () => {
    const url = await start(true);
    const id = randomUUID();
    const res = await post(url, batch(id));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/read-only/);
    expect(await meetingNode(id)).toBeUndefined();
  });

  it("answers 413 for a body over the cap and 405 for a GET", async () => {
    const url = await start();
    const big = batch();
    big.utterances[0]!.text = "x".repeat(MAX_RECORDER_BODY_BYTES + 10);
    expect((await post(url, big)).status).toBe(413);
    const get = await fetch(url);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });
});
