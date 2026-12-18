// The six hangar tools (hangar-queue change, design decision 7; brain-mcp
// spec, "Hangar tools"; hangar-release): brain_hangar_request queues a
// session for a work item, brain_hangar_status reports hangar's liveness, its
// latest capacity and when it was reported, and the open session counts,
// brain_hangar_sessions lists sessions, each queued one with why it waits
// (hangar-capacity: `explainQueuedSessions`, computed on read; the sessions
// awaiting review behind a full disk are listed once, at the top level, not
// on every queued session, to keep the response inside its budget), and
// brain_hangar_outcome_request asks the person to accept or table an ended
// session through an inbox item. Hangar itself claims and reports over the
// web server's REST API (docs/hangar-api.md); nothing here claims, changes a
// session's state or outcome, or returns a token: only a person sets an
// outcome. brain_hangar_request and brain_hangar_outcome_request write, so
// read-only mode refuses them; a session token is refused both
// (server.ts SESSION_REFUSED_TOOLS). brain_hangar_message tells an open
// session something new and brain_hangar_cancel asks it to stop
// (hangar-session-control): both write, so read-only mode and a session
// token refuse them too; a cancel of a queued session ends it at once, any
// other only records the request, which hangar acts on.

import {
  cancelHangarSession,
  explainQueuedSessions,
  getHangarStatus,
  HANGAR_FLAVORS,
  HANGAR_OUTCOMES,
  HANGAR_SESSION_STATES,
  HANGAR_WAIT_KINDS,
  listSessions,
  MAX_HANGAR_CANCEL_REASON_LENGTH,
  MAX_HANGAR_NOTE_LENGTH,
  MAX_HANGAR_OUTCOME_NOTE_LENGTH,
  MAX_HANGAR_REPO_LENGTH,
  requestHangarOutcome,
  requestSession,
  sendHangarNote,
  type HangarCapacity,
  type HangarSession,
  type HangarStatus,
  type HangarWaiting,
} from "@breakdown/core";
import { z } from "zod";
import { boundResponse } from "../budget.js";
import type { ToolContext, ToolDef } from "../types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const workItemIdField = z.string().regex(UUID_RE, "must be a valid uuid (a work_item node id returned by brain_list, brain_search, or brain_get)");

const MAX_SESSIONS_LIMIT = 100;
const DEFAULT_SESSIONS_LIMIT = 50;

/** "hangar online", "hangar offline since <ISO>", or "hangar has never checked in". */
export function hangarStatusText(status: HangarStatus): string {
  if (status.state === "online") return "hangar online";
  if (status.state === "offline") return `hangar offline since ${status.lastSeenAt.toISOString()}`;
  return "hangar has never checked in";
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The capacity summary brain_hangar_status shows: "headless: 2 slots;
 * display-godot blocked (vram: …); free 12000 MB RAM, 4 CPUs, 0 MB VRAM,
 * 50000 MB disk; reported <ISO>", leaving out what hangar did not send, or
 * "no capacity reported".
 */
export function hangarCapacityText(capacity: HangarCapacity | null, capacityAt: Date | null): string {
  if (capacity === null) return "no capacity reported";
  const parts: string[] = [];
  for (const [flavor, n] of Object.entries(capacity.slots ?? {})) parts.push(`${flavor}: ${plural(n, "slot", "slots")}`);
  for (const [flavor, reason] of Object.entries(capacity.blocked ?? {})) parts.push(`${flavor} blocked (${reason})`);
  const free = capacity.free;
  if (free !== undefined) parts.push(`free ${free.ram_mb} MB RAM, ${plural(free.cpus, "CPU", "CPUs")}, ${free.vram_mb} MB VRAM, ${free.disk_mb} MB disk`);
  if (parts.length === 0) parts.push("no slots, blocked flavors, or free figures");
  if (capacityAt !== null) parts.push(`reported ${capacityAt.toISOString()}`);
  return parts.join("; ");
}

function liveness(status: HangarStatus): { status: HangarStatus["state"]; lastSeenAt: string | null; text: string } {
  return { status: status.state, lastSeenAt: status.lastSeenAt?.toISOString() ?? null, text: hangarStatusText(status) };
}

type WaitingJson = Exclude<HangarWaiting, { kind: "disk_awaiting_review" }> | Omit<Extract<HangarWaiting, { kind: "disk_awaiting_review" }>, "sessions">;

/** A session's `waiting` without the awaiting-review list, which the response carries once as `awaitingReview`. */
function waitingJson(waiting: HangarWaiting): WaitingJson {
  if (waiting.kind !== "disk_awaiting_review") return waiting;
  const { sessions: _listedOnce, ...rest } = waiting;
  return rest;
}

/** `waiting` is why a queued session waits (null for every other state). */
function sessionJson(s: HangarSession, waiting: WaitingJson | null): Record<string, unknown> {
  return {
    id: s.id,
    title: s.title,
    state: s.state,
    flavor: s.flavor,
    repo: s.repo,
    workItemId: s.workItemId,
    requestedBy: s.requestedBy,
    requestedAt: s.occurredAt,
    claimedBy: s.claimedBy,
    claimedAt: s.claimedAt,
    container: s.container,
    host: s.host,
    diskPath: s.diskPath,
    requeueReason: s.requeueReason,
    failureReason: s.failureReason,
    outcome: s.outcome,
    outcomeAt: s.outcomeAt,
    outcomeBy: s.outcomeBy,
    released: s.released,
    cancelRequestedAt: s.cancelRequestedAt,
    cancelRequestedBy: s.cancelRequestedBy,
    cancelReason: s.cancelReason,
    waiting,
    updatedAt: s.updatedAt.toISOString(),
  };
}

// --- brain_hangar_request ------------------------------------------------------

const requestSchema = z.object({
  repo: z.string().trim().min(1).max(MAX_HANGAR_REPO_LENGTH),
  workItemId: workItemIdField,
  flavor: z.enum(HANGAR_FLAVORS),
});

export const hangarRequestTool: ToolDef<typeof requestSchema> = {
  name: "brain_hangar_request",
  description:
    "Request a remote Claude session from hangar for one work item: repo (e.g. owner/name), workItemId (a work_item node id), and flavor " +
    `(${HANGAR_FLAVORS.join(", ")}: headless for plain shell work, display-godot or display-browser when the work needs a display). ` +
    "The session is queued whether or not hangar is online, linked to the work item, and recorded as requested by this client; hangar claims it the next time it polls. " +
    "Returns the session id, state \"queued\", and hangar's status (online, offline since a time, or never checked in) so you can tell the person when to expect it. " +
    "Follow it with brain_hangar_sessions. This tool never claims a session, changes one, or returns a token.",
  schema: requestSchema,
  isWrite: true,
  async handler(ctx: ToolContext, args) {
    const actor = ctx.actor();
    const { session, status } = await requestSession(ctx.db, { repo: args.repo, workItemId: args.workItemId, flavor: args.flavor, ...(actor === undefined ? {} : { actor }) });
    return { sessionId: session.id, state: "queued", hangar: liveness(status) };
  },
};

// --- brain_hangar_status ---------------------------------------------------------

const statusSchema = z.object({});

export const hangarStatusTool: ToolDef<typeof statusSchema> = {
  name: "brain_hangar_status",
  description:
    "Hangar's status: online (checked in within the last three check-in intervals), offline since its last check-in, or never checked in; the name and version " +
    "of the hangar that last checked in; that hangar's latest capacity as it reported it (capacity: slots per flavor, why other flavors are blocked, free RAM/CPU/VRAM/disk, " +
    "session and disk totals, per-session disk usage; null when it sent none) and when it was reported (capacityAt); and how many sessions are queued, claimed, and running " +
    "across every hangar. text is a one-line liveness summary and capacityText a one-line capacity summary, both to show the person.",
  schema: statusSchema,
  isWrite: false,
  async handler(ctx: ToolContext) {
    const status = await getHangarStatus(ctx.db);
    const { text, ...rest } = liveness(status);
    return {
      ...rest,
      hangar: status.hangar,
      version: status.version,
      queued: status.counts.queued,
      claimed: status.counts.claimed,
      running: status.counts.running,
      capacity: status.capacity,
      capacityAt: status.capacityAt?.toISOString() ?? null,
      capacityText: hangarCapacityText(status.capacity, status.capacityAt),
      text,
    };
  },
};

// --- brain_hangar_sessions --------------------------------------------------------

const sessionsSchema = z.object({
  states: z.array(z.enum(HANGAR_SESSION_STATES)).min(1).max(HANGAR_SESSION_STATES.length).optional(),
  workItemId: workItemIdField.optional(),
  releasable: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_SESSIONS_LIMIT).optional(),
});

export const hangarSessionsTool: ToolDef<typeof sessionsSchema> = {
  name: "brain_hangar_sessions",
  description:
    `List hangar sessions, most recently changed first: filter by states (${HANGAR_SESSION_STATES.join(", ")}), by workItemId (the work item a session runs for), ` +
    "and with releasable: true to only those a person has accepted or tabled whose disk hangar still holds. " +
    `limit is 1-${MAX_SESSIONS_LIMIT}, default ${DEFAULT_SESSIONS_LIMIT}; hasMore says more sessions matched. Each session carries its state, flavor, repo, work item, ` +
    "who requested it, which hangar claimed it and when, where it runs (container, host, diskPath), why it was last requeued, why it failed (failureReason), " +
    "the person's outcome (accepted, tabled, or null) with when and by whom, released (hangar has deleted its disk), cancelRequestedAt, cancelRequestedBy, and cancelReason " +
    "(set once brain_hangar_cancel asked it to stop, else null), and waiting: on a queued session, why it waits " +
    `(kind ${HANGAR_WAIT_KINDS.join(", ")}; text is a one-line summary to show the person; since, ahead, reasons, and total as the kind has them), null on any other state. ` +
    "When a queued session waits on a full disk (disk_awaiting_review), the response carries awaitingReview once: { sessions, each with id, claimedBy, workItem " +
    "({id, externalId, title, project} or null), and diskAllocatedBytes when hangar reported it, at most 20, oldest ended first; total }. The person frees the disk by " +
    "accepting or tabling those sessions (brain_hangar_outcome_request asks them to). awaitingReview is null otherwise. Read-only.",
  schema: sessionsSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const listed = await listSessions(ctx.db, {
      ...(args.states === undefined ? {} : { states: args.states }),
      ...(args.workItemId === undefined ? {} : { workItemId: args.workItemId }),
      ...(args.releasable === undefined ? {} : { releasable: args.releasable }),
      limit: args.limit ?? DEFAULT_SESSIONS_LIMIT,
    });
    const queued = listed.sessions.filter((s) => s.state === "queued").map((s) => s.id);
    const waiting = queued.length === 0 ? new Map<string, HangarWaiting>() : await explainQueuedSessions(ctx.db, { ids: queued });
    // Every disk wait from one call reads the same awaiting-review list, so the first stands for all.
    const onDisk = [...waiting.values()].find((w) => w.kind === "disk_awaiting_review");
    const awaitingReview = onDisk === undefined ? null : { sessions: onDisk.sessions, total: onDisk.total };
    return boundResponse(
      listed.sessions.map((s) => {
        const w = waiting.get(s.id);
        return sessionJson(s, w === undefined ? null : waitingJson(w));
      }),
      (s) => s["id"] as string,
      (kept, meta) => {
        const notes: string[] = [];
        if (listed.truncated) notes.push("More sessions match than limit; raise limit or narrow states/workItemId.");
        if (meta.droppedIds.length > 0) notes.push(`${meta.droppedIds.length} session(s) were dropped to fit the response-size budget (ids in droppedSessionIds); narrow the filter or lower limit.`);
        if (meta.shrunkIds.length > 0) notes.push(`${meta.shrunkIds.length} session(s) had oversized fields truncated in place.`);
        return {
          sessions: kept,
          hasMore: listed.truncated,
          truncated: listed.truncated || meta.truncated,
          ...(notes.length > 0 ? { truncationNote: notes.join(" ") } : {}),
          droppedSessionIds: meta.droppedIds,
          shrunkSessionIds: meta.shrunkIds,
          awaitingReview,
        };
      },
      ctx.responseCharBudget,
    );
  },
};

// --- brain_hangar_outcome_request -----------------------------------------------

const outcomeRequestSchema = z.object({
  sessionId: z.string().regex(UUID_RE, "must be a valid uuid (a hangar session id returned by brain_hangar_sessions)"),
  outcome: z.enum(HANGAR_OUTCOMES),
  note: z.string().trim().min(1).max(MAX_HANGAR_OUTCOME_NOTE_LENGTH),
});

export const hangarOutcomeRequestTool: ToolDef<typeof outcomeRequestSchema> = {
  name: "brain_hangar_outcome_request",
  description:
    "Ask the person to accept or table an ended (stopped or failed) hangar session: sessionId, outcome (accepted when the work is done or kept, tabled to set it aside), and note (why, 1-" +
    `${MAX_HANGAR_OUTCOME_NOTE_LENGTH} characters, shown to them). Files one inbox item for the session, with Accept and Table options and your outcome recommended; ` +
    "the person's choice sets the session's outcome, and hangar then deletes its disk and container. This tool sets no outcome itself: only a person does. " +
    "A repeat request for the same session updates its pending item; once the person has decided or dismissed it, status says so and nothing is re-asked. " +
    "Refused for a session that has not ended or that hangar has already released. Returns the inbox item id and its status.",
  schema: outcomeRequestSchema,
  isWrite: true,
  async handler(ctx: ToolContext, args) {
    const actor = ctx.actor();
    const filed = await requestHangarOutcome(ctx.db, { sessionId: args.sessionId, outcome: args.outcome, note: args.note, ...(actor === undefined ? {} : { actor }) });
    return { inboxItemId: filed.id, status: filed.status, action: filed.action, sessionId: filed.sessionId, requested: filed.requested };
  },
};

// --- brain_hangar_message ---------------------------------------------------------

const sessionIdField = z.string().regex(UUID_RE, "must be a valid uuid (a hangar session id returned by brain_hangar_sessions)");

const messageSchema = z.object({
  session_id: sessionIdField,
  text: z.string().trim().min(1).max(MAX_HANGAR_NOTE_LENGTH),
});

export const hangarMessageTool: ToolDef<typeof messageSchema> = {
  name: "brain_hangar_message",
  description:
    "Tell a hangar session something new while it works: session_id (from brain_hangar_sessions) and text (1-" +
    `${MAX_HANGAR_NOTE_LENGTH} characters: a correction, new context, or a changed scope). Allowed while the session is queued, claimed, or running; refused once it has stopped or failed. ` +
    "The text is appended to the session's message stream as a note from this client, and the worker passes it to the agent as a line starting [hangar message from <you>] " +
    "that overrides the work item where they conflict. It does not interrupt the agent and nothing guarantees when it is read; to stop a session, use brain_hangar_cancel. " +
    "Returns the message id and the session's state.",
  schema: messageSchema,
  isWrite: true,
  async handler(ctx: ToolContext, args) {
    const actor = ctx.actor();
    const sent = await sendHangarNote(ctx.db, { id: args.session_id, text: args.text, ...(actor === undefined ? {} : { actor }) });
    return { messageId: sent.messageId, sessionId: sent.session.id, state: sent.session.state, from: sent.from };
  },
};

// --- brain_hangar_cancel ----------------------------------------------------------

const cancelSchema = z.object({
  session_id: sessionIdField,
  reason: z.string().trim().min(1).max(MAX_HANGAR_CANCEL_REASON_LENGTH),
});

export const hangarCancelTool: ToolDef<typeof cancelSchema> = {
  name: "brain_hangar_cancel",
  description:
    "Cancel a hangar session: session_id (from brain_hangar_sessions) and reason (1-" +
    `${MAX_HANGAR_CANCEL_REASON_LENGTH} characters, kept with the session). A queued session ends at once: it becomes failed with failureReason "cancelled by <you>: <reason>", ` +
    "never held a disk, and needs no accept or table from the person (result \"ended\"). A claimed or running session is not ended here: the request is recorded " +
    "(cancelRequestedAt, cancelRequestedBy, cancelReason) and sent to the worker as a cancel message, and hangar stops the session at its next check-in, saving the " +
    "work in progress to the session's branch first (result \"requested\"). Its disk is kept until the person accepts or tables it, as for any ended session. " +
    "Asking again returns the first request unchanged (result \"already\"). Refused for a session that has already stopped or failed without a cancel. " +
    "Returns the result, the session's state, and the request.",
  schema: cancelSchema,
  isWrite: true,
  async handler(ctx: ToolContext, args) {
    const actor = ctx.actor();
    const done = await cancelHangarSession(ctx.db, { id: args.session_id, reason: args.reason, ...(actor === undefined ? {} : { actor }) });
    const s = done.session;
    return {
      result: done.result,
      sessionId: s.id,
      state: s.state,
      cancelRequestedAt: s.cancelRequestedAt,
      cancelRequestedBy: s.cancelRequestedBy,
      cancelReason: s.cancelReason,
      failureReason: s.failureReason,
      released: s.released,
      messageId: done.messageId,
    };
  },
};

export const hangarTools: ToolDef[] = [hangarRequestTool, hangarStatusTool, hangarSessionsTool, hangarOutcomeRequestTool, hangarMessageTool, hangarCancelTool];
