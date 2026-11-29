import Foundation
import Testing
@testable import RecorderCore

// add-speaker-diarization: speaker timeline, diarization feed, echo filter,
// and the pipeline hooks, driven by scripted diarizers and transcribers.

private func sec(_ s: Double) -> Int { Int(s * 16_000) }
private func span(_ voice: Int, _ from: Double, _ to: Double) -> DiarizedSpan {
    DiarizedSpan(voice: voice, startSample: sec(from), endSample: sec(to))
}
private func output(_ finalized: [DiarizedSpan], through: Double, tentative: [DiarizedSpan] = []) -> DiarizerOutput {
    DiarizerOutput(finalized: finalized, tentative: tentative, finalizedThrough: sec(through))
}

@Suite struct SpeakerTimelineTests {
    @Test func voicesAreNumberedInOrderFirstHeardAndKeepTheirLabel() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        // Engine indexes 2, 0, 1 are heard in that order.
        await t.ingest(output([span(2, 0, 2), span(0, 2.5, 4), span(1, 4.5, 6), span(2, 6.5, 8)], through: 8))
        #expect(await t.label(over: sec(0)..<sec(2), final: false) == "speaker-1")
        #expect(await t.label(over: sec(2.5)..<sec(4), final: false) == "speaker-2")
        #expect(await t.label(over: sec(4.5)..<sec(6), final: false) == "speaker-3")
        #expect(await t.label(over: sec(6.5)..<sec(8), final: false) == "speaker-1")
    }

    @Test func aTentativeFalseAlarmBurnsNoNumber() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        await t.ingest(output([span(0, 0, 2)], through: 2, tentative: [span(3, 2, 2.4)]))
        await t.ingest(output([span(1, 2, 4)], through: 4))
        #expect(await t.label(over: sec(2)..<sec(4), final: false) == "speaker-2")
    }

    @Test func aOneFrameBlipIsNotNumberedByAPartial() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        await t.ingest(output([span(0, 0, 2), span(5, 2.0, 2.08)], through: 3))
        #expect(await t.label(over: sec(2.0)..<sec(2.08), final: false) == nil)
        #expect(await t.label(over: sec(4)..<sec(5), final: false) == nil)
    }

    @Test func changesAreEmittedOnlyWhenTheVoiceChanges() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        // A, pause, A, then B: one change for A (first voice) and one for B.
        await t.ingest(output([span(0, 0, 2), span(0, 3, 4), span(1, 5, 7)], through: 7))
        let changes = await t.emitted
        #expect(changes == [
            SpeakerChange(stream: .system, atSample: 0, from: nil, to: "speaker-1"),
            SpeakerChange(stream: .system, atSample: sec(5), from: "speaker-1", to: "speaker-2"),
        ])
        await t.finish()
        var streamed: [SpeakerChange] = []
        for await c in t.changes { streamed.append(c) }
        #expect(streamed == changes)
    }

    @Test func aShortInterjectionBelowMinTurnIsNotAChange() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        await t.ingest(output([span(0, 0, 2), span(1, 2, 2.16), span(0, 2.2, 4)], through: 4))
        #expect(await t.emitted.map(\.to) == ["speaker-1"])
    }

    @Test func majorityVoiceWinsOverARange() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        await t.ingest(output([span(0, 0, 1), span(1, 1, 4)], through: 4))
        #expect(await t.label(over: sec(0.5)..<sec(4), final: true) == "speaker-2")
    }

    @Test func aFinalWaitsForItsRangeToSettle() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        await t.ingest(output([], through: 1, tentative: [span(0, 0, 3)]))
        let label = Task { await t.speaker(for: sec(0)..<sec(3), final: true) }
        try? await Task.sleep(nanoseconds: 50_000_000)
        await t.ingest(output([span(1, 0, 3)], through: 3.5))
        // The settled voice (1), not the provisional one (0).
        #expect(await label.value == "speaker-1")
    }

    @Test func aFinalFallsBackToTentativeAfterTheTimeout() async {
        var config = SpeakerTimelineConfig()
        config.finalLabelTimeout = 0.1
        let t = SpeakerTimeline(config: config)
        await t.setLive(true)
        await t.ingest(output([], through: 0, tentative: [span(4, 0, 3)]))
        #expect(await t.speaker(for: sec(0)..<sec(3), final: true) == "speaker-1")
    }

    @Test func notLiveMeansOthersWithoutWaiting() async {
        let t = SpeakerTimeline()
        let started = Date()
        #expect(await t.speaker(for: sec(0)..<sec(3), final: true) == "others")
        #expect(Date().timeIntervalSince(started) < 0.5)
    }

    @Test func nothingHeardOverARangeIsOthers() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        await t.ingest(output([span(0, 0, 1)], through: 5))
        #expect(await t.speaker(for: sec(2)..<sec(4), final: true) == "others")
    }
}

final class ScriptedDiarizer: SpeakerDiarizer, @unchecked Sendable {
    let engineName = "Scripted"
    private var script: [DiarizerOutput?]
    private(set) var fed = 0
    init(_ script: [DiarizerOutput?]) { self.script = script }
    func append(_ samples: [Float]) async throws -> DiarizerOutput? {
        fed += samples.count
        return script.isEmpty ? nil : script.removeFirst()
    }
    func finish() async throws -> DiarizerOutput? { nil }
}

actor Gate {
    var open = false
    func set(_ v: Bool) { open = v }
}

@Suite struct DiarizationFeedTests {
    @Test func aDiarizerAttachedLateIsShiftedIntoStreamOffsets() async {
        let t = SpeakerTimeline()
        let diarizer = ScriptedDiarizer([output([span(0, 0, 1)], through: 1)])
        let ready = Gate()
        let feed = DiarizationFeed(timeline: t, provider: { await ready.open ? diarizer : nil })
        await feed.append(silence(2))        // before the model is ready
        await ready.set(true)
        await feed.append(silence(1))        // diarizer's sample 0 is stream sample 2 s
        #expect(await t.label(over: sec(2)..<sec(3), final: true) == "speaker-1")
        #expect(await t.label(over: sec(0)..<sec(1), final: true) == nil)
        #expect(await t.finalizedThrough == sec(3))
    }

    @Test func aFailingDiarizerTurnsLabelsBackToOthers() async {
        final class Broken: SpeakerDiarizer, @unchecked Sendable {
            let engineName = "Broken"
            struct Boom: Error {}
            func append(_ samples: [Float]) async throws -> DiarizerOutput? { throw Boom() }
            func finish() async throws -> DiarizerOutput? { nil }
        }
        let t = SpeakerTimeline()
        let errors = Collected()
        let feed = DiarizationFeed(timeline: t, provider: { Broken() }, onError: { m in
            Task { await errors.add(PendingUtterance(key: "e", stream: .system, text: m, occurredAt: Date(), endedAt: Date(), final: true)) }
        })
        await feed.append(silence(1))
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(await t.isLive == false)
        #expect(await t.speaker(for: 0..<sec(1), final: true) == "others")
        #expect(await errors.items.count == 1)
    }
}

@Suite struct EchoFilterTests {
    let t0 = Date(timeIntervalSince1970: 1_000_000)
    func line(_ key: String, _ stream: AudioStream, _ text: String, _ from: Double, _ to: Double, final: Bool = true) -> PendingUtterance {
        PendingUtterance(key: key, stream: stream, text: text, occurredAt: t0.addingTimeInterval(from), endedAt: t0.addingTimeInterval(to), final: final)
    }

    @Test func aMicLineRepeatingASystemLineIsDropped() async {
        let echo = EchoFilter()
        await echo.systemLine(line("system-0", .system, "So there's nothing to really be concerned about. If they were like, we need our ad to play every loop,", 10, 16))
        let admitted = await echo.admit(line("mic-0", .mic, "So there's nothing to really be concerned about. If they were like we need our ad to play every loop", 10.2, 16.2))
        #expect(!admitted)
        #expect(await echo.dropped.map(\.key) == ["mic-0"])
    }

    @Test func aFragmentOfASystemLineIsDropped() async {
        let echo = EchoFilter()
        await echo.systemLine(line("system-0", .system, "And they deliver, you know, an updated app. Yeah, correct. Okay, just making sure.", 10, 18))
        #expect(!(await echo.admit(line("mic-3", .mic, "Okay, just making sure.", 15, 17))))
    }

    @Test func aMicLineThatIsNotAnEchoIsAdmitted() async {
        let echo = EchoFilter()
        await echo.systemLine(line("system-0", .system, "We sold that piece and then we go back to the data.", 10, 14))
        #expect(await echo.admit(line("mic-0", .mic, "When you say guaranteed delivery, do you mean per projection?", 20, 24)))
    }

    @Test func anOldSystemLineDoesNotMatch() async {
        let echo = EchoFilter()
        await echo.systemLine(line("system-0", .system, "Sounds good to me, let's do that.", 0, 3))
        #expect(await echo.admit(line("mic-0", .mic, "Sounds good to me, let's do that.", 20, 23)))
    }

    @Test func aOneWordEchoIsDroppedOnlyWhenItOverlapsClosely() async {
        let echo = EchoFilter()
        await echo.systemLine(line("system-0", .system, "Yeah.", 30, 30.5))
        #expect(!(await echo.admit(line("mic-0", .mic, "Yeah.", 30.1, 30.6))))
        #expect(await echo.admit(line("mic-1", .mic, "Yeah.", 36, 36.5)))
    }

    @Test func micPartialsAreHeldWhileTheCallSideIsTalking() async {
        let echo = EchoFilter()
        await echo.systemChunkOpen(since: t0.addingTimeInterval(10))
        #expect(!(await echo.admit(line("mic-0", .mic, "partial words", 11, 12, final: false))))
        await echo.systemChunkOpen(since: nil)
        await echo.systemLine(line("system-0", .system, "something else", 10, 14))
        #expect(!(await echo.admit(line("mic-1", .mic, "partial words", 16, 17, final: false))))
        // Quiet on the call side for 8 s: partials flow again.
        #expect(await echo.admit(line("mic-2", .mic, "partial words", 23, 24, final: false)))
    }

    @Test func aMicFinalWaitsForAQueuedSystemFinal() async {
        let echo = EchoFilter()
        await echo.systemFinalQueued(key: "system-0", start: t0.addingTimeInterval(10))
        let verdict = Task { await echo.admit(line("mic-0", .mic, "the rollout starts with three stores next week", 10.1, 14)) }
        try? await Task.sleep(nanoseconds: 150_000_000)
        await echo.systemLine(line("system-0", .system, "The rollout starts with three stores next week.", 10, 13.9))
        await echo.systemFinalSettled(key: "system-0")
        #expect(await verdict.value == false)
    }

    @Test func wordsAndInOrderMatching() {
        #expect(EchoFilter.words("Okay, just making-sure. MK's!") == ["okay", "just", "making", "sure", "mk's"])
        #expect(EchoFilter.inOrderMatches(["a", "b", "c", "d"], ["a", "x", "c", "d"]) == 3)
        #expect(EchoFilter.inOrderMatches(["d", "c"], ["c", "d"]) == 1)
    }
}

@Suite struct PipelineHookTests {
    @Test func theSpeakerHookLabelsAndTheAdmitHookDrops() async {
        let sink = Collected()
        let fake = FakeTranscriber(reply: { _, final in final ? "final text" : "partial text" })
        let settled = Collected()
        let p = StreamPipeline(
            stream: .system,
            streamStart: Date(timeIntervalSince1970: 0),
            engine: { fake },
            sink: { await sink.add($0) },
            hooks: PipelineHooks(
                speaker: { _, final in final ? "speaker-2" : "speaker-1" },
                admit: { u in u.final },
                finalSettled: { key in await settled.add(PendingUtterance(key: key, stream: .system, text: "", occurredAt: Date(), endedAt: Date(), final: true)) }
            )
        )
        let snap = ChunkSnapshot(key: "system-0", samples: tone(1), startSample: 0, endSample: 16_000)
        await p.handle([.partial(snap), .final(snap)])
        await p.waitUntilIdle()
        let items = await sink.items
        #expect(items.map(\.speaker) == ["speaker-2"])
        #expect(items.map(\.final) == [true])
        #expect(await settled.items.map(\.key) == ["system-0"])
    }

    @Test func noHooksKeepsTheStreamDefault() async {
        let sink = Collected()
        let p = StreamPipeline(stream: .system, streamStart: Date(), engine: { FakeTranscriber() }, sink: { await sink.add($0) })
        await p.handle([.final(ChunkSnapshot(key: "system-0", samples: tone(1), startSample: 0, endSample: 16_000))])
        await p.waitUntilIdle()
        #expect(await sink.items.map(\.speaker) == ["others"])
    }

    @Test func anchoringMovesTheStreamClock() async {
        let p = StreamPipeline(stream: .mic, streamStart: Date(timeIntervalSince1970: 0), engine: { FakeTranscriber() }, sink: { _ in })
        await p.anchor(at: Date(timeIntervalSince1970: 3))
        #expect(await p.time(ofSample: 16_000) == Date(timeIntervalSince1970: 4))
    }

    @Test func payloadCarriesTheUtterancesSpeaker() throws {
        let u = PendingUtterance(key: "system-1", stream: .system, text: "hi", occurredAt: Date(), endedAt: Date(), final: true, speaker: "speaker-3")
        let data = try IngestPayload.encode(meeting: MeetingState(title: "t", mode: .call, startedAt: Date()), utterances: [u])
        let json = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        let first = (json["utterances"] as! [[String: Any]])[0]
        #expect(first["speaker"] as? String == "speaker-3")
    }
}

@Suite struct StreamRunnerTests {
    @Test func theSystemRunnerFeedsTheDiarizerTheSameSamplesAsTheChunker() async {
        let t = SpeakerTimeline()
        let diarizer = ScriptedDiarizer([])
        let feed = DiarizationFeed(timeline: t, provider: { diarizer })
        let sink = Collected()
        let p = StreamPipeline(stream: .system, streamStart: Date(), engine: { FakeTranscriber() }, sink: { await sink.add($0) })
        let runner = StreamRunner(stream: .system, pipeline: p, diarization: feed)
        runner.continuation.yield(tone(2))
        runner.continuation.yield(silence(1))
        await runner.finish()
        #expect(diarizer.fed == sec(3))
    }
}

@Suite struct SpeakerTimelineRetentionTests {
    @Test func aLineLookedUpLongAfterItsSpansStillGetsItsLabel() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        await t.ingest(output([span(0, 0, 3)], through: 3))
        // Diarization runs 10 minutes ahead of transcription.
        await t.ingest(output([span(1, 600, 603)], through: 603))
        #expect(await t.speaker(for: sec(0)..<sec(3), final: true) == "speaker-1")
    }
}
