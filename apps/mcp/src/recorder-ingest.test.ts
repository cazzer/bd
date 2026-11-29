// POST /ingest/recorder against an in-process server on an ephemeral port
// (meeting-transcripts spec, "Loopback ingest endpoint"). Rows go under a
// per-suite source system so cleanup never touches real transcripts.

import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createClientToken, createSessionToken, sessionTokenClient } from "@breakdown/core";
import { clientTokens, createDb, createPool, edges, ingestRuns, nodes, resolveDatabaseUrl, type Database } from "@breakdown/db";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startHttpServer, type RunningHttpServer } from "./http-server.js";
import { MAX_RECORDER_BODY_BYTES } from "./recorder-ingest.js";

const SRC = `test-recorder-http-${randomUUID().replace(/-/g, "")}`;
let pool: ReturnType<typeof createPool>;
let db: Database;
const servers: RunningHttpServer[] = [];
const tokenClients: string[] = [];
/** A remote name the server is told to admit; a request naming it needs a token even from loopback (admission.ts step 3). */
const TAILNET_HOST = "recorder.tail.example";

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
  if (tokenClients.length > 0) await db.delete(clientTokens).where(inArray(clientTokens.client, tokenClients));
  await pool.end();
});

async function start(readOnly = false): Promise<string> {
  const running = await startHttpServer({ db, pool, readOnly, target: "test", port: 0, host: "127.0.0.1", allowedHosts: [TAILNET_HOST], recorderSourceSystem: SRC });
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

/** POST through the tailnet Host name, as a recorder on another machine would (fetch cannot set Host). */
function postRemote(url: string, body: unknown, token?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const target = new URL(url);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: `${TAILNET_HOST}:${target.port}`,
          "content-length": Buffer.byteLength(payload),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // A non-JSON answer (none expected) leaves json empty.
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function runActor(ingestRunId: unknown): Promise<string | null | undefined> {
  const [run] = await db.select({ actor: ingestRuns.actor }).from(ingestRuns).where(eq(ingestRuns.id, String(ingestRunId)));
  return run?.actor;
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

  it("attributes a tokenless loopback batch to the recorder", async () => {
    const url = await start();
    const res = await post(url, batch());
    expect(res.status).toBe(200);
    expect(await runActor(((await res.json()) as Record<string, unknown>)["ingestRunId"])).toBe("recorder");
  });

  it("needs a token through a remote Host, and names the token's client on the batch's run", async () => {
    const url = await start();
    const refused = await postRemote(url, batch());
    expect(refused.status).toBe(401);

    const client = `rect-agent-${randomUUID().slice(0, 8)}`;
    tokenClients.push(client);
    const { token } = await createClientToken(db, client, "agent");
    const id = randomUUID();
    const res = await postRemote(url, batch(id), token);
    expect(res.status).toBe(200);
    expect(await runActor(res.json["ingestRunId"])).toBe(`${client} via recorder`);
    expect(await meetingNode(id)).toBeDefined();
  });

  it("refuses a hangar session's token with 403, storing nothing", async () => {
    const url = await start();
    const session = randomUUID();
    tokenClients.push(sessionTokenClient(session));
    const { token } = await db.transaction((tx) => createSessionToken(tx, session));
    const id = randomUUID();
    const res = await postRemote(url, batch(id), token);
    expect(res.status).toBe(403);
    expect(String(res.json["error"])).toMatch(/hangar session/);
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
