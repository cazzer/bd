// The JSON body POSTed to /ingest/recorder. Keys mirror the node
// metadata (packages/core/src/meetings.ts, `RecorderBatch`), so nothing
// is renamed between Swift and the store. Times are ISO-8601 UTC with
// milliseconds and a `Z`, which the server's event-time contract accepts.

import Foundation

public struct MeetingState: Sendable, Equatable {
    public let id: UUID
    public var title: String
    public var mode: MeetingMode
    public var status: MeetingStatus
    public var startedAt: Date
    public var endedAt: Date?

    public init(id: UUID = UUID(), title: String, mode: MeetingMode, status: MeetingStatus = .recording, startedAt: Date, endedAt: Date? = nil) {
        self.id = id
        self.title = title
        self.mode = mode
        self.status = status
        self.startedAt = startedAt
        self.endedAt = endedAt
    }
}

public enum IngestPayload {
    public static func encode(meeting: MeetingState, utterances: [PendingUtterance]) throws -> Data {
        var meetingObject: [String: Any] = [
            "id": meeting.id.uuidString.lowercased(),
            "title": meeting.title,
            "mode": meeting.mode.rawValue,
            "status": meeting.status.rawValue,
            "occurred_at": timestamp(meeting.startedAt),
        ]
        if let ended = meeting.endedAt { meetingObject["ended_at"] = timestamp(ended) }
        let utteranceObjects: [[String: Any]] = utterances.map { u in
            [
                "key": u.key,
                "speaker": u.stream.speaker,
                "stream": u.stream.rawValue,
                "text": u.text,
                "occurred_at": timestamp(u.occurredAt),
                "ended_at": timestamp(u.endedAt),
                "final": u.final,
            ]
        }
        return try JSONSerialization.data(withJSONObject: ["meeting": meetingObject, "utterances": utteranceObjects], options: [.sortedKeys])
    }

    public static func timestamp(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true, timeZone: TimeZone(identifier: "UTC")!))
    }
}
