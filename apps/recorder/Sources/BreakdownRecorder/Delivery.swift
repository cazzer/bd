// Getting utterances to the brain (design.md decision 5): an HTTP client
// for POST /ingest/recorder and an actor that drives RecorderCore's
// Batcher on a 0.5 s tick, one request in flight at a time.

import Foundation
import RecorderCore

struct IngestClient: Sendable {
    static let defaultURL = URL(string: "http://127.0.0.1:5320/ingest/recorder")!
    let url: URL

    func send(_ body: Data) async -> DeliveryOutcome {
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let message = String(data: data.prefix(300), encoding: .utf8) ?? ""
            switch code {
            case 200: return .delivered
            case 400, 413: return .rejected("HTTP \(code): \(message)")
            case 404: return .retryable("the brain server has no /ingest/recorder yet; restart it (pnpm mcp:service)")
            default: return .retryable("HTTP \(code): \(message)")
            }
        } catch {
            return .retryable("brain server unreachable at \(url.host() ?? "?"):\(url.port ?? 0) (\(error.localizedDescription))")
        }
    }
}

struct DeliveryStatus: Sendable, Equatable {
    var delivered = 0
    var pending = 0
    var problem: String?
}

actor Deliverer {
    private var batcher = Batcher()
    private(set) var meeting: MeetingState
    private let client: IngestClient
    private let onStatus: @Sendable (DeliveryStatus) -> Void
    private var onDelivered: (@Sendable ([PendingUtterance], Date) -> Void)?
    private var status = DeliveryStatus()
    private var loop: Task<Void, Never>?

    init(meeting: MeetingState, client: IngestClient, onStatus: @escaping @Sendable (DeliveryStatus) -> Void = { _ in }) {
        self.meeting = meeting
        self.client = client
        self.onStatus = onStatus
    }

    func start() {
        batcher.markMeetingChanged()
        loop = Task {
            while !Task.isCancelled {
                await self.tick()
                try? await Task.sleep(for: .milliseconds(500))
            }
        }
    }

    /// Called with every batch the brain accepted and the moment it did (file replay's latency report).
    func setOnDelivered(_ handler: @escaping @Sendable ([PendingUtterance], Date) -> Void) {
        onDelivered = handler
    }

    func submit(_ utterance: PendingUtterance) {
        batcher.submit(utterance)
    }

    func end(at date: Date) {
        meeting.status = .ended
        meeting.endedAt = date
        batcher.markMeetingChanged()
    }

    /// Sends until nothing is pending or `timeout` passes; true when everything was delivered.
    func drain(timeout: TimeInterval) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !batcher.isIdle && Date() < deadline {
            await tick()
            try? await Task.sleep(for: .milliseconds(200))
        }
        loop?.cancel()
        return batcher.isIdle
    }

    func currentStatus() -> DeliveryStatus { status }

    private func tick() async {
        guard let batch = batcher.takeBatch(now: Date()) else { return }
        let outcome: DeliveryOutcome
        do {
            outcome = await client.send(try IngestPayload.encode(meeting: meeting, utterances: batch))
        } catch {
            outcome = .rejected("could not encode batch: \(error.localizedDescription)")
        }
        batcher.complete(outcome, now: Date())
        if outcome == .delivered {
            status.delivered += batch.filter(\.final).count
            onDelivered?(batch, Date())
        }
        status.pending = batcher.pendingCount
        status.problem = batcher.lastProblem
        onStatus(status)
    }
}
