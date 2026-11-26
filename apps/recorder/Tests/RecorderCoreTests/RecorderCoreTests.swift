import Foundation
import Testing
@testable import RecorderCore

// MARK: - Helpers

/// `seconds` of a 220 Hz tone at `amplitude` (speech-like energy) or zeros.
func tone(_ seconds: Double, amplitude: Float = 0.1) -> [Float] {
    let n = Int(seconds * 16_000)
    return (0..<n).map { amplitude * sin(Float($0) * 2 * .pi * 220 / 16_000) }
}

func silence(_ seconds: Double) -> [Float] { [Float](repeating: 0, count: Int(seconds * 16_000)) }

final class FakeTranscriber: Transcriber, @unchecked Sendable {
    let engineName = "Fake"
    var calls: [(count: Int, final: Bool)] = []
    let reply: @Sendable (Int, Bool) -> String
    init(reply: @escaping @Sendable (Int, Bool) -> String = { n, f in "\(f ? "final" : "partial") \(n)" }) { self.reply = reply }
    func transcribe(_ samples: [Float], final: Bool) async throws -> String {
        calls.append((samples.count, final))
        return reply(samples.count, final)
    }
}

actor Collected {
    var items: [PendingUtterance] = []
    func add(_ u: PendingUtterance) { items.append(u) }
}

// MARK: - Chunker

@Suite struct ChunkerTests {
    @Test func speechThenSilenceYieldsPartialsThenOneFinalUnderOneKey() {
        let c = Chunker(stream: .mic)
        var events = c.append(silence(1))
        events += c.append(tone(4))
        events += c.append(silence(2))
        let keys = Set(events.map(\.snapshot.key))
        #expect(keys == ["mic-0"])
        #expect(events.filter(\.isFinal).count == 1)
        #expect(events.last?.isFinal == true)
        // At 1.5 s and 3.0 s of audio, plus one probe 0.3 s into the pause.
        #expect(events.filter { !$0.isFinal }.count == 3)
    }

    @Test func finalCarriesWallClockOffsetsWithPreRollAndNoTrailingSilence() throws {
        let c = Chunker(stream: .system)
        _ = c.append(silence(2))
        let events = c.append(tone(1)) + c.append(silence(2))
        let found = events.first { $0.isFinal }
        let final = try #require(found).snapshot
        #expect(final.key == "system-0")
        #expect(final.startSample == 32_000 - 4_800)  // 0.3 s pre-roll
        #expect(final.endSample == 48_000)  // speech ended at 3.0 s
    }

    @Test func continuousSpeechSplitsAtThirtySeconds() {
        let c = Chunker(stream: .mic)
        let events = c.append(tone(35)) + c.flush()
        let finals = events.filter(\.isFinal).map(\.snapshot)
        #expect(finals.map(\.key) == ["mic-0", "mic-1"])
        #expect(finals[0].samples.count == 30 * 16_000)
    }

    @Test func clicksAndSilenceSendNothingAndBurnNoKey() {
        let c = Chunker(stream: .mic)
        var events = c.append(silence(2))
        events += c.append(tone(0.1)) + c.append(silence(2))  // a click
        events += c.append(tone(1)) + c.append(silence(2))
        #expect(events.filter(\.isFinal).map(\.snapshot.key) == ["mic-1"])
    }

    @Test func flushClosesAnOpenChunk() {
        let c = Chunker(stream: .mic)
        _ = c.append(tone(1))
        let events = c.flush()
        #expect(events.count == 1 && events[0].isFinal)
    }
}

// MARK: - StreamPipeline

@Suite struct StreamPipelineTests {
    @Test func turnsChunksIntoUtterancesWithWallClockTimes() async {
        let fake = FakeTranscriber()
        let out = Collected()
        let start = Date(timeIntervalSince1970: 1_000_000)
        let p = StreamPipeline(stream: .mic, streamStart: start, engine: { fake }, sink: { await out.add($0) })
        let snap = ChunkSnapshot(key: "mic-0", samples: [Float](repeating: 0.1, count: 16_000), startSample: 32_000, endSample: 48_000)
        await p.handle([.final(snap)])
        await p.waitUntilIdle()
        let items = await out.items
        #expect(items.count == 1)
        #expect(items[0].occurredAt == start.addingTimeInterval(2))
        #expect(items[0].endedAt == start.addingTimeInterval(3))
        #expect(items[0].final && items[0].stream == .mic && items[0].text == "final 16000")
    }

    @Test func emptyFinalFallsBackToLastPartialAndSilentChunkIsDropped() async {
        let fake = FakeTranscriber(reply: { _, final in final ? "[BLANK_AUDIO]" : "so the plan" })
        let out = Collected()
        let p = StreamPipeline(stream: .mic, streamStart: Date(), engine: { fake }, sink: { await out.add($0) })
        let a = ChunkSnapshot(key: "mic-0", samples: [0], startSample: 0, endSample: 1)
        let b = ChunkSnapshot(key: "mic-1", samples: [0], startSample: 1, endSample: 2)
        await p.handle([.partial(a)])
        await p.waitUntilIdle()
        await p.handle([.final(a), .final(b)])
        await p.waitUntilIdle()
        let items = await out.items
        #expect(items.map(\.key) == ["mic-0", "mic-0"])
        #expect(items.map(\.final) == [false, true])
        #expect(items[1].text == "so the plan")
    }

    @Test func aFinalDropsQueuedPartialsForItsChunk() async {
        let fake = FakeTranscriber()
        let out = Collected()
        let p = StreamPipeline(stream: .mic, streamStart: Date(), engine: { fake }, sink: { await out.add($0) })
        let s = { (n: Int) in ChunkSnapshot(key: "mic-0", samples: [Float](repeating: 0, count: n), startSample: 0, endSample: n) }
        await p.handle([.partial(s(1)), .partial(s(2)), .partial(s(3)), .final(s(4))])
        await p.waitUntilIdle()
        let items = await out.items
        // The first partial may already be running; everything queued behind it collapses into the final.
        #expect(items.last?.final == true)
        #expect(items.filter { !$0.final }.count <= 1)
    }
}

// MARK: - Batcher

@Suite struct BatcherTests {
    let t0 = Date(timeIntervalSince1970: 0)
    func u(_ key: String, _ text: String, final: Bool) -> PendingUtterance {
        PendingUtterance(key: key, stream: .mic, text: text, occurredAt: t0, endedAt: t0, final: final)
    }

    @Test func coalescingKeepsNewestText() {
        var b = Batcher()
        b.submit(u("mic-0", "so", final: false))
        b.submit(u("mic-0", "so the", final: false))
        b.submit(u("mic-1", "next", final: false))
        let batch = b.takeBatch(now: t0)
        #expect(batch?.map(\.text) == ["so the", "next"])
        #expect(b.takeBatch(now: t0) == nil)  // one in flight at a time
    }

    @Test func aFinalIsNeverReplacedByALaterPartial() {
        var b = Batcher()
        b.submit(u("mic-0", "Final.", final: true))
        b.submit(u("mic-0", "fin", final: false))
        #expect(b.takeBatch(now: t0)?.first?.text == "Final.")
        b.submit(u("mic-0", "fin", final: false))  // while the final is in flight
        b.complete(.delivered, now: t0)
        b.submit(u("mic-0", "fin", final: false))  // after it was delivered
        #expect(b.takeBatch(now: t0) == nil)
    }

    @Test func retryPutsTheBatchBackUnderNewerTextAndBacksOff() {
        var b = Batcher()
        b.submit(u("mic-0", "partial", final: false))
        _ = b.takeBatch(now: t0)
        b.submit(u("mic-0", "partial longer", final: false))
        b.complete(.retryable("connection refused"), now: t0)
        #expect(b.lastProblem == "connection refused")
        #expect(b.takeBatch(now: t0.addingTimeInterval(0.5)) == nil)
        #expect(b.takeBatch(now: t0.addingTimeInterval(1))?.map(\.text) == ["partial longer"])
    }

    @Test func backoffDoublesAndCapsAtThirtySeconds() {
        #expect((1...7).map { Batcher.backoff(afterFailures: $0) } == [1, 2, 4, 8, 16, 30, 30])
    }

    @Test func rejectedBatchIsDropped() {
        var b = Batcher()
        b.submit(u("mic-0", "x", final: true))
        _ = b.takeBatch(now: t0)
        b.complete(.rejected("400 bad"), now: t0)
        #expect(b.isIdle)
        #expect(b.lastProblem?.contains("400 bad") == true)
    }

    @Test func meetingChangeForcesABatchAndSurvivesARetry() {
        var b = Batcher()
        b.markMeetingChanged()
        #expect(b.takeBatch(now: t0) == [])
        b.complete(.retryable("down"), now: t0)
        #expect(b.takeBatch(now: t0.addingTimeInterval(1)) == [])
    }
}

// MARK: - Payload, cleanup, vocabulary

@Suite struct PayloadTests {
    @Test func encodesTheWireFormat() throws {
        let start = Date(timeIntervalSince1970: 981_194_400)  // 2001-02-03T10:00:00Z
        let id = UUID(uuidString: "6F9619FF-8B86-D011-B42D-00C04FC964FF")!
        let meeting = MeetingState(id: id, title: "Call", mode: .call, startedAt: start)
        let utterance = PendingUtterance(key: "system-3", stream: .system, text: "hi", occurredAt: start.addingTimeInterval(1.25), endedAt: start.addingTimeInterval(2), final: true)
        let data = try IngestPayload.encode(meeting: meeting, utterances: [utterance])
        let object = try JSONSerialization.jsonObject(with: data)
        let json = try #require(object as? [String: Any])
        let m = try #require(json["meeting"] as? [String: Any])
        #expect(m["id"] as? String == "6f9619ff-8b86-d011-b42d-00c04fc964ff")
        #expect(m["occurred_at"] as? String == "2001-02-03T10:00:00.000Z")
        #expect(m["status"] as? String == "recording")
        #expect(m["ended_at"] == nil)
        let first = try #require((json["utterances"] as? [[String: Any]])?.first)
        #expect(first["speaker"] as? String == "others")
        #expect(first["stream"] as? String == "system")
        #expect(first["occurred_at"] as? String == "2001-02-03T10:00:01.250Z")
        #expect(first["final"] as? Bool == true)
    }
}

@Suite struct TextCleanupTests {
    @Test func dropsArtifactsAndKeepsRealShortReplies() {
        #expect(TextCleanup.clean("[BLANK_AUDIO]") == nil)
        #expect(TextCleanup.clean(" (upbeat music) ") == nil)
        #expect(TextCleanup.clean("Thanks for watching!") == nil)
        #expect(TextCleanup.clean("<|startoftranscript|> Hello there.") == "Hello there.")
        #expect(TextCleanup.clean("Thank you.") == "Thank you.")
        #expect(TextCleanup.clean("so so so so so so so so so") == nil)
        #expect(TextCleanup.clean("I think Bramble should ship it") == "I think Bramble should ship it")
    }
}

@Suite struct VocabularyTests {
    @Test func promptListsTermsAndBadFileFallsBackToDefaults() throws {
        #expect(Vocabulary.prompt(["Bramble", "MK's"]) == " Bramble, MK's.")
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let file = dir.appendingPathComponent("vocabulary.json")
        #expect(Vocabulary.load(from: file) == Vocabulary.defaults)
        try Vocabulary.ensureFile(at: file)
        #expect(Vocabulary.load(from: file) == Vocabulary.defaults)
        try Data("[\"Grinder\", \" \"]".utf8).write(to: file)
        #expect(Vocabulary.load(from: file) == ["Grinder"])
        try? FileManager.default.removeItem(at: dir)
    }
}

@Suite struct LatencyStatsTests {
    @Test func nearestRankPercentiles() {
        var stats = LatencyStats()
        #expect(stats.summary() == nil)
        for s in [5.0, 1.0, 3.0, 2.0, 4.0, 6.0, 7.0, 8.0, 9.0, 10.0] { stats.record(s) }
        #expect(stats.summary() == LatencyStats.Summary(count: 10, p50: 5, p90: 9, max: 10))
    }
}
