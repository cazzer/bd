# Tasks

## 1. Contract and escalation

- [x] 1.1 `inbox-deadline.ts`: `effectiveInboxPriority`, `isFathomBatch`, `daysUntil`, `localToday`
- [x] 1.2 `normalizeInboxItemMetadata` validates `due` and `due_kind`; `readInboxItemFields` serves them
- [x] 1.3 `listInbox` serves the escalated `priority`, plus `storedPriority` and `escalation`, with a `today` option for tests
- [x] 1.4 Tests: the missed partner item 12/3 to 12/8, soft cap, never lowers, batch floor, contract refusals, list read

## 2. Inbox list

- [x] 2.1 `dueChip` in `inboxRows.ts`, with tests
- [x] 2.2 Row chip and P badge tooltip in `InboxView.tsx`

## 3. Ingest skill

- [x] 3.1 `due_kind` rule, 5b backfill, and the queue's escalation table
- [x] 3.2 Deadline in the title; an outside dated ask is the primary action
- [x] 3.3 Fathom batches stored at P2–3; a hard-deadline `new_action` lends its due to the batch
- [ ] 3.4 Live: after the next ingest, every pending item with a `due` has a `due_kind`
