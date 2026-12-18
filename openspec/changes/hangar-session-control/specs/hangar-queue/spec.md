## ADDED Requirements

### Requirement: An open session can be messaged

A `queued`, `claimed`, or `running` session SHALL accept a note: a message of kind `note` on its stream with body `{ text, from, text_for_agent }`, where `text` is 1–4000 characters, `from` is a short human-readable name of the sender, and `text_for_agent` is `[hangar message from <from>] <text>`. A `stopped` or `failed` session SHALL refuse it, and nothing SHALL be written. A note SHALL NOT change the session node.

#### Scenario: A note to a running session

- **WHEN** a driver sends "Aim for day 120" to running session S
- **THEN** S's worker reads a `note` message whose `text_for_agent` is `[hangar message from <driver>] Aim for day 120`, and S's state and revisions are unchanged

#### Scenario: A note to an ended session

- **WHEN** a driver sends a note to stopped session S
- **THEN** it is refused naming the state, and S's stream is unchanged

### Requirement: A session can be cancelled

A cancel SHALL be requested with a reason of 1–500 characters. What it does SHALL depend on the session's state, decided in one transaction under the session's row lock:

- `queued`: the session SHALL end at once as `failed` with `failure_reason` `cancelled by <who>: <reason>`, carrying the cancel request fields. Because it never held a disk, it SHALL be released without a person's accept or table: its outcome SHALL be set to `tabled`, attributed to the caller, with no disk path, so it is never awaiting review and holds nothing for hangar to delete. It SHALL NOT be claimable afterwards.
- `claimed` or `running`: the session's state SHALL NOT change. It SHALL record `cancel_requested_at` (Breakdown's clock), `cancel_requested_by`, and `cancel_reason`, and append one message of kind `cancel` with body `{ reason, from, text }`. The first request SHALL win: a repeat SHALL return the recorded request and write no revision, run, or message.
- `stopped` or `failed`: refused, nothing written, unless a cancel was already requested for it, in which case the recorded request is returned.

Every cancel that writes SHALL be a revision of the session attributed to the caller. Hangar SHALL be the only party that ends a claimed or running session. A claimed session whose cancel was requested SHALL NOT rejoin the queue when hangar requeues it: it SHALL end as a cancelled queued session does.

#### Scenario: Cancelling a queued duplicate

- **WHEN** a driver cancels queued session S with reason "duplicate"
- **THEN** S is `failed` with failure reason "cancelled by <driver>: duplicate", S reads `released`, S is not listed as awaiting review, and a claim finds nothing

#### Scenario: Cancel racing a claim

- **WHEN** a cancel and a claim of queued session S run at the same time
- **THEN** either the claim wins and the cancel records a request on the claimed session, or the cancel wins and the claim takes nothing; S is never both claimed and failed

#### Scenario: Cancelling a running session

- **WHEN** a driver cancels running session S
- **THEN** S stays `running` with `cancel_requested_at` and `cancel_reason` set, S's stream gains a `cancel` message, and hangar's next `GET /hangar/v1/sessions` shows both fields

#### Scenario: Repeating a cancel

- **WHEN** a driver cancels running session S a second time with a different reason
- **THEN** the first request is returned unchanged, and S gains no revision and no message

#### Scenario: Cancelling an ended session

- **WHEN** a driver cancels stopped session S that was never cancelled
- **THEN** it is refused naming the state, and S is unchanged

### Requirement: The session object carries the cancel request

Every REST response that carries a session SHALL include `cancel_requested_at` (an ISO time) and `cancel_reason` (text), each `null` when no cancel was requested. A hangar `PATCH` SHALL leave them unchanged.

#### Scenario: Hangar reads the request

- **WHEN** hangar lists its claimed and running sessions after a cancel was requested for one
- **THEN** that session shows both fields, and the others show `null`
