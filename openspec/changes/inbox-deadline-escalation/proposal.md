## Why

A customer's dated ask sat unnoticed in the inbox until the meeting it was for had passed.

On 12/3, a partner sent a pack of material and asked us to "review the pack in advance and share any initial questions" before a Tue 12/8 10am call. The inbox item was written that afternoon with `due: 2026-12-07` and priority 1, and it stayed P1 through 12/8, one of about 17 P1s, 6 of them Fathom "Track or ignore" batches. We sent nothing before the call.

Four things let it hide:
1. **Stored priority caps a deadline at P1.** The ingest rules raise a due item to 1, and to 0 only when "someone is blocked", which an outside "before the call" ask never reads as. So a hard external deadline ranked the same as an overdue internal Asana chore.
2. **Priority is stored, not computed.** It moves only when an ingest re-ranks it. Between runs, or when a run skips the step, nothing climbs.
3. **The date wasn't visible.** The list shows source, P badge, and age. `due` was in metadata but outside the contract and never served, so the deadline lived only in the item's Context.
4. **Recap triage diluted P1.** Fathom batches were stored at P1 with soft dates.

The draft also led with a colleague's internal ask ("take point") and filed the outside ask (send questions before the call) as an "Optional add". That part is agent judgment, fixed in the ingest skill.

## What Changes

- **`due` and `due_kind` join the inbox contract.** `due` is a `YYYY-MM-DD` date and `due_kind` is `hard` or `soft`, validated at every writer and served on every item. `hard` means someone outside the team asked by a date, or the action has to precede a meeting or event. Unset reads as `soft`.
- **The queue read computes the priority it shows** from the stored priority, `due`, `due_kind`, and today's date (`packages/core/src/inbox-deadline.ts`). It never lowers an item except a Fathom batch:
  - hard, due today, tomorrow, or past: P0
  - hard, due within 3 days: at most P1
  - soft, due today or past: at most P1
  - soft, due within 2 days: at most P2
  - a Fathom batch without a hard due: held at P2, and a soft date doesn't lift it
  The item also carries `storedPriority` and `escalation`, the reason the two differ.
- **The list row shows a due chip** ("due tomorrow", "overdue since Mon 12/7"), red when today, tomorrow, or past, marked when hard. The P badge's tooltip says why an item was raised.
- **The ingest skill:**
  - sets `due_kind` with every `due`, and backfills it in step 5b
  - ends a dated item's title with its deadline
  - makes an outside dated ask the item's primary action, never an "Optional add"
  - stores Fathom batches at P2–3, copying a hard-deadline `new_action`'s due onto its batch

## Impact

- `packages/core/src/inbox-deadline.ts` (new), `inbox.ts` (contract and `listInbox`), `index.ts`
- `apps/web/src/lib/inboxRows.ts` (`dueChip`), `InboxView.tsx` (row chip, badge tooltip)
- `.claude/skills/inbox-ingest/SKILL.md`
- No migration and no model call. Escalation is pure code on read.
