## Why

Once a hangar session is running, nobody can give it new context or stop it. Hangar session 694ee6fd (Codex, headless) kept growing islands to day 360 after a shorter run was wanted, and a duplicate queued session (b517efad) could not be dequeued. Message and cancel go through Breakdown, which is always on (the Jetson) and already holds the session registry, the message stream, and the tokens. This is bead bd-d38.21. Hangar's own side (worker hooks, service check-in handling) is in cazzer/hangar and follows this contract.

## What Changes

- **`brain_hangar_message`** (`session_id`, `text` 1–4000 characters): appends a `note` message to the stream of a `queued`, `claimed`, or `running` session. Refused for an ended session.
- **`brain_hangar_cancel`** (`session_id`, `reason` 1–500 characters):
  - `queued`: ends the session at once, `failed` with `failure_reason` `cancelled by <who>: <reason>`, and released without anyone's accept or table.
  - `claimed` / `running`: records `cancel_requested_at`, `cancel_requested_by`, `cancel_reason` (first request wins, repeats are idempotent) and appends a `cancel` message. The state is unchanged; hangar ends the session.
  - Refused for an ended session, unless a cancel was already requested (then it answers with the request).
- **Message kinds** on `GET /hangar/v1/messages`: `note` (`{ text, from, text_for_agent }`) and `cancel` (`{ reason, from, text }`). Clients ignore kinds they don't know, so old workers are unaffected.
- **Session object** (every response that carries one) gains `cancel_requested_at` and `cancel_reason`, `null` when unset. `brain_hangar_sessions` also shows `cancelRequestedBy`.
- Both tools are refused to session tokens and in read-only mode, and neither is listed there.
- `docs/hangar-api.md` and the README document all of it. No new endpoint.

Out of scope:
- The board UI (no Cancel or message buttons).
- Anything in cazzer/hangar: worker hooks, the service's cancel handling, SSH fail-fast.
- Breakdown ending a claimed or running session itself. Hangar holds the container and the disk, so it ends them and reports.

Rejected alternatives:
- **Cancel by moving a claimed or running session to `stopped` or `failed` in Breakdown.** The worker would still be running with a dead token and the container and disk would be orphaned; hangar must stop it and save its work first.
- **A new `cancelled` state.** The state machine, hangar's reconcile, and every client's state switch would change for what one nullable field says.
- **Leaving a cancelled queued session without an outcome.** It would sit in the board's "ended, no outcome" place as if a person still had to release a disk it never had.

## Capabilities

### New Capabilities
<!-- none -->

### Modified Capabilities
- `hangar-queue`: sessions can be messaged and cancelled; the message stream gains two kinds; the session object gains the cancel request.
- `brain-mcp`: adds the message and cancel tools and their refusals.

## Impact

- **`packages/core/src/hangar.ts`:** `sendHangarNote`, `cancelHangarSession`, `senderName`; cancel fields in the session contract and `HangarSession`; a requeue of a cancel-requested session ends it instead of requeueing. `errors.ts`: `HangarSessionEndedError`.
- **`apps/web/server/hangar-api.ts`:** the session JSON gains the two fields.
- **`apps/mcp`:** the two tools, `SESSION_REFUSED_TOOLS`, the error text, the server instructions.
- **Docs:** `docs/hangar-api.md`, `README.md`.
- **Database:** no migration. Cancel state lives in session node metadata; messages are free-text `kind` rows in `hangar_messages`.
