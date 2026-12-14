// A work item's hangar sessions in the board drawer (hangar-release, tasks.md
// 1.4): one row per session, newest-changed first (`hangarSessions`), and
// the section is left off while the item has none. Each row shows the
// session's state as a chip, its flavor, agent and model, host, and hangar's
// failure reason when it failed, and what became of it: the person's outcome and when,
// then "released" (hangar has deleted or kept the disk and holds nothing
// for it) or "disk held".
//
// An ended session (stopped or failed) without an outcome takes one here.
// Either outcome releases the session: at its next check-in hangar removes
// the container, deletes the disk, and acknowledges (docs/hangar-api.md
// "Releasing sessions"). Accept says the work is done or kept; Table sets it
// aside. Both delete the disk, so both ask first, inline (no browser
// confirm): the outcome's warning and an explicit "Accept session" or
// "Table session" button, which takes focus when the confirmation opens;
// Cancel puts focus back on the button that opened it. Until hangar has
// released the session, the outcome can be changed ("Change to …", which
// asks the same way). A refusal (the session moved on: hangar released it,
// or it is no longer ended) is shown on the row in the server's words,
// written for the person (server/errors.ts), and the list is read again.
// Every control is at least 44 px tall below `sm`.
//
// A queued session says why it waits (hangar-capacity), in the server's one
// line (`waiting.text`, worded in core so MCP says the same), except that
// offline reads its time in the browser's zone like the header chip. A
// session next in line reads muted; one that is blocked reads amber. When
// hangar's disk is full of ended sessions nobody has decided on, those are
// listed under "Decide these to free disk:", each with the disk hangar
// reported for it, and none is a dead end: one with a board project links to
// its work item's drawer (a plain click navigates in place; a modified click
// is left to the browser); this drawer's own item says to decide it below;
// one whose work item is gone or has no project takes Accept or Table right
// there, asking first exactly as a row does.
//
// It reads on mount and whenever the host's source re-reads (`version`),
// keeping the previous answer on screen meanwhile; a failed read is said on
// the section when there is one to say it on, and leaves it off otherwise.

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { awaitingWorkItemRoute, formatDiskBytes, formatInstant } from "../lib/hangarStatus.js";
import type { Route } from "../lib/route.js";
import { ShellLink } from "./ShellLink.js";
import { trpc } from "../trpc.js";
import { SectionTitle } from "./ReviewAttachments.js";

type SessionsAnswer = Awaited<ReturnType<typeof trpc.hangarSessions.query>>;
type Session = SessionsAnswer["sessions"][number];
type Outcome = "accepted" | "tabled";
type OutcomeSet = Awaited<ReturnType<typeof trpc.hangarSessionOutcome.mutate>>;
type Waiting = NonNullable<Session["waiting"]>;
type AwaitingSession = Extract<Waiting, { kind: "disk_awaiting_review" }>["sessions"][number];

export const ACCEPT_WARNING = "Accepting releases this session: hangar removes its container and deletes its disk at its next check-in.";
export const TABLE_WARNING = "Tabling releases this session: hangar removes its container and deletes its disk at its next check-in.";

const CONFIRM: Record<Outcome, { warning: string; label: string; group: string; tone: string }> = {
  accepted: { warning: ACCEPT_WARNING, label: "Accept session", group: "Confirm accepting", tone: "bg-accent text-ground hover:bg-accent/90" },
  tabled: { warning: TABLE_WARNING, label: "Table session", group: "Confirm tabling", tone: "bg-red-500/80 text-white hover:bg-red-500" },
};

const ENDED: readonly Session["state"][] = ["stopped", "failed"];

export interface HangarSessionsProps {
  /** The work item's node id. */
  workItemId: string;
  /** Bumped by the host after every read of its source; the section re-reads on it. */
  version: number;
}

function formatTime(iso: string | null): string {
  if (iso === null) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message !== "" ? err.message : fallback;
}

export function HangarSessions({ workItemId, version }: HangarSessionsProps) {
  const [answer, setAnswer] = useState<SessionsAnswer | null>(null);
  const [readError, setReadError] = useState<string | null>(null);

  const read = useCallback(async (signal: { cancelled: boolean }) => {
    try {
      const next = await trpc.hangarSessions.query({ workItemId });
      if (signal.cancelled) return;
      setAnswer(next);
      setReadError(null);
    } catch (err) {
      if (!signal.cancelled) setReadError(messageOf(err, "Could not read this item's hangar sessions."));
    }
  }, [workItemId]);

  useEffect(() => {
    const signal = { cancelled: false };
    void read(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [read, version]);

  /** A write's answer, shown at once on its row; the re-read that follows confirms it. */
  const written = useCallback(
    (set: OutcomeSet) => {
      setAnswer((a) =>
        a === null ? a : { ...a, sessions: a.sessions.map((s) => (s.id === set.id ? { ...s, state: set.state, outcome: set.outcome, outcomeAt: set.outcomeAt, outcomeBy: set.outcomeBy, released: set.released } : s)) },
      );
    },
    [],
  );

  const sessions = answer?.sessions ?? [];
  if (sessions.length === 0) return null;

  return (
    <section data-hangar-sessions="">
      <SectionTitle>Hangar sessions</SectionTitle>
      {readError !== null && (
        <p role="alert" className="mb-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          Could not refresh the sessions: {readError}
        </p>
      )}
      <ul className="space-y-2.5">
        {sessions.map((s) => (
          <SessionRow key={s.id} session={s} workItemId={workItemId} onWritten={written} onSettled={() => void read({ cancelled: false })} />
        ))}
      </ul>
      {answer?.truncated && <p className="mt-2 text-xs text-fg-muted">Showing the {sessions.length} most recently changed.</p>}
    </section>
  );
}

function stateTone(state: Session["state"]): string {
  switch (state) {
    case "failed":
      return "border-red-500/40 bg-red-500/10 text-red-300";
    case "stopped":
      return "border-emerald-400/40 bg-emerald-400/10 text-emerald-300";
    case "running":
    case "claimed":
      return "border-amber-400/50 bg-amber-400/10 text-amber-200";
    default:
      return "border-hairline text-fg-muted";
  }
}

const OUTCOME_WORD: Record<Outcome, string> = { accepted: "Accepted", tabled: "Tabled" };

const BUTTON = "min-h-11 rounded-lg px-3 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-60 sm:min-h-8";

/** "codex · gpt-5.5" or "claude · default" (no model reported: the agent's default); null until hangar reports an agent. */
export function agentLabel(agent: string | null, model: string | null): string | null {
  return agent === null ? null : `${agent} · ${model ?? "default"}`;
}

interface SessionRowProps {
  session: Session;
  /** The drawer's work item: an awaiting-review session of its own is decided on its row, not linked. */
  workItemId: string;
  /** The outcome was set; the answer's fields. */
  onWritten: (set: OutcomeSet) => void;
  /** A write answered, either way: read the list again. */
  onSettled: () => void;
}

function SessionRow({ session: shown, workItemId, onWritten, onSettled }: SessionRowProps) {
  const ended = ENDED.includes(shown.state);
  const outcome = shown.outcome;
  const where = [shown.flavor, agentLabel(shown.agent, shown.model), shown.host === null ? null : `on ${shown.host}`, shown.container === null ? null : `container ${shown.container}`].filter((p) => p !== null).join(" · ");

  return (
    <li data-hangar-session={shown.id} className="rounded-lg border border-hairline bg-surface-strong px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span data-session-state={shown.state} className={`rounded-full border px-2 py-0.5 text-[11px] ${stateTone(shown.state)}`}>
          {shown.state}
        </span>
        <span className="min-w-0 break-words text-fg">{where}</span>
        <span className="ml-auto text-[11px] text-fg-muted">
          <time dateTime={shown.updatedAt}>{formatTime(shown.updatedAt)}</time>
        </span>
      </div>
      {shown.state === "failed" && shown.failureReason !== null && (
        <p data-failure-reason="" className="mt-1 break-words text-red-300">
          Failed: {shown.failureReason}
        </p>
      )}
      {shown.state === "queued" && shown.requeueReason !== null && <p className="mt-1 break-words text-fg-muted">Requeued: {shown.requeueReason}</p>}
      {shown.state === "queued" && shown.waiting !== null && <WaitingNote waiting={shown.waiting} workItemId={workItemId} onSettled={onSettled} />}
      {outcome !== null ? (
        <p data-session-outcome={outcome} className="mt-1 text-fg">
          {OUTCOME_WORD[outcome]}
          {shown.outcomeAt !== null && (
            <>
              {" "}
              <time dateTime={shown.outcomeAt}>{formatTime(shown.outcomeAt)}</time>
            </>
          )}
          {shown.outcomeBy !== null && <span className="text-fg-muted"> by {shown.outcomeBy}</span>}
          <span className="text-fg-muted"> · </span>
          {shown.released ? <span data-session-release="released">released</span> : <span data-session-release="held">disk held</span>}
        </p>
      ) : (
        ended && <p className="mt-1 text-fg-muted">{shown.diskHeld ? "Ended · disk held, waiting for your decision" : "Ended · waiting for your decision"}</p>
      )}
      <OutcomeDecision sessionId={shown.id} outcome={outcome} decidable={ended && !shown.released} onWritten={onWritten} onSettled={onSettled} />
    </li>
  );
}

type Opener = "accept" | "table" | "change";

interface OutcomeDecisionProps {
  sessionId: string;
  outcome: Outcome | null;
  /** Ended and not released: an outcome can be set or changed. */
  decidable: boolean;
  onWritten: (set: OutcomeSet) => void;
  onSettled: () => void;
}

/** Accept and Table (or "Change to …" once decided), each asking first inline; a refusal in the server's words. */
function OutcomeDecision({ sessionId, outcome, decidable, onWritten, onSettled }: OutcomeDecisionProps) {
  const [confirming, setConfirming] = useState<Outcome | null>(null);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const openers: Record<Opener, React.RefObject<HTMLButtonElement | null>> = { accept: useRef(null), table: useRef(null), change: useRef(null) };
  /** The button that opened the confirmation, focused again on Cancel. */
  const opener = useRef<Opener | null>(null);
  const restoreFocus = useRef(false);

  useEffect(() => {
    if (confirming !== null) {
      confirmRef.current?.focus();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      if (opener.current !== null) openers[opener.current].current?.focus();
    }
    // `openers` holds stable refs; only the confirmation opening or closing moves focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirming]);

  function ask(next: Outcome, from: Opener) {
    opener.current = from;
    setConfirming(next);
  }

  function cancel() {
    restoreFocus.current = true;
    setConfirming(null);
  }

  async function setOutcome(next: Outcome) {
    setPending(true);
    setRefusal(null);
    try {
      onWritten(await trpc.hangarSessionOutcome.mutate({ id: sessionId, outcome: next }));
      setConfirming(null);
    } catch (err) {
      setRefusal(messageOf(err, "Could not set the session's outcome."));
      setConfirming(null);
    } finally {
      setPending(false);
    }
    onSettled();
  }

  return (
    <>
      {decidable && confirming === null && outcome === null && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button ref={openers.accept} type="button" disabled={pending} onClick={() => ask("accepted", "accept")} className={`${BUTTON} bg-accent text-ground hover:bg-accent/90`}>
            Accept
          </button>
          <button ref={openers.table} type="button" disabled={pending} onClick={() => ask("tabled", "table")} className={`${BUTTON} border border-hairline text-fg hover:bg-surface`}>
            Table
          </button>
        </div>
      )}
      {decidable && confirming === null && outcome !== null && (
        <button
          ref={openers.change}
          type="button"
          disabled={pending}
          onClick={() => ask(outcome === "accepted" ? "tabled" : "accepted", "change")}
          className="mt-1 inline-flex min-h-11 items-center rounded text-sm text-accent hover:underline focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-60 sm:min-h-0"
        >
          Change to {outcome === "accepted" ? "tabled" : "accepted"}
        </button>
      )}
      {decidable && confirming !== null && (
        <div role="group" aria-label={CONFIRM[confirming].group} className="mt-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2">
          <p className="text-amber-200">{CONFIRM[confirming].warning}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button ref={confirmRef} type="button" disabled={pending} onClick={() => void setOutcome(confirming)} className={`${BUTTON} ${CONFIRM[confirming].tone}`}>
              {CONFIRM[confirming].label}
            </button>
            <button type="button" disabled={pending} onClick={cancel} className={`${BUTTON} text-fg-muted hover:text-fg`}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {refusal !== null && (
        <p role="alert" className="mt-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-red-300">
          {refusal}
        </p>
      )}
    </>
  );
}

/** The one line a queued session waits on: the server's text, with an offline time read in the browser's zone. */
function waitingLine(waiting: Waiting, now: Date): string {
  if (waiting.kind === "offline" && waiting.since !== null) {
    const since = new Date(waiting.since);
    if (!Number.isNaN(since.getTime())) return `Waiting: hangar is offline since ${formatInstant(since, now)}.`;
  }
  return waiting.text;
}

interface WaitingNoteProps {
  waiting: Waiting;
  workItemId: string;
  onSettled: () => void;
}

/** Why a queued session waits; on a disk full of undecided sessions, those sessions, none a dead end. */
function WaitingNote({ waiting, workItemId, onSettled }: WaitingNoteProps) {
  const leadId = useId();
  const tone = waiting.kind === "next" ? "text-fg-muted" : "text-amber-200";
  return (
    <div className="mt-1">
      <p data-session-waiting={waiting.kind} className={`break-words ${tone}`}>
        {waitingLine(waiting, new Date())}
      </p>
      {waiting.kind === "disk_awaiting_review" && (
        <>
          <p id={leadId} className="mt-1 text-fg">
            Decide these to free disk:
          </p>
          <ul aria-labelledby={leadId} className="mt-0.5 space-y-1">
            {waiting.sessions.map((s) => (
              <AwaitingItem key={s.id} session={s} workItemId={workItemId} onSettled={onSettled} />
            ))}
          </ul>
          {waiting.total > waiting.sessions.length && (
            <p className="mt-0.5 text-fg-muted">and {waiting.total - waiting.sessions.length} more; they're listed here as you decide these.</p>
          )}
        </>
      )}
    </div>
  );
}

interface AwaitingItemProps {
  session: AwaitingSession;
  workItemId: string;
  onSettled: () => void;
}

function AwaitingItem({ session, workItemId, onSettled }: AwaitingItemProps) {
  /** The outcome set here, shown until the re-read drops the session from the list. */
  const [decided, setDecided] = useState<OutcomeSet | null>(null);
  const held = session.diskAllocatedBytes === undefined ? null : <span className="text-fg-muted"> · {formatDiskBytes(session.diskAllocatedBytes)} held</span>;
  const { workItem } = session;

  if (workItem !== null && workItem.id === workItemId) {
    return (
      <li data-awaiting-session={session.id} className="break-words text-fg">
        <span className="font-mono text-[12px]">{workItem.externalId}</span> {workItem.title} <span className="text-fg-muted">(this item; decide it below)</span>
        {held}
      </li>
    );
  }
  if (workItem !== null && workItem.project !== null) {
    return (
      <li data-awaiting-session={session.id} className="break-words">
        <RouteLink route={awaitingWorkItemRoute({ externalId: workItem.externalId, project: workItem.project })}>
          <span className="font-mono text-[12px]">{workItem.externalId}</span> {workItem.title}
        </RouteLink>
        {held}
      </li>
    );
  }
  const name =
    workItem === null ? (
      <>
        Session <span className="font-mono text-[12px]">{session.id.slice(0, 8)}</span>
        {session.claimedBy === null ? "" : ` on ${session.claimedBy}`} <span className="text-fg-muted">(its work item is gone)</span>
      </>
    ) : (
      <>
        <span className="font-mono text-[12px]">{workItem.externalId}</span> {workItem.title} <span className="text-fg-muted">(no board project)</span>
      </>
    );
  return (
    <li data-awaiting-session={session.id} className="break-words text-fg">
      {name}
      {held}
      <OutcomeDecision sessionId={session.id} outcome={decided?.outcome ?? null} decidable={!(decided?.released ?? false)} onWritten={setDecided} onSettled={onSettled} />
    </li>
  );
}

/** An in-app link: a plain left click navigates in place; a modified click (new tab, new window) is the browser's. */
function RouteLink({ route, children }: { route: Route; children: ReactNode }) {
  return (
    <ShellLink route={route} className="inline-flex min-h-11 items-center gap-1 rounded text-accent hover:underline focus:outline-none focus:ring-2 focus:ring-accent sm:min-h-0">
      {children}
    </ShellLink>
  );
}
