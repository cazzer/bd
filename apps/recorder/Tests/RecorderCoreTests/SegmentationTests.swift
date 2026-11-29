import Foundation
import Testing
@testable import RecorderCore

// tunable-line-segmentation: close rules, the back-dated speaker cut,
// per-mode settings, and the runner wiring.

private func sec(_ s: Double) -> Int { Int(s * 16_000) }

@Suite struct LineCloseTests {
    @Test func aMidSentenceBreathStaysOneLineInACall() {
        let c = Chunker(stream: .system, config: .defaults(for: .call))
        let events = c.append(tone(2)) + c.append(silence(0.7)) + c.append(tone(2)) + c.append(silence(2))
        #expect(events.filter(\.isFinal).map(\.snapshot.key) == ["system-0"])
    }

    @Test func aPauseOfTheThresholdClosesTheLine() {
        let c = Chunker(stream: .mic, config: .defaults(for: .call))
        let events = c.append(tone(2)) + c.append(silence(1.3)) + c.append(tone(2)) + c.append(silence(2))
        #expect(events.filter(\.isFinal).map(\.snapshot.key) == ["mic-0", "mic-1"])
    }

    @Test func soloWaitsLongerThanACall() {
        let c = Chunker(stream: .mic, config: .defaults(for: .solo))
        let events = c.append(tone(2)) + c.append(silence(1.5)) + c.append(tone(2)) + c.append(silence(3))
        #expect(events.filter(\.isFinal).map(\.snapshot.key) == ["mic-0"])
    }

    @Test func aSentenceEndClosesAfterTheShortPause() {
        let c = Chunker(stream: .mic, config: .defaults(for: .call))
        var events = c.append(tone(2))
        events += c.append(silence(0.4))           // probe partial goes out here
        #expect(events.contains { !$0.isFinal && $0.snapshot.endSample >= sec(2) })
        let hint = LineHint(key: "mic-0", text: "We ship on Friday.", throughSample: sec(2.4))
        events += c.append(silence(0.3), hint: hint)
        #expect(events.filter(\.isFinal).map(\.snapshot.key) == ["mic-0"])
        #expect(c.openChunkKey == nil)
    }

    @Test func aStaleHintDoesNotClose() {
        let c = Chunker(stream: .mic, config: .defaults(for: .call))
        _ = c.append(tone(3))
        let stale = LineHint(key: "mic-0", text: "We ship on Friday.", throughSample: sec(1.5))
        let events = c.append(silence(0.8), hint: stale)
        #expect(events.filter(\.isFinal).isEmpty)
    }

    @Test func aHintForAnotherLineDoesNotClose() {
        let c = Chunker(stream: .mic, config: .defaults(for: .call))
        _ = c.append(tone(2))
        let other = LineHint(key: "mic-9", text: "Done.", throughSample: sec(5))
        #expect(c.append(silence(0.8), hint: other).filter(\.isFinal).isEmpty)
    }

    @Test func sentenceEndRecognition() {
        func ends(_ t: String) -> Bool { LineHint(key: "k", text: t, throughSample: 0).endsSentence }
        #expect(ends("We ship on Friday."))
        #expect(ends("Is that right?"))
        #expect(ends("He said \"go.\""))
        #expect(!ends("I talked to Mr."))
        #expect(!ends("and then"))
        #expect(!ends("so we could..."))
    }

    @Test func exactlyOneProbePerPause() {
        let c = Chunker(stream: .mic, config: .defaults(for: .call))
        _ = c.append(tone(1))
        let probes = c.append(silence(1.0)).filter { !$0.isFinal }
        #expect(probes.count == 1)
    }

    @Test func noProbeWhenTheLastPartialCoversTheWords() {
        var config = ChunkerConfig.defaults(for: .call)
        config.partialInterval = 1.0
        let c = Chunker(stream: .mic, config: config)
        _ = c.append(tone(1.0))                     // partial at exactly 1.0 s covers the words
        #expect(c.append(silence(1.0)).filter { !$0.isFinal }.isEmpty)
    }
}

@Suite struct SpeakerCutTests {
    @Test func aCutEndsTheLineAndStartsANewKeyAtTheChange() throws {
        let c = Chunker(stream: .system, config: .defaults(for: .call))
        _ = c.append(silence(1))
        _ = c.append(tone(4))                       // speech from 1.0 s; line starts 0.7 s with pre-roll
        let cut = c.cut(atSample: sec(3))
        let head = try #require(cut.first).snapshot
        #expect(cut.count == 1 && cut[0].isFinal)
        #expect(head.key == "system-0")
        #expect(head.startSample == sec(0.7) && head.endSample == sec(3))
        #expect(c.openChunkKey == "system-1")
        #expect(c.openChunkStart == sec(3))
        let rest = c.append(tone(0.1)) + c.append(silence(2))
        let tail = try #require(rest.first { $0.isFinal }).snapshot
        #expect(tail.key == "system-1" && tail.startSample == sec(3))
        // A partial follows right after the cut.
        #expect(rest.first.map { !$0.isFinal } == true)
    }

    @Test func aCutNearTheStartOrOutsideTheLineDoesNothing() {
        let c = Chunker(stream: .system, config: .defaults(for: .call))
        #expect(c.cut(atSample: sec(1)).isEmpty)    // nothing open
        _ = c.append(tone(2))
        #expect(c.cut(atSample: sec(0.2)).isEmpty)  // within minCutLength of the start
        #expect(c.cut(atSample: sec(9)).isEmpty)    // past the line's end
        #expect(c.openChunkKey == "system-0")
    }
}

@Suite struct SegmentationSettingsTests {
    @Test func defaultsPerMode() {
        let call = ChunkerConfig.resolved(mode: .call, settings: RecorderSettings())
        let solo = ChunkerConfig.resolved(mode: .solo, settings: RecorderSettings())
        #expect(call.pauseToClose == 1.2 && call.sentencePause == 0.6 && call.maxChunk == 30 && call.partialInterval == 1.5)
        #expect(solo.pauseToClose == 2.0 && solo.sentencePause == 1.0 && solo.maxChunk == 30)
    }

    @Test func aSoloOverrideLeavesTheCallAlone() {
        let settings = RecorderSettings.decode(Data(#"{"segmentation": {"solo": {"pause": 3}}}"#.utf8))
        #expect(ChunkerConfig.resolved(mode: .solo, settings: settings).pauseToClose == 3)
        #expect(ChunkerConfig.resolved(mode: .call, settings: settings).pauseToClose == 1.2)
    }

    @Test func badValuesFallBackToDefaults() {
        let settings = RecorderSettings.decode(Data(#"{"diarizer": "sortformer", "segmentation": {"call": {"pause": -1, "maxLine": 99, "sentencePause": "x", "partialInterval": 2}}}"#.utf8))
        let call = ChunkerConfig.resolved(mode: .call, settings: settings)
        #expect(call.pauseToClose == 1.2 && call.maxChunk == 30 && call.sentencePause == 0.6)
        #expect(call.partialInterval == 2)
        #expect(settings.diarizer == "sortformer")  // one bad key does not discard the file
    }

    @Test func aSentencePauseNeverExceedsThePause() {
        let settings = RecorderSettings.decode(Data(#"{"segmentation": {"call": {"pause": 0.5, "sentencePause": 0.9}}}"#.utf8))
        let call = ChunkerConfig.resolved(mode: .call, settings: settings)
        #expect(call.pauseToClose == 0.5 && call.sentencePause == 0.5)
    }
}

@Suite struct LateSentenceCutTests {
    /// 2 s of speech, `gap` s of quiet, 2 s of speech, fed with no hint (the probe is "still decoding").
    func lineWithGap(_ gap: Double) -> (Chunker, key: String, voicedEnd: Int, resumeAt: Int) {
        let c = Chunker(stream: .system, config: .defaults(for: .call))
        _ = c.append(silence(1))
        _ = c.append(tone(2))
        _ = c.append(silence(gap))
        _ = c.append(tone(2))
        return (c, c.openChunkKey!, 48_000, 48_000 + Int(gap * 16_000))
    }

    @Test func aLateHintEndingASentenceCutsTheLineBackAtThePause() throws {
        let (c, key, voicedEnd, resumeAt) = lineWithGap(0.8)
        let probe = LineHint(key: key, text: "The hardware arrives on Tuesday.", throughSample: voicedEnd + 4_800)
        let events = c.lateSentenceCut(hint: probe)
        let head = try #require(events.first?.snapshot)
        #expect(events.count == 1 && events[0].isFinal)
        #expect(head.key == key)
        #expect(head.endSample == resumeAt - 4_800)  // the next words keep their 0.3 s pre-roll
        #expect(c.openChunkKey != key && c.openChunkStart == resumeAt - 4_800)
        // Applying it again is a no-op: the hint names the old line.
        #expect(c.lateSentenceCut(hint: probe).isEmpty)
    }

    @Test func noCutWhenTheHintDoesNotEndASentenceCoversLaterWordsOrThePauseWasShort() {
        let (c, key, voicedEnd, resumeAt) = lineWithGap(0.8)
        #expect(c.lateSentenceCut(hint: LineHint(key: key, text: "The hardware arrives on", throughSample: voicedEnd + 4_800)).isEmpty)
        #expect(c.lateSentenceCut(hint: LineHint(key: key, text: "Tuesday. And then we", throughSample: resumeAt + 16_000)).isEmpty)
        #expect(c.lateSentenceCut(hint: LineHint(key: "system-99", text: "Done.", throughSample: voicedEnd + 4_800)).isEmpty)
        let (short, shortKey, shortEnd, _) = lineWithGap(0.4)  // under the 0.6 s sentence pause
        #expect(short.lateSentenceCut(hint: LineHint(key: shortKey, text: "Done.", throughSample: shortEnd + 3_200)).isEmpty)
        #expect(c.openChunkKey == key && short.openChunkKey == shortKey)
    }
}

/// Answers a partial only after a delay, the way a prompted Whisper does,
/// and a final with the whole text.
final class SlowPartials: Transcriber, @unchecked Sendable {
    let engineName = "Slow"
    func transcribe(_ samples: [Float], final: Bool) async throws -> String {
        if final { return samples.count > 3 * 16_000 ? "First sentence. Second sentence." : "One sentence." }
        try await Task.sleep(nanoseconds: 300_000_000)
        return samples.count < 3 * 16_000 ? "First sentence." : "First sentence. Second"
    }
}

@Suite struct SegmentationRunnerTests {
    @Test func twoVoicesAFractionApartBecomeTwoLinesSplitAtTheChange() async {
        // Voice 0 speaks 0-3 s, voice 1 from 3.4 s; the diarizer reports both once 5 s are in.
        final class Late: SpeakerDiarizer, @unchecked Sendable {
            let engineName = "Late"
            var fed = 0
            func append(_ samples: [Float]) async throws -> DiarizerOutput? {
                fed += samples.count
                guard fed >= Int(5.0 * 16_000), fed - samples.count < Int(5.0 * 16_000) else { return nil }
                return DiarizerOutput(
                    finalized: [DiarizedSpan(voice: 0, startSample: 0, endSample: Int(3.0 * 16_000)),
                                DiarizedSpan(voice: 1, startSample: Int(3.4 * 16_000), endSample: Int(5.0 * 16_000))],
                    tentative: [], finalizedThrough: Int(5.0 * 16_000))
            }
            func finish() async throws -> DiarizerOutput? { nil }
        }
        let timeline = SpeakerTimeline()
        let feed = DiarizationFeed(timeline: timeline, provider: { Late() })
        let sink = Collected()
        let pipeline = StreamPipeline(
            stream: .system, streamStart: Date(timeIntervalSince1970: 0), engine: { FakeTranscriber() }, sink: { await sink.add($0) },
            hooks: PipelineHooks(speaker: { range, final in await timeline.speaker(for: range, final: final) })
        )
        let runner = StreamRunner(stream: .system, pipeline: pipeline, chunkerConfig: .defaults(for: .call), diarization: feed)
        for piece in [tone(3), silence(0.4), tone(3), silence(2)] {
            for start in stride(from: 0, to: piece.count, by: 1_600) {
                runner.continuation.yield(Array(piece[start..<min(start + 1_600, piece.count)]))
            }
        }
        await runner.finish()
        let finals = await sink.items.filter(\.final)
        #expect(finals.map(\.key) == ["system-0", "system-1"])
        #expect(finals.map(\.speaker) == ["speaker-1", "speaker-2"])
        #expect(abs(finals[1].occurredAt.timeIntervalSince1970 - 3.4) < 0.11)
    }

    @Test func aProbeThatComesBackAfterTheSpeakerResumedStillSplitsTheLine() async {
        let sink = Collected()
        let pipeline = StreamPipeline(stream: .mic, streamStart: Date(timeIntervalSince1970: 0), engine: { SlowPartials() }, sink: { await sink.add($0) })
        let runner = StreamRunner(stream: .mic, pipeline: pipeline, chunkerConfig: .defaults(for: .call))
        // Real-time-ish: 100 ms slices with a short sleep, so the slow probe lands after speech resumes.
        let audio = silence(0.5) + tone(2) + silence(0.8) + tone(2) + silence(2)
        for start in stride(from: 0, to: audio.count, by: 1_600) {
            runner.continuation.yield(Array(audio[start..<min(start + 1_600, audio.count)]))
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        await runner.finish()
        let finals = await sink.items.filter(\.final)
        #expect(finals.count == 2)
        if finals.count == 2 {
            #expect(abs(finals[1].occurredAt.timeIntervalSince1970 - 3.0) < 0.11)  // resume at 3.3 s minus 0.3 s pre-roll
        }
    }

    @Test func theMicRunnerHasNoDiarizerAndIsNeverCut() async {
        let sink = Collected()
        let pipeline = StreamPipeline(stream: .mic, streamStart: Date(), engine: { FakeTranscriber() }, sink: { await sink.add($0) })
        let runner = StreamRunner(stream: .mic, pipeline: pipeline, chunkerConfig: .defaults(for: .call))
        runner.continuation.yield(tone(3) + silence(0.4) + tone(3) + silence(2))
        await runner.finish()
        #expect(await sink.items.filter(\.final).map(\.speaker) == ["me"])
    }
}

@Suite struct LabelNumberingTests {
    @Test func aOneSecondBlipInsideATurnLeavesNoGapInTheNumbers() async {
        let t = SpeakerTimeline()
        await t.setLive(true)
        let s = { (v: Int, a: Double, b: Double) in DiarizedSpan(voice: v, startSample: Int(a * 16_000), endSample: Int(b * 16_000)) }
        // Voice 0, then voice 2 with a 0.9 s blip of voice 3 inside its turn, then voice 1.
        await t.ingest(DiarizerOutput(finalized: [s(0, 0, 4), s(2, 5, 6), s(3, 6, 6.9), s(2, 6.9, 9), s(1, 10, 13)], tentative: [], finalizedThrough: 13 * 16_000))
        #expect(await t.emitted.map(\.to) == ["speaker-1", "speaker-2", "speaker-3"])
        #expect(await t.label(over: 10 * 16_000..<13 * 16_000, final: true) == "speaker-3")
    }
}

@Suite struct MicEchoCutTests {
    @Test func callLineStartsAndEndsBecomeSortedBoundaries() async {
        let echo = EchoFilter()
        let t0 = Date(timeIntervalSince1970: 1_000)
        await echo.systemChunkOpen(since: t0.addingTimeInterval(5))
        await echo.systemLineEnded(at: t0.addingTimeInterval(3))
        await echo.systemChunkOpen(since: nil)
        let b = await echo.takeBoundaries()
        #expect(b == [t0.addingTimeInterval(3.3), t0.addingTimeInterval(5)])
        #expect(await echo.takeBoundaries().isEmpty)
    }

    @Test func waitingForTheSystemSideReturnsOnceItHasCaughtUp() async {
        let echo = EchoFilter()
        let t = Date(timeIntervalSince1970: 50)
        let waited = Task {
            let started = Date()
            await echo.waitForSystem(through: t, timeout: 5)
            return Date().timeIntervalSince(started)
        }
        try? await Task.sleep(nanoseconds: 100_000_000)
        await echo.systemProgress(through: t)
        #expect(await waited.value < 1)
    }

    @Test func aBoundaryAtTheMicsCurrentPositionStillCutsOnceThePassed() async {
        // The person talks 0-3 s; the call starts at 3.4 s and its echo
        // reaches the mic right after. The boundary is known before the mic
        // has audio past it, so the cut has to wait, not be dropped.
        let t0 = Date(timeIntervalSince1970: 0)
        let boundaries = BoundaryBox()
        let sink = Collected()
        let pipeline = StreamPipeline(stream: .mic, streamStart: t0, engine: { FakeTranscriber() }, sink: { await sink.add($0) })
        let runner = StreamRunner(
            stream: .mic, pipeline: pipeline, chunkerConfig: .defaults(for: .call),
            externalCuts: { await boundaries.take() }
        )
        let audio = tone(3) + silence(0.4) + tone(3) + silence(2)
        var offset = 0
        while offset < audio.count {
            let end = min(offset + 1_600, audio.count)
            if offset == Int(3.4 * 16_000) { await boundaries.add(t0.addingTimeInterval(3.4)) }
            runner.continuation.yield(Array(audio[offset..<end]))
            offset = end
            await Task.yield()
        }
        await runner.finish()
        let finals = await sink.items.filter(\.final)
        #expect(finals.map(\.key) == ["mic-0", "mic-1"])
        #expect(abs(finals[1].occurredAt.timeIntervalSince1970 - 3.4) < 0.11)
    }
}

actor BoundaryBox {
    var times: [Date] = []
    func add(_ t: Date) { times.append(t) }
    func take() -> [Date] { defer { times = [] }; return times }
}
