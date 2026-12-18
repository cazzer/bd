## Context

See proposal.md. The hangar queue already has the session node contract (`normalizeHangarSessionMetadata`), a message stream per session (`hangar_messages`, read by the worker's session token), the outcome and release model (hangar-release), and MCP tools that write through `ctx.actor()`.

## Decisions

### 1. Cancel state is three metadata keys, not a state

`cancel_requested_at` (the database's `now()`), `cancel_requested_by` (the caller's actor), `cancel_reason`. They are part of the session contract (text caps, instant rules) and carried through every hangar `PATCH` untouched. The state machine does not change: hangar already ends sessions with `stopped` or `failed`; it now has a reason to.

### 2. One locked decision per call

`cancelHangarSession` reads the row `FOR UPDATE` inside the transaction and decides there: the unlocked read before it only avoids opening an ingest run for a refusal or a repeat. A claim takes the row with `FOR UPDATE SKIP LOCKED`, so:
- claim first: the cancel waits for the lock, sees `claimed`, and records a request (and appends the message in the same transaction);
- cancel first: the claim skips the row (locked) or no longer matches it (`failed`), and returns nothing.

Either way the session is never both claimed and failed.

### 3. A cancelled queued session is released by construction

`released` is "outcome set and no `disk_path`" (hangar-release). A queued session has no disk path, so the cancel writes `failed` plus the outcome `tabled` (`outcome_by` the caller, `outcome_at` the same instant). Then:
- it is not "awaiting review" (that needs a disk path and no outcome);
- it is not releasable (needs a disk path);
- the board shows an ended, released session, with no Accept or Table to wait for;
- hangar finds nothing to delete.

This is the one outcome Breakdown sets without a person, so the invariant is stated narrowly: it applies only to a session that held nothing. `setHangarSessionOutcome` and the human-only paths are unchanged. The alternative, widening `released` to also mean "failed with a cancel and no disk", would have changed a computed field every client reads.

### 4. A requested cancel is never undone by a requeue

Hangar may requeue a `claimed` session (it could not start it, or the claimer disconnected) after a cancel was requested. Requeueing would put a cancelled session back in line, so `requeueSession` ends it the way a queued cancel does, and the response says `failed`. Hangar's contract says to report `failed` itself on seeing the request; this only closes the gap when it could not. The revision's actor is hangar (it made the write), while `outcome_by` and `cancel_requested_by` name the canceller; `outcome_at` is the database's clock, like every session instant.

### 5. Idempotence and the ended refusal

A cancel on a session that already has `cancel_requested_at` answers with the stored request and writes nothing (no revision, run, or message), whatever the session's state now. That makes a retry after a lost answer safe, including after hangar has ended the session. A cancel on an ended session with no request is refused: there is nothing to cancel.

### 6. Notes are messages only

A note writes no node revision: messages are delivery, not knowledge, and the sender is in the message's `from`. The note's transaction takes the session row `FOR SHARE`, so it cannot interleave with the end of the session (an ended session is refused). A `queued` session takes notes too: the worker reads the stream from the start, so it sees them when it begins.

### 7. `from`

`from` is a short name: the token client's name when the session came in with a token (`<client> via <software> <version>` → `<client>`), else the MCP client's name without its version, `human` when unknown, cut to 80 characters. `text_for_agent` is `[hangar message from <from>] <text>` and the cancel's `text` is `[hangar cancel from <from>] <reason>`, so a worker can pass either to an agent verbatim. A text of several lines has every line after the first indented with `  | ` (any line break: CRLF, CR, NEL, LS, PS), so a sender cannot forge a `[hangar message from <someone else>]` line; `text` and `reason` themselves stay raw.

### 8. Tool argument names

The two tools take `session_id` (snake_case), as the cross-repo contract fixes, where the existing hangar tools take camelCase ids. Their outputs follow the existing tools' camelCase.
