// Line segmentation (add-meeting-recorder design.md decision 4, reshaped
// by tunable-line-segmentation). One Chunker per stream cuts 16 kHz mono
// audio into lines. A line opens when speech starts (with a short pre-roll
// so the first syllable is not clipped), stays open and grows while the
// same person keeps talking, and closes on the first of:
//   - a pause of `pauseToClose`;
//   - a sentence end: the line's latest text (a `LineHint` from the
//     pipeline) ends in . ? or ! and the speaker has been quiet for
//     `sentencePause`;
//   - `maxChunk` of audio;
//   - a speaker change, applied from outside with `cut(atSample:)`.
// One line is one segment, keyed `<stream>-<seq>`.
//
// While a line is open, every `partialInterval` of new speech yields a
// `.partial` with the whole line so far; closing yields one `.final`. When
// a pause reaches `probeAfter` and no partial yet covers the last words,
// one extra "probe" partial is emitted, so the text the sentence rule
// reads is current by the time the sentence pause is reached.
//
// The probe can come back after the speaker has started again: a prompt
// makes Whisper slower, and a 0.8 s gap leaves it about 0.5 s
// (sentence-end-late-cut). So the line remembers each pause that was long
// enough for the sentence rule, and `lateSentenceCut(hint:)` cuts it back
// at that pause when a hint covering the pause, and not the words after
// it, turns out to end a sentence. The words after the pause become a new
// line, as if the close had happened on time.
//
// Times are sample offsets from the stream's start, so wall-clock
// `occurred_at` is when the words were spoken, not when they were
// transcribed.
//
// Speech detection is energy-based: a 100 ms frame is speech when its RMS
// clears both an absolute floor and a multiple of a slowly tracked noise
// floor. That adapts to a quiet mic and a loud call alike without a model.
// Not thread-safe: the owning task serializes calls.

import Foundation

public struct ChunkerConfig: Sendable, Equatable {
    public var sampleRate: Int = 16_000
    public var frameSamples: Int = 1_600
    public var minSpeechRMS: Float = 0.004
    public var noiseMultiple: Float = 3.0
    /// Quiet that closes a line.
    public var pauseToClose: Double = 1.2
    /// Quiet that closes a line whose text ends a sentence.
    public var sentencePause: Double = 0.6
    /// Longest line.
    public var maxChunk: Double = 30
    /// New speech between partials.
    public var partialInterval: Double = 1.5
    /// Quiet after which one probe partial refreshes the line's text.
    public var probeAfter: Double = 0.3
    /// A speaker change closer than this to a line's start does not cut it.
    public var minCutLength: Double = 0.5
    public var preRoll: Double = 0.3
    /// A line with less voiced audio than this when it closes is dropped as a click or a cough.
    public var minChunk: Double = 0.3

    /// Call defaults.
    public init() {}

    /// Per-mode defaults (tunable-line-segmentation spec): solo pauses are longer,
    /// because thinking aloud has longer gaps than turn-taking.
    public static func defaults(for mode: MeetingMode) -> ChunkerConfig {
        var config = ChunkerConfig()
        if mode == .solo {
            config.pauseToClose = 2.0
            config.sentencePause = 1.0
        }
        return config
    }

    /// The mode's defaults with any valid overrides from the settings file
    /// applied. A value that is not finite or out of range keeps the default.
    public static func resolved(mode: MeetingMode, settings: RecorderSettings) -> ChunkerConfig {
        var config = defaults(for: mode)
        guard let override = mode == .call ? settings.segmentation?.call : settings.segmentation?.solo else { return config }
        func valid(_ value: Double?, _ range: ClosedRange<Double>) -> Double? {
            guard let value, value.isFinite, range.contains(value) else { return nil }
            return value
        }
        if let v = valid(override.pause, 0.3...10) { config.pauseToClose = v }
        if let v = valid(override.maxLine, 5...30) { config.maxChunk = v }
        if let v = valid(override.partialInterval, 0.5...10) { config.partialInterval = v }
        if let v = valid(override.sentencePause, 0.2...config.pauseToClose) { config.sentencePause = v }
        config.sentencePause = min(config.sentencePause, config.pauseToClose)
        return config
    }

    func samples(_ seconds: Double) -> Int { Int(seconds * Double(sampleRate)) }
}

/// The line's latest transcribed text, as the pipeline last saw it.
public struct LineHint: Sendable, Equatable {
    public let key: String
    public let text: String
    /// The partial's audio ended here (stream sample offset).
    public let throughSample: Int

    public init(key: String, text: String, throughSample: Int) {
        self.key = key
        self.text = text
        self.throughSample = throughSample
    }

    private static let abbreviations: Set<String> = ["mr.", "mrs.", "ms.", "dr.", "vs.", "etc.", "e.g.", "i.e.", "st.", "jr.", "sr."]

    /// True when the text ends a sentence: . ? or ! after trimming closing
    /// quotes and brackets, and the last word is not a common abbreviation.
    public var endsSentence: Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "\"'”’)]}"))
        guard let last = trimmed.last, ".?!".contains(last) else { return false }
        if trimmed.hasSuffix("...") || trimmed.hasSuffix("…") { return false }
        let lastWord = trimmed.split(separator: " ").last.map { $0.lowercased() } ?? ""
        return !Self.abbreviations.contains(lastWord)
    }
}

/// A view of one line: its key, its audio so far, and where it sits in the stream.
public struct ChunkSnapshot: Sendable, Equatable {
    public let key: String
    public let samples: [Float]
    /// Sample offset of the line's first sample from the stream's start.
    public let startSample: Int
    /// Sample offset one past the line's last sample.
    public let endSample: Int
}

public enum ChunkEvent: Sendable, Equatable {
    case partial(ChunkSnapshot)
    case final(ChunkSnapshot)

    public var snapshot: ChunkSnapshot {
        switch self {
        case .partial(let s), .final(let s): s
        }
    }

    public var isFinal: Bool {
        if case .final = self { return true }
        return false
    }
}

public final class Chunker {
    public let stream: AudioStream
    public let config: ChunkerConfig

    private var nextSeq = 0
    private var consumed = 0
    private var pendingFrame: [Float] = []
    private var preRollBuffer: [Float] = []
    private var noiseFloor: Float = 0.002

    private struct OpenLine {
        var key: String
        var samples: [Float]
        var start: Int
        var silentSamples: Int
        var sinceLastPartial: Int
        var voiced: Int
        /// One past the last voiced frame (stream offset).
        var lastVoicedEnd: Int
        /// The latest partial emitted covered audio up to here.
        var partialThrough: Int
        /// A probe partial was sent during the current pause.
        var probed: Bool
        /// Pauses of at least `sentencePause` inside the line, oldest first.
        var pauses: [Pause] = []

        var end: Int { start + samples.count }
    }
    private var open: OpenLine?

    /// A pause inside an open line: speech ended at `voicedEnd` and started again at `resumeAt`.
    private struct Pause {
        var voicedEnd: Int
        var resumeAt: Int
    }
    private static let maxPauses = 32

    public init(stream: AudioStream, config: ChunkerConfig = ChunkerConfig()) {
        self.stream = stream
        self.config = config
    }

    /// Sample offset where the open line starts, or nil when none is open.
    public var openChunkStart: Int? { open?.start }

    /// The open line's key, or nil.
    public var openChunkKey: String? { open?.key }

    /// True while a line is open and the speaker is quiet, i.e. when a
    /// `LineHint` can close it.
    public var isPausing: Bool { (open?.silentSamples ?? 0) > 0 }

    /// Samples consumed so far (the next sample's offset), pending frame excluded.
    public var consumedSamples: Int { consumed }

    /// Feeds samples; returns any partials and finals they complete, in order.
    /// `hint` is the open line's latest text, used by the sentence rule.
    public func append(_ samples: [Float], hint: LineHint? = nil) -> [ChunkEvent] {
        var events: [ChunkEvent] = []
        pendingFrame.append(contentsOf: samples)
        while pendingFrame.count >= config.frameSamples {
            let frame = Array(pendingFrame.prefix(config.frameSamples))
            pendingFrame.removeFirst(config.frameSamples)
            events.append(contentsOf: process(frame: frame, hint: hint))
        }
        return events
    }

    /// Closes any open line (on stop or end of file).
    public func flush() -> [ChunkEvent] {
        var events: [ChunkEvent] = []
        if !pendingFrame.isEmpty {
            let frame = pendingFrame
            pendingFrame = []
            events.append(contentsOf: process(frame: frame, hint: nil))
        }
        if let closed = close() { events.append(closed) }
        return events
    }

    /// A speaker change at `atSample` (tunable-line-segmentation design.md
    /// decision 2): the open line ends there and the rest of its audio
    /// starts a new line under a new key. Nothing happens when no line is
    /// open, when `atSample` is not inside the open line, or when it is
    /// within `minCutLength` of the line's start (the line simply belongs
    /// to the new voice).
    public func cut(atSample: Int) -> [ChunkEvent] {
        guard var line = open,
              atSample >= line.start + config.samples(config.minCutLength),
              atSample < line.end
        else { return [] }
        let split = atSample - line.start
        let head = ChunkSnapshot(key: line.key, samples: Array(line.samples[..<split]), startSample: line.start, endSample: atSample)
        let rest = Array(line.samples[split...])
        line.key = nextKey()
        line.samples = rest
        line.start = atSample
        line.silentSamples = min(line.silentSamples, rest.count)
        line.voiced = max(config.frameSamples, min(line.voiced, rest.count))
        line.sinceLastPartial = config.samples(config.partialInterval)   // a partial follows on the next speech frame
        line.partialThrough = atSample
        line.probed = false
        line.pauses.removeAll { $0.voicedEnd < atSample }
        open = line
        return [.final(head)]
    }

    /// A late sentence hint (sentence-end-late-cut): when `hint` is for the
    /// open line, ends a sentence, and covers a remembered pause but not
    /// the speech after it, the line is cut at that pause: just before the
    /// next words (keeping the pre-roll), never before the sentence's last
    /// word. Otherwise nothing happens.
    public func lateSentenceCut(hint: LineHint) -> [ChunkEvent] {
        guard let line = open, hint.key == line.key, hint.endsSentence else { return [] }
        let slack = config.frameSamples
        guard let pause = line.pauses.last(where: {
            hint.throughSample >= $0.voicedEnd - slack && hint.throughSample <= $0.resumeAt + slack
        }) else { return [] }
        return cut(atSample: max(pause.voicedEnd, pause.resumeAt - config.samples(config.preRoll)))
    }

    private func nextKey() -> String {
        defer { nextSeq += 1 }
        return "\(stream.rawValue)-\(nextSeq)"
    }

    private func process(frame: [Float], hint: LineHint?) -> [ChunkEvent] {
        let frameStart = consumed
        consumed += frame.count
        let rms = Self.rms(frame)
        let speech = rms >= max(config.minSpeechRMS, noiseFloor * config.noiseMultiple)
        if !speech {
            // Track the floor only on quiet frames, slowly, so speech never raises it.
            noiseFloor = noiseFloor * 0.95 + rms * 0.05
        }

        var events: [ChunkEvent] = []
        if var line = open {
            line.samples.append(contentsOf: frame)
            line.sinceLastPartial += frame.count
            if speech {
                if line.silentSamples >= config.samples(config.sentencePause) {
                    line.pauses.append(Pause(voicedEnd: line.lastVoicedEnd, resumeAt: frameStart))
                    if line.pauses.count > Self.maxPauses { line.pauses.removeFirst() }
                }
                line.silentSamples = 0
                line.voiced += frame.count
                line.lastVoicedEnd = consumed
                line.probed = false
            } else {
                line.silentSamples += frame.count
            }
            open = line
            if line.silentSamples >= config.samples(config.pauseToClose) || line.samples.count >= config.samples(config.maxChunk) {
                if let closed = close() { events.append(closed) }
            } else if !speech, line.silentSamples >= config.samples(config.sentencePause), let hint, sentenceEnds(line, hint) {
                if let closed = close() { events.append(closed) }
            } else if speech && line.sinceLastPartial >= config.samples(config.partialInterval) {
                // Only while words are still coming: a partial during the
                // trailing pause would just repeat the text already sent.
                events.append(partial(&line))
            } else if !speech, !line.probed, line.silentSamples >= config.samples(config.probeAfter), line.partialThrough < line.lastVoicedEnd {
                line.probed = true
                events.append(partial(&line))
            }
        } else if speech {
            let lead = preRollBuffer
            let start = frameStart - lead.count
            open = OpenLine(
                key: nextKey(), samples: lead + frame, start: start, silentSamples: 0,
                sinceLastPartial: lead.count + frame.count, voiced: frame.count,
                lastVoicedEnd: consumed, partialThrough: start, probed: false
            )
            preRollBuffer = []
        }

        if open == nil {
            preRollBuffer.append(contentsOf: frame)
            let keep = config.samples(config.preRoll)
            if preRollBuffer.count > keep { preRollBuffer.removeFirst(preRollBuffer.count - keep) }
        }
        return events
    }

    /// The hint is for this line, covers its last words, and ends a sentence.
    private func sentenceEnds(_ line: OpenLine, _ hint: LineHint) -> Bool {
        hint.key == line.key && hint.throughSample >= line.lastVoicedEnd - config.frameSamples && hint.endsSentence
    }

    private func partial(_ line: inout OpenLine) -> ChunkEvent {
        line.sinceLastPartial = 0
        line.partialThrough = line.end
        open = line
        return .partial(snapshot(line))
    }

    private func close() -> ChunkEvent? {
        guard let line = open else { return nil }
        open = nil
        // Trailing silence is dropped from the line; it carries no words and
        // would push ended_at past the last one.
        let trimmed = Array(line.samples.dropLast(min(line.silentSamples, line.samples.count)))
        guard line.voiced >= config.samples(config.minChunk) else { return nil }
        return .final(ChunkSnapshot(key: line.key, samples: trimmed, startSample: line.start, endSample: line.start + trimmed.count))
    }

    private func snapshot(_ line: OpenLine) -> ChunkSnapshot {
        ChunkSnapshot(key: line.key, samples: line.samples, startSample: line.start, endSample: line.end)
    }

    static func rms(_ frame: [Float]) -> Float {
        guard !frame.isEmpty else { return 0 }
        var sum: Float = 0
        for s in frame { sum += s * s }
        return (sum / Float(frame.count)).squareRoot()
    }
}
