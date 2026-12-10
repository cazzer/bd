# Spec Delta

## Purpose

A dated ask climbs the inbox as its deadline arrives, whether or not an ingest runs. An outside deadline reaches the top before it is missed.

## ADDED Requirements

### Requirement: Inbox items carry a deadline and its kind

The inbox item contract SHALL accept `due` as a `YYYY-MM-DD` calendar date and `due_kind` as `hard` or `soft` (case-insensitive, stored lowercase). It SHALL drop blank values and refuse anything else, naming the item and the field. The queue read SHALL serve both on every item.

#### Scenario: A malformed due date is refused

- **WHEN** an agent writes an inbox item with `due: "12/7"`
- **THEN** the write is refused naming `due`

### Requirement: The queue shows a deadline-escalated priority

The queue read SHALL serve, as `priority`, the most urgent of the stored priority and the item's deadline on today's date in the person's zone:
- hard and due today, tomorrow, or past: 0
- hard and due within 3 days: 1
- soft or unset, and due today or past: 1
- soft or unset, and due within 2 days: 2

It SHALL serve the stored value as `storedPriority`, and the reason they differ as `escalation`.

#### Scenario: The missed partner item

- **GIVEN** an item stored at priority 1 with `due: 2026-12-07` and `due_kind: hard`
- **WHEN** the queue is read on 2026-12-05
- **THEN** it shows priority 1
- **WHEN** the queue is read on 2026-12-06
- **THEN** it shows priority 0 with escalation `hard_due_soon`

#### Scenario: A missed hard deadline does not decay

- **GIVEN** an item with `due_kind: hard` whose `due` passed weeks ago and is still pending
- **WHEN** the queue is read
- **THEN** it shows priority 0 with escalation `hard_due_soon`

#### Scenario: A soft date never reaches P0

- **WHEN** an item with a soft `due` ten days past is read
- **THEN** it shows priority 1 at most

### Requirement: Recap triage stays out of P1

A Fathom batch (external id `fathom:<recordingId>`, no `#`) without a hard `due` SHALL show at priority 2 or lower, whatever its stored priority or soft date.

#### Scenario: A stored-P1 batch

- **WHEN** a Fathom batch stored at priority 1 with a soft due date in the past is read
- **THEN** it shows priority 2 with escalation `batch_floor`

### Requirement: The list shows the deadline

Each inbox row with a `due` SHALL show it relative to today: "due today", "due tomorrow", "due <weekday> <m/d>", or "overdue since <weekday> <m/d>". It SHALL be emphasized when today, tomorrow, or past, and marked when the deadline is hard.

#### Scenario: A deadline tomorrow

- **WHEN** the list is shown on 2026-12-06 with an item whose hard `due` is 2026-12-07
- **THEN** its row shows "due tomorrow", emphasized and marked as an outside deadline
