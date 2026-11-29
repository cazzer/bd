// transcript-word-confidence: uncertain-word selection, clips and their
// expiry, the vocabulary settings and prompt, and the slice client.
import Foundation
import Testing
@testable import RecorderCore

func w(_ text: String, _ p: Double, at start: Double = 0) -> TranscribedWord {
    TranscribedWord(text: text, start: start, end: start + 0.3, probability: p)
}

final class WordsTranscriber: Transcriber, @unchecked Sendable {
    let engineName = "Words"
    let text: String
    let words: [TranscribedWord]
    init(text: String, words: [TranscribedWord]) { self.text = text; self.words = words }
    func transcribe(_ samples: [Float], final: Bool) async throws -> String { text }
    func transcribeWords(_ samples: [Float], final: Bool) async throws -> Transcription {
        Transcription(text: text, words: final ? words : [])
    }
}

@Suite struct UncertainWordsTests {
    let config = UncertaintyConfig(threshold: 0.8)

    @Test func locatesLowWordsInTheCleanTextLowestFirst() {
        let words = [w("We", 0.98), w("met", 1), w("Zephyr", 0.6, at: 0.8), w("on", 1), w("Friday.", 0.7, at: 1.6)]
        let got = UncertainWords.select(words, in: "We met Zephyr on Friday.", config: config)
        #expect(got.map(\.index) == [2, 4])
        #expect(got.map(\.word) == ["Zephyr", "Friday."])
        #expect(got[0].offset == 0.8 && abs(got[0].duration - 0.3) < 1e-9 && got[0].score == 0.6)
    }

    @Test func aRepeatedWordResolvesToTheRightOccurrence() {
        let words = [w("go", 1), w("go", 0.4), w("go", 1)]
        #expect(UncertainWords.select(words, in: "go go go", config: config).map(\.index) == [1])
    }

    @Test func unmatchedOneCharacterAndPunctuationWordsAreLeftOut() {
        let words = [w("[Music]", 0.1), w("I", 0.2), w("said", 1), w("--", 0.1), w("hello", 0.3)]
        let got = UncertainWords.select(words, in: "I said hello", config: config)
        #expect(got.map(\.word) == ["hello"])
        #expect(got[0].index == 2)
    }

    @Test func capsAtEightLowestAndAClearLineHasNone() {
        let words = (0..<15).map { w("word\($0)", 0.05 * Double($0 + 1)) }
        let text = words.map(\.text).joined(separator: " ")
        let got = UncertainWords.select(words, in: text, config: config)
        #expect(got.count == 8)
        #expect(got.map(\.index) == Array(0..<8))
        #expect(UncertainWords.select([w("all", 0.99), w("clear", 0.95)], in: "all clear", config: config).isEmpty)
    }
}

@Suite struct ClipStoreTests {
    func temp() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("clips-test-\(UUID().uuidString)", isDirectory: true) }

    @Test func writesAtMostTwoSecondsAroundTheWord() throws {
        let store = ClipStore(root: temp())
        defer { try? FileManager.default.removeItem(at: store.root) }
        let word = UncertainWord(index: 3, word: "Zephyr", offset: 2.0, duration: 0.4, score: 0.5)
        let chunk = tone(5)
        #expect(store.range(for: word, chunkLength: chunk.count) == 19_200..<51_200)
        let url = try store.write(meeting: UUID(), key: "system-4", word: word, chunk: chunk)
        #expect(url.lastPathComponent == "system-4-3.wav")
        let data = try Data(contentsOf: url)
        #expect(data.count == 44 + 32_000 * 2)
        #expect(String(decoding: data.prefix(4), as: UTF8.self) == "RIFF")
        // Clamped at both ends of a short chunk.
        let edge = UncertainWord(index: 0, word: "a", offset: 0, duration: 0.2, score: 0.1)
        #expect(store.range(for: edge, chunkLength: 8_000) == 0..<8_000)
    }

    @Test func sweepDeletesOnlyExpiredClipsAndTouchesNothingOutside() throws {
        let fm = FileManager.default
        let parent = temp()
        let store = ClipStore(root: parent.appendingPathComponent("clips"))
        defer { try? fm.removeItem(at: parent) }
        let meeting = UUID()
        let word = UncertainWord(index: 0, word: "x", offset: 0, duration: 0.1, score: 0.1)
        let old = try store.write(meeting: meeting, key: "a", word: word, chunk: tone(1))
        var recentWord = word
        recentWord.index = 1
        let recent = try store.write(meeting: meeting, key: "a", word: recentWord, chunk: tone(1))
        let otherMeeting = try store.write(meeting: UUID(), key: "b", word: word, chunk: tone(1))
        let outside = parent.appendingPathComponent("keep.wav")
        try Data("x".utf8).write(to: outside)
        let now = Date()
        try fm.setAttributes([.modificationDate: now.addingTimeInterval(-8 * 86_400)], ofItemAtPath: old.path)
        try fm.setAttributes([.modificationDate: now.addingTimeInterval(-6 * 86_400)], ofItemAtPath: recent.path)
        try fm.setAttributes([.modificationDate: now.addingTimeInterval(-9 * 86_400)], ofItemAtPath: otherMeeting.path)
        try fm.setAttributes([.modificationDate: now.addingTimeInterval(-30 * 86_400)], ofItemAtPath: outside.path)
        #expect(store.sweep(now: now) == 2)
        #expect(!fm.fileExists(atPath: old.path))
        #expect(fm.fileExists(atPath: recent.path))
        #expect(!fm.fileExists(atPath: otherMeeting.deletingLastPathComponent().path))  // empty folder removed
        #expect(fm.fileExists(atPath: outside.path))
        #expect(ClipStore(root: parent.appendingPathComponent("missing")).sweep() == 0)
    }
}

@Suite struct VocabularySettingsTests {
    func legacy(_ json: String) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("vocab-\(UUID().uuidString).json")
        try Data(json.utf8).write(to: url)
        return url
    }

    @Test func emptyByDefaultWithNoBuiltInTerms() {
        let config = VocabularyConfig.resolved(RecorderSettings())
        #expect(config.fallback.isEmpty && config.pinned.isEmpty)
        #expect(config.maxTerms == 24 && config.maxChars == 400 && config.refreshSeconds == 120)
        #expect(Vocabulary.prompt([]) == "")
        #expect(Vocabulary.prompt(["Acme", "Zephyr Labs"]) == " Acme, Zephyr Labs.")
    }

    @Test func legacyFileOnlyWhenTheSettingIsAbsent() throws {
        let file = try legacy(#"["Acme", " "]"#)
        defer { try? FileManager.default.removeItem(at: file) }
        #expect(VocabularyConfig.resolved(RecorderSettings(), legacyFile: file).fallback == ["Acme"])
        let set = RecorderSettings(vocabulary: VocabularySettings(fallback: []))
        #expect(VocabularyConfig.resolved(set, legacyFile: file).fallback == [])
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent("nope-\(UUID().uuidString).json")
        #expect(VocabularyConfig.resolved(RecorderSettings(), legacyFile: missing).fallback == [])
    }

    @Test func settingsDecodeLenientlyAndClamp() {
        let s = RecorderSettings.decode(Data(#"""
        {"vocabulary": {"fallback": ["Acme"], "pinned": "oops", "maxTerms": 99, "maxChars": 300, "refreshSeconds": 60},
         "uncertainty": {"threshold": 2, "clips": false}, "voiceProcessing": "yes", "diarizer": "lseend"}
        """#.utf8))
        let v = VocabularyConfig.resolved(s)
        #expect(v.fallback == ["Acme"] && v.pinned.isEmpty)
        #expect(v.maxTerms == 24 && v.maxChars == 300 && v.refreshSeconds == 60)
        let u = UncertaintyConfig.resolved(s)
        #expect(u.threshold == 0.8 && u.clips == false)
        #expect(s.diarizer == "lseend" && s.voiceProcessing == nil)
        #expect(UncertaintyConfig.resolved(RecorderSettings(uncertainty: UncertaintySettings(threshold: 0.6))).threshold == 0.6)
    }

    @Test func pinnedFirstWithoutRepeatsAndCutByWholeTerms() {
        #expect(Vocabulary.merge(pinned: ["Acme"], terms: ["acme", "Zephyr", " ", "Quorvex"]) == ["Acme", "Zephyr", "Quorvex"])
        let terms = ["one", "two", "three", "four"]
        // A "token" per character of the prompt: " one, two." is 10.
        let count: ([String]) -> Int = { Vocabulary.prompt($0).count }
        #expect(Vocabulary.fit(terms, maxTokens: 10, tokenCount: count) == ["one", "two"])
        #expect(Vocabulary.fit(terms, maxTokens: 3, tokenCount: count) == [])
        #expect(Vocabulary.fit(terms, maxTokens: 1000, tokenCount: count) == terms)
    }
}

/// A scripted slice endpoint: each call takes the next reply.
actor SliceScript {
    enum Reply { case terms([String]), status(Int), hang }
    var replies: [Reply]
    var requests: [Data] = []
    init(_ replies: [Reply]) { self.replies = replies }
    func next(_ body: Data?) -> Reply {
        if let body { requests.append(body) }
        return replies.isEmpty ? .status(500) : replies.removeFirst()
    }
    func bodies() -> [Data] { requests }
}

func client(_ script: SliceScript, timeout: TimeInterval = 0.2) -> VocabularyClient {
    VocabularyClient(endpoint: URL(string: "http://127.0.0.1:1/vocabulary/slice")!, timeout: timeout) { request in
        switch await script.next(request.httpBody) {
        case .terms(let terms):
            let body = try JSONSerialization.data(withJSONObject: ["prompt": terms.joined(separator: ", "), "terms": terms.map { ["term": $0, "tier": "global"] }])
            return (body, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        case .status(let code):
            return (Data("{}".utf8), HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        case .hang:
            try await Task.sleep(nanoseconds: 5_000_000_000)
            throw CancellationError()
        }
    }
}

actor Applied {
    var lists: [[String]] = []
    func add(_ t: [String]) { lists.append(t) }
}

@Suite struct VocabularyClientTests {
    @Test func endpointIsTheIngestServersOrigin() {
        let url = VocabularyClient.endpoint(forIngest: URL(string: "http://127.0.0.1:5398/ingest/recorder?x=1")!)
        #expect(url.absoluteString == "http://127.0.0.1:5398/vocabulary/slice")
    }

    @Test func startUsesTheSliceAndSendsMeetingIdAndCaps() async {
        let script = SliceScript([.terms(["Quorvex", "Acme"])])
        let applied = Applied()
        var config = VocabularyConfig()
        config.pinned = ["Acme"]
        config.maxTerms = 10
        let id = UUID()
        let v = MeetingVocabulary(meetingId: id, config: config, client: client(script), apply: { await applied.add($0) })
        await v.start()
        await v.stop()
        #expect(await v.source == .slice)
        #expect(await v.terms == ["Acme", "Quorvex"])
        #expect(await applied.lists == [["Acme"], ["Acme", "Quorvex"]])
        let sent = await script.bodies().first
        let body = sent.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        #expect(body?["meetingId"] as? String == id.uuidString.lowercased())
        #expect(body?["maxTerms"] as? Int == 10 && body?["maxChars"] as? Int == 400)
    }

    @Test func aHungServerFallsBackWithinTheTimeout() async {
        let script = SliceScript([.hang])
        var config = VocabularyConfig()
        config.fallback = ["Acme"]
        let v = MeetingVocabulary(meetingId: UUID(), config: config, client: client(script), apply: { _ in })
        let began = Date()
        await v.start()
        await v.stop()
        #expect(Date().timeIntervalSince(began) < 1.0)
        #expect(await v.source == .fallback)
        #expect(await v.terms == ["Acme"])
    }

    @Test func aFailureAfterASuccessKeepsTheSliceAndARefreshPicksUpChanges() async {
        let script = SliceScript([.terms(["Quorvex"]), .status(500), .terms(["Quorvex", "Tallisandra"])])
        let applied = Applied()
        let v = MeetingVocabulary(meetingId: UUID(), config: VocabularyConfig(), client: client(script), apply: { await applied.add($0) })
        await v.start()
        await v.stop()
        #expect(await v.refresh() == false)
        #expect(await v.terms == ["Quorvex"])
        #expect(await v.source == .slice)
        #expect(await v.refresh() == true)
        #expect(await v.terms == ["Quorvex", "Tallisandra"])
        // Nothing applied for the empty fallback (it never changed), once per real change.
        #expect(await applied.lists == [[], ["Quorvex"], ["Quorvex", "Tallisandra"]])
    }

    @Test func anEmptySliceKeepsTheFallback() async {
        let script = SliceScript([.terms([]), .terms(["Quorvex"])])
        var config = VocabularyConfig()
        config.fallback = ["Acme"]
        let v = MeetingVocabulary(meetingId: UUID(), config: config, client: client(script), apply: { _ in })
        await v.start()
        await v.stop()
        #expect(await v.terms == ["Acme"])
        #expect(await v.source == .fallback)
        #expect(await v.refresh())
        #expect(await v.terms == ["Quorvex"])
    }

    @Test func noServerNoSettingsMeansNoPrompt() async {
        let v = MeetingVocabulary(meetingId: UUID(), config: VocabularyConfig(), client: nil, apply: { _ in })
        await v.start()
        #expect(await v.source == .none)
        #expect(await v.terms.isEmpty)
    }
}

@Suite struct UncertainPipelineTests {
    @Test func aFinalCarriesUncertainWordsWithClipsAndAPartialNone() async throws {
        let engine = WordsTranscriber(text: "We met Zephyr on Friday.", words: [w("We", 1), w("met", 1), w("Zephyr", 0.4, at: 0.8), w("on", 1), w("Friday.", 1)])
        let out = Collected()
        let clipped = Applied()
        var hooks = PipelineHooks()
        hooks.clip = { key, word, chunk in
            await clipped.add([key, word.word, "\(chunk.count)"])
            return "/tmp/clips/m/\(key)-\(word.index).wav"
        }
        let p = StreamPipeline(stream: .system, streamStart: Date(), engine: { engine }, sink: { await out.add($0) }, hooks: hooks)
        let snap = ChunkSnapshot(key: "system-0", samples: tone(3), startSample: 0, endSample: 48_000)
        await p.handle([.partial(snap)])
        await p.waitUntilIdle()
        await p.handle([.final(snap)])
        await p.waitUntilIdle()
        let items = await out.items
        #expect(items.count == 2)
        #expect(items[0].uncertain.isEmpty)
        #expect(items[1].uncertain == [UncertainWord(index: 2, word: "Zephyr", offset: 0.8, duration: 0.30000000000000004, score: 0.4, clip: "/tmp/clips/m/system-0-2.wav")])
        #expect(await clipped.lists == [["system-0", "Zephyr", "48000"]])

        let data = try IngestPayload.encode(meeting: MeetingState(title: "t", mode: .call, startedAt: Date()), utterances: items)
        let json = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        let utterances = try #require(json["utterances"] as? [[String: Any]])
        #expect(utterances[0]["uncertain"] == nil)
        let entry = try #require((utterances[1]["uncertain"] as? [[String: Any]])?.first)
        #expect(entry["index"] as? Int == 2 && entry["word"] as? String == "Zephyr")
        #expect(entry["duration"] as? Double == 0.3 && entry["clip"] as? String == "/tmp/clips/m/system-0-2.wav")
    }

    @Test func clipsOffWritesNone() async {
        let engine = WordsTranscriber(text: "hello there", words: [w("hello", 0.2), w("there", 1)])
        let out = Collected()
        let clipped = Applied()
        var hooks = PipelineHooks()
        hooks.clip = { key, _, _ in await clipped.add([key]); return "/x.wav" }
        let p = StreamPipeline(stream: .mic, streamStart: Date(), engine: { engine }, sink: { await out.add($0) }, hooks: hooks,
                               uncertainty: UncertaintyConfig(clips: false))
        await p.handle([.final(ChunkSnapshot(key: "mic-0", samples: tone(1), startSample: 0, endSample: 16_000))])
        await p.waitUntilIdle()
        #expect(await out.items.first?.uncertain.map(\.word) == ["hello"])
        #expect(await out.items.first?.uncertain.first?.clip == nil)
        #expect(await clipped.lists.isEmpty)
    }
}
