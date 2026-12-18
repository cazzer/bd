## ADDED Requirements

### Requirement: Hangar message and cancel tools

The server SHALL expose two write tools. `brain_hangar_message` SHALL take `session_id` and `text` (1–4000 characters) and append a note to the session's stream, returning the message id and the session's state. `brain_hangar_cancel` SHALL take `session_id` and `reason` (1–500 characters) and cancel the session as the hangar-queue capability defines, returning whether the session ended or the request was recorded or already existed, the session's state, and the request. Both SHALL attribute the write to the calling client. A session-bound token SHALL NOT see or run either, and read-only mode SHALL NOT list or run either. The session listing and status tools SHALL show a session's cancel request when it has one.

#### Scenario: Message through MCP

- **WHEN** an agent calls `brain_hangar_message` for running session S
- **THEN** S's stream gains a `note` from that client, and the answer names the message id and S's state

#### Scenario: A worker cannot steer

- **WHEN** a session's own token calls `brain_hangar_cancel` or `brain_hangar_message`
- **THEN** the tool is neither listed nor run, and nothing is written

#### Scenario: Read-only

- **WHEN** the server is read-only and a client calls either tool anyway
- **THEN** it is refused as read-only, and nothing is written
