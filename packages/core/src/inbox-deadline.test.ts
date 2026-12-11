import { describe, expect, it } from "vitest";
import { daysUntil, effectiveInboxPriority, isFathomBatch, localToday } from "./inbox-deadline.js";

const item = (over: Partial<Parameters<typeof effectiveInboxPriority>[0]> = {}) => ({ priority: 2, due: null, dueKind: null, externalId: "gmail:thread/1", ...over });

describe("effectiveInboxPriority (inbox-deadline-escalation)", () => {
  // The miss this exists for: a partner asked on 12/3 for
  // questions before the 12/8 10am connect; the item was stored P1, due 12/7, and stayed P1
  // among ~17 others until the call passed. As a hard deadline it shows P0 from 12/6 on.
  const missed = item({ priority: 1, due: "2026-12-07", dueKind: "hard", externalId: "gmail:thread/2" });

  it.each([
    ["2026-12-03", 1, null],
    ["2026-12-05", 1, null],
    ["2026-12-06", 0, "hard_due_soon"],
    ["2026-12-07", 0, "hard_due_soon"],
    ["2026-12-08", 0, "hard_due_soon"],
  ])("the missed partner item on %s shows P%i", (today, priority, escalation) => {
    expect(effectiveInboxPriority(missed, today)).toEqual({ priority, escalation });
  });

  it("a missed hard deadline stays P0 until the item is closed: it never decays", () => {
    expect(effectiveInboxPriority(missed, "2026-12-10")).toEqual({ priority: 0, escalation: "hard_due_soon" });
    expect(effectiveInboxPriority(missed, "2027-01-15")).toEqual({ priority: 0, escalation: "hard_due_soon" });
  });

  it("the same item stored P3 still climbs: P1 three days out, P0 the day before", () => {
    const low = { ...missed, priority: 3 };
    expect(effectiveInboxPriority(low, "2026-12-03").priority).toBe(3);
    expect(effectiveInboxPriority(low, "2026-12-04")).toEqual({ priority: 1, escalation: "hard_due_near" });
    expect(effectiveInboxPriority(low, "2026-12-06")).toEqual({ priority: 0, escalation: "hard_due_soon" });
  });

  it("a soft deadline tops out at P1 and never reaches P0", () => {
    const soft = item({ priority: 4, due: "2026-12-10" });
    expect(effectiveInboxPriority(soft, "2026-12-07").priority).toBe(4);
    expect(effectiveInboxPriority(soft, "2026-12-08")).toEqual({ priority: 2, escalation: "soft_due_near" });
    expect(effectiveInboxPriority(soft, "2026-12-10")).toEqual({ priority: 1, escalation: "soft_due" });
    expect(effectiveInboxPriority(soft, "2026-12-20")).toEqual({ priority: 1, escalation: "soft_due" });
  });

  it("never lowers an item, and an explicit soft kind reads like none", () => {
    expect(effectiveInboxPriority(item({ priority: 0, due: "2027-01-30", dueKind: "soft" }), "2026-12-07")).toEqual({ priority: 0, escalation: null });
    expect(effectiveInboxPriority(item({ priority: 1 }), "2026-12-07")).toEqual({ priority: 1, escalation: null });
  });

  it("holds a Fathom batch at P2, even with a soft date, unless its deadline is hard", () => {
    expect(effectiveInboxPriority(item({ priority: 1, externalId: "fathom:1000", due: "2026-12-03" }), "2026-12-09")).toEqual({ priority: 2, escalation: "batch_floor" });
    expect(effectiveInboxPriority(item({ priority: 3, externalId: "fathom:1000", due: "2026-12-03" }), "2026-12-09")).toEqual({ priority: 3, escalation: null });
    expect(effectiveInboxPriority(item({ priority: 2, externalId: "fathom:1000", due: "2026-12-10", dueKind: "hard" }), "2026-12-09")).toEqual({ priority: 0, escalation: "hard_due_soon" });
    // A candidate is not a batch.
    expect(effectiveInboxPriority(item({ priority: 1, externalId: "fathom:1000#2" }), "2026-12-09").priority).toBe(1);
  });

  it("counts days across a month boundary and tells batches from candidates", () => {
    expect(daysUntil("2027-01-01", "2026-12-31")).toBe(1);
    expect(daysUntil("2026-12-07", "2026-12-09")).toBe(-2);
    expect(isFathomBatch("fathom:1")).toBe(true);
    expect(isFathomBatch("fathom:1#1")).toBe(false);
    expect(isFathomBatch("gmail:thread/1")).toBe(false);
    expect(localToday(new Date(2026, 11, 9, 23, 59))).toBe("2026-12-09");
  });
});
