// recorder-token-auth: token sources, the bearer header on ingest and the
// slice, and how a 401/403 is handled.
import Foundation
import Testing
@testable import RecorderCore

/// Records each request's Authorization header and answers with a fixed status.
actor HeaderLog {
    var headers: [String?] = []
    func add(_ h: String?) { headers.append(h) }
}

func answering(_ status: Int, body: String = "{}", log: HeaderLog) -> IngestClient.Fetch {
    { request in
        await log.add(request.value(forHTTPHeaderField: "Authorization"))
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

@Suite struct RecorderAuthTests {
    @Test func tokenSourcesInOrderAndBlankIsUnset() {
        let settings = RecorderSettings(token: "from-file")
        #expect(RecorderAuth.token(arguments: ["app", "--token", "arg"], environment: ["BREAKDOWN_TOKEN": "env"], settings: settings) == "arg")
        #expect(RecorderAuth.token(arguments: ["app"], environment: ["BREAKDOWN_TOKEN": "env"], settings: settings) == "env")
        #expect(RecorderAuth.token(arguments: ["app"], environment: [:], settings: settings) == "from-file")
        #expect(RecorderAuth.token(arguments: ["app", "--token", "  "], environment: ["BREAKDOWN_TOKEN": ""], settings: settings) == "from-file")
        #expect(RecorderAuth.token(arguments: ["app", "--token"], environment: [:], settings: RecorderSettings()) == nil)
        #expect(RecorderSettings.decode(Data(#"{"token": " abc "}"#.utf8)).token == " abc ")
        #expect(RecorderAuth.token(arguments: [], environment: [:], settings: RecorderSettings.decode(Data(#"{"token": " abc "}"#.utf8))) == "abc")
    }

    @Test func ingestSendsTheBearerHeaderOnlyWithAToken() async {
        let log = HeaderLog()
        let url = URL(string: "http://brain.example:5320/ingest/recorder")!
        #expect(await IngestClient(url: url, token: "abc", fetch: answering(200, log: log)).send(Data()) == .delivered)
        #expect(await IngestClient(url: url, token: nil, fetch: answering(200, log: log)).send(Data()) == .delivered)
        #expect(await log.headers == ["Bearer abc", nil])
    }

    @Test func ingest401And403AreUnauthorizedWithAHint() async {
        let log = HeaderLog()
        let url = URL(string: "http://brain.example:5320/ingest/recorder")!
        let missing = await IngestClient(url: url, token: nil, fetch: answering(401, log: log)).send(Data())
        guard case .unauthorized(let why) = missing else { Issue.record("expected unauthorized, got \(missing)"); return }
        #expect(why.contains("needs a token") && why.contains("401"))
        let refused = await IngestClient(url: url, token: "old", fetch: answering(403, log: log)).send(Data())
        guard case .unauthorized(let why2) = refused else { Issue.record("expected unauthorized, got \(refused)"); return }
        #expect(why2.contains("refused the token") && !why2.contains("old"))
        #expect(await IngestClient(url: url, fetch: answering(500, log: log)).send(Data()) == .retryable("HTTP 500: {}"))
    }

    @Test func unauthorizedKeepsTheBatchAndNeedsTokenUntilADelivery() {
        var b = Batcher()
        let t0 = Date()
        let u = PendingUtterance(key: "mic-0", stream: .mic, text: "hi", occurredAt: t0, endedAt: t0, final: true)
        b.submit(u)
        #expect(b.takeBatch(now: t0) == [u])
        b.complete(.unauthorized("needs a token"), now: t0)
        #expect(b.needsToken)
        #expect(b.pendingCount == 1)
        #expect(b.lastProblem == "needs a token")
        #expect(b.takeBatch(now: t0) == nil)  // backing off, not hammering
        #expect(b.takeBatch(now: t0.addingTimeInterval(1)) == [u])
        b.complete(.delivered, now: t0.addingTimeInterval(1))
        #expect(!b.needsToken && b.lastProblem == nil && b.isIdle)
    }

    @Test func theSliceSendsTheSameHeaderAndA403FallsBack() async {
        let log = HeaderLog()
        let endpoint = VocabularyClient.endpoint(forIngest: URL(string: "http://brain.example:5320/ingest/recorder")!)
        #expect(endpoint.absoluteString == "http://brain.example:5320/vocabulary/slice")
        let client = VocabularyClient(endpoint: endpoint, timeout: 0.5, token: "abc", fetch: answering(403, log: log))
        var config = VocabularyConfig()
        config.fallback = ["Acme"]
        let v = MeetingVocabulary(meetingId: UUID(), config: config, client: client, apply: { _ in })
        await v.start()
        await v.stop()
        #expect(await log.headers == ["Bearer abc"])
        #expect(await v.source == .fallback)
        #expect(await v.terms == ["Acme"])
        await #expect(throws: RecorderError.self) {
            _ = try await client.terms(meetingId: UUID(), maxTerms: 1, maxChars: 50)
        }
    }
}
