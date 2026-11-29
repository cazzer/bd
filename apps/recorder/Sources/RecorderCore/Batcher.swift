// Delivery state (design.md decision 5), as a value type with the clock
// passed in so every rule is testable without timers or a network:
//   - newer text for a segment overwrites older unsent text;
//   - a final is never overwritten by a later partial, whether the final
//     is still pending, in flight, or already delivered;
//   - one batch in flight at a time, which keeps batches in order;
//   - a retryable failure puts the batch back (under anything newer) and
//     backs off 1 s, 2 s, 4 s … capped at 30 s;
//   - a rejected batch (400/413: retrying can never succeed) is dropped;
//   - an unauthorized one (401/403) is kept and retried like a retryable
//     failure, and `needsToken` stays set until a delivery succeeds
//     (recorder-token-auth).
// The meeting rides along with every batch; `meetingChanged` forces a
// batch with no utterances (start, stop).

import Foundation

public struct PendingUtterance: Sendable, Equatable {
    public var key: String
    public var stream: AudioStream
    public var text: String
    public var occurredAt: Date
    public var endedAt: Date
    public var final: Bool
    /// The contract's `speaker`: `me` on the mic; `speaker-<n>` or `others` on system audio.
    public var speaker: String
    /// Words the engine scored low, finals only (transcript-word-confidence).
    public var uncertain: [UncertainWord]

    public init(key: String, stream: AudioStream, text: String, occurredAt: Date, endedAt: Date, final: Bool, speaker: String? = nil, uncertain: [UncertainWord] = []) {
        self.key = key
        self.uncertain = uncertain
        self.stream = stream
        self.speaker = speaker ?? stream.speaker
        self.text = text
        self.occurredAt = occurredAt
        self.endedAt = endedAt
        self.final = final
    }
}

public enum DeliveryOutcome: Sendable, Equatable {
    case delivered
    /// The server refused the batch itself; resending it cannot succeed.
    case rejected(String)
    /// Network error, 5xx, or a server without the route yet; try again later.
    case retryable(String)
    /// 401/403: the server wants a token. Kept and retried; shown as "needs a token".
    case unauthorized(String)
}

public struct Batcher: Sendable {
    public static let maxBackoff: TimeInterval = 30

    private var pending: [String: PendingUtterance] = [:]
    private var order: [String] = []
    private var deliveredFinals: Set<String> = []
    private var inFlight: [PendingUtterance]?
    private var meetingChanged = false
    private var inFlightCarriesMeeting = false
    public private(set) var consecutiveFailures = 0
    public private(set) var nextAttemptAt: Date?
    public private(set) var lastProblem: String?
    /// The last failure was a 401/403 and nothing has been delivered since.
    public private(set) var needsToken = false

    public init() {}

    public var isIdle: Bool { pending.isEmpty && inFlight == nil && !meetingChanged }
    public var pendingCount: Int { pending.count }

    public mutating func submit(_ u: PendingUtterance) {
        if !u.final {
            if deliveredFinals.contains(u.key) { return }
            if pending[u.key]?.final == true { return }
            if inFlight?.contains(where: { $0.key == u.key && $0.final }) == true { return }
        }
        if pending[u.key] == nil { order.append(u.key) }
        pending[u.key] = u
    }

    public mutating func markMeetingChanged() {
        meetingChanged = true
    }

    /// The next batch to send, or nil when nothing is due. Moves it in flight.
    public mutating func takeBatch(now: Date) -> [PendingUtterance]? {
        guard inFlight == nil else { return nil }
        if let at = nextAttemptAt, now < at { return nil }
        guard !pending.isEmpty || meetingChanged else { return nil }
        let batch = order.compactMap { pending[$0] }
        pending = [:]
        order = []
        inFlight = batch
        inFlightCarriesMeeting = meetingChanged
        meetingChanged = false
        return batch
    }

    public mutating func complete(_ outcome: DeliveryOutcome, now: Date) {
        guard let batch = inFlight else { return }
        inFlight = nil
        switch outcome {
        case .delivered:
            for u in batch where u.final { deliveredFinals.insert(u.key) }
            consecutiveFailures = 0
            nextAttemptAt = nil
            lastProblem = nil
            needsToken = false
        case .rejected(let why):
            consecutiveFailures = 0
            nextAttemptAt = nil
            lastProblem = "batch rejected: \(why)"
        case .retryable(let why), .unauthorized(let why):
            if case .unauthorized = outcome { needsToken = true }
            var merged: [String: PendingUtterance] = [:]
            var mergedOrder: [String] = []
            for u in batch {
                merged[u.key] = u
                mergedOrder.append(u.key)
            }
            for key in order {
                guard let newer = pending[key] else { continue }
                if let older = merged[key], older.final, !newer.final { continue }
                if merged[key] == nil { mergedOrder.append(key) }
                merged[key] = newer
            }
            pending = merged
            order = mergedOrder
            if inFlightCarriesMeeting { meetingChanged = true }
            consecutiveFailures += 1
            nextAttemptAt = now.addingTimeInterval(Self.backoff(afterFailures: consecutiveFailures))
            lastProblem = why
        }
        inFlightCarriesMeeting = false
    }

    /// 1 s after the first failure, doubling, capped at 30 s.
    public static func backoff(afterFailures n: Int) -> TimeInterval {
        guard n > 0 else { return 0 }
        return min(maxBackoff, pow(2, Double(n - 1)))
    }
}
