// Deadline escalation for inbox items (inbox-deadline-escalation).
//
// An item's stored `priority` is the ingest agent's judgment at write time.
// It goes stale between runs, and the agent's own rules topped a dated item
// out at P1, so a customer's "send questions before the 12/8 call" sat at
// P1 among ~17 others until the call passed (12/3 → 12/8). This
// module computes the priority the queue shows from the item's `due` date
// and today's date, so an item climbs as its deadline arrives whether or not
// an ingest runs. Pure: the caller passes today's date.
//
// `due` is the last acceptable day to act (YYYY-MM-DD, the person's zone).
// `due_kind` says whose deadline it is:
//   - `hard`: someone outside the team asked for it by a date, or it has to
//     happen before a meeting or event. Missing it costs something.
//   - `soft` (the default): an internal due date, an Asana date, a nudge.
//
// A missed hard deadline stays P0 until the item is closed; nothing decays.
// The escalation only ever raises an item (lowers the number), with one
// deliberate exception: a Fathom "Track or ignore" batch is triage of a
// meeting's recap, not a decision anyone is waiting on, so it never shows
// above P2 unless it carries a hard deadline.

export const INBOX_DUE_KINDS = ["hard", "soft"] as const;
export type InboxDueKind = (typeof INBOX_DUE_KINDS)[number];

export const INBOX_DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The lowest priority (highest number) a Fathom batch shows at, absent a hard deadline. */
export const BATCH_PRIORITY_FLOOR = 2;

export type InboxEscalation =
  | "hard_due_soon" // hard deadline today or tomorrow, or passed → P0
  | "hard_due_near" // hard deadline within 3 days → at most P1
  | "soft_due" // soft deadline today or passed → at most P1
  | "soft_due_near" // soft deadline within 2 days → at most P2
  | "batch_floor"; // a Fathom batch held down to P2

export interface InboxPriorityInput {
  priority: number;
  due: string | null;
  dueKind: InboxDueKind | null;
  externalId: string;
}

export interface InboxPriority {
  priority: number;
  /** Why `priority` differs from the stored one; null when it doesn't. */
  escalation: InboxEscalation | null;
}

/** Whole days from `today` to `due` (negative when past). Both YYYY-MM-DD. */
export function daysUntil(due: string, today: string): number {
  return Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** A Fathom batch (`fathom:<recordingId>`); its candidates carry `#<n>`. */
export function isFathomBatch(externalId: string): boolean {
  return externalId.startsWith("fathom:") && !externalId.includes("#");
}

/** The priority the queue shows for an item on `today` (module header). */
export function effectiveInboxPriority(item: InboxPriorityInput, today: string): InboxPriority {
  let priority = item.priority;
  let escalation: InboxEscalation | null = null;
  const raise = (to: number, why: InboxEscalation): void => {
    if (to < priority) {
      priority = to;
      escalation = why;
    }
  };

  const hard = item.dueKind === "hard";
  if (isFathomBatch(item.externalId) && !hard) {
    // Recap triage: held at P2, and a soft date doesn't lift it (module header).
    if (priority < BATCH_PRIORITY_FLOOR) return { priority: BATCH_PRIORITY_FLOOR, escalation: "batch_floor" };
    return { priority, escalation };
  }

  if (item.due !== null && INBOX_DUE_RE.test(item.due)) {
    const days = daysUntil(item.due, today);
    if (hard) {
      if (days <= 1) raise(0, "hard_due_soon");
      else if (days <= 3) raise(1, "hard_due_near");
    } else {
      if (days <= 0) raise(1, "soft_due");
      else if (days <= 2) raise(2, "soft_due_near");
    }
  }
  return { priority, escalation };
}

/** Today's date in this process's time zone (the person's machine), YYYY-MM-DD. */
export function localToday(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
