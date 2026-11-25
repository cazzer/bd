// Voice-activity chunking (design.md decision 4). One Chunker per stream
// cuts 16 kHz mono audio into chunks: a chunk opens when speech starts
// (with a short pre-roll so the first syllable is not clipped) and closes
// after `silenceToClose` of quiet or at `maxChunk` of continuous speech.
// One chunk is one segment, keyed `<stream>-<seq>`.
//
// While a chunk is open, every `partialInterval` of new audio yields a
// `.partial` with the whole chunk so far; closing yields one `.final`.
// Times are sample offsets from the stream's start, so wall-clock
// `occurred_at` is when the words were spoken, not when they were
// transcribed.
//
// Speech detection is energy-based: a 100 ms frame is speech when its RMS
// clears both an absolute floor and a multiple of a slowly tracked noise
// floor. That adapts to a quiet mic and a loud call alike without a model.
// Not thread-safe: the owning actor serializes calls.

public struct ChunkerConfig: Sendable, Equatable {
    public var sampleRate: Int = 16_000
    public var frameSamples: Int = 1_600
    public var minSpeechRMS: Float = 0.004
    public var noiseMultiple: Float = 3.0
    public var silenceToClose: Double = 0.6
    public var maxChunk: Double = 20
    public var partialInterval: Double = 1.5
    public var preRoll: Double = 0.3
    /// A chunk with less voiced audio than this when it closes is dropped as a click or a cough.
    public var minChunk: Double = 0.3

    public init() {}
}

/// A view of one chunk: its key, its audio so far, and where it sits in the stream.
public struct ChunkSnapshot: Sendable, Equatable {
    public let key: String
    public let samples: [Float]
    /// Sample offset of the chunk's first sample from the stream's start.
    public let startSample: Int
    /// Sample offset one past the chunk's last sample.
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

    private typealias OpenChunk = (key: String, samples: [Float], start: Int, silentSamples: Int, sinceLastPartial: Int, voiced: Int)
    private var open: OpenChunk?

    public init(stream: AudioStream, config: ChunkerConfig = ChunkerConfig()) {
        self.stream = stream
        self.config = config
    }

    /// Sample offset where the open chunk starts, or nil when none is open.
    public var openChunkStart: Int? { open?.start }

    /// Samples consumed so far (the next sample's offset), pending frame excluded.
    public var consumedSamples: Int { consumed }

    /// Feeds samples; returns any partials and finals they complete, in order.
    public func append(_ samples: [Float]) -> [ChunkEvent] {
        var events: [ChunkEvent] = []
        pendingFrame.append(contentsOf: samples)
        while pendingFrame.count >= config.frameSamples {
            let frame = Array(pendingFrame.prefix(config.frameSamples))
            pendingFrame.removeFirst(config.frameSamples)
            events.append(contentsOf: process(frame: frame))
        }
        return events
    }

    /// Closes any open chunk (on stop or end of file).
    public func flush() -> [ChunkEvent] {
        var events: [ChunkEvent] = []
        if !pendingFrame.isEmpty {
            let frame = pendingFrame
            pendingFrame = []
            events.append(contentsOf: process(frame: frame))
        }
        if let closed = close() { events.append(closed) }
        return events
    }

    private func samples(_ seconds: Double) -> Int { Int(seconds * Double(config.sampleRate)) }

    private func process(frame: [Float]) -> [ChunkEvent] {
        let frameStart = consumed
        consumed += frame.count
        let rms = Self.rms(frame)
        let speech = rms >= max(config.minSpeechRMS, noiseFloor * config.noiseMultiple)
        if !speech {
            // Track the floor only on quiet frames, slowly, so speech never raises it.
            noiseFloor = noiseFloor * 0.95 + rms * 0.05
        }

        var events: [ChunkEvent] = []
        if var chunk = open {
            chunk.samples.append(contentsOf: frame)
            chunk.silentSamples = speech ? 0 : chunk.silentSamples + frame.count
            chunk.sinceLastPartial += frame.count
            if speech { chunk.voiced += frame.count }
            open = chunk
            if chunk.silentSamples >= samples(config.silenceToClose) || chunk.samples.count >= samples(config.maxChunk) {
                if let closed = close() { events.append(closed) }
            } else if speech && chunk.sinceLastPartial >= samples(config.partialInterval) {
                // Only while words are still coming: a partial during the
                // trailing pause would just repeat the text the final is
                // about to send.
                open?.sinceLastPartial = 0
                events.append(.partial(snapshot(chunk)))
            }
        } else if speech {
            let key = "\(stream.rawValue)-\(nextSeq)"
            nextSeq += 1
            let lead = preRollBuffer
            open = (key: key, samples: lead + frame, start: frameStart - lead.count, silentSamples: 0, sinceLastPartial: lead.count + frame.count, voiced: frame.count)
            preRollBuffer = []
        }

        if open == nil {
            preRollBuffer.append(contentsOf: frame)
            let keep = samples(config.preRoll)
            if preRollBuffer.count > keep { preRollBuffer.removeFirst(preRollBuffer.count - keep) }
        }
        return events
    }

    private func close() -> ChunkEvent? {
        guard let chunk = open else { return nil }
        open = nil
        // Trailing silence is dropped from the chunk; it carries no words and
        // would push ended_at past the last one.
        let trimmed = Array(chunk.samples.dropLast(min(chunk.silentSamples, chunk.samples.count)))
        guard chunk.voiced >= samples(config.minChunk) else { return nil }
        return .final(ChunkSnapshot(key: chunk.key, samples: trimmed, startSample: chunk.start, endSample: chunk.start + trimmed.count))
    }

    private func snapshot(_ chunk: OpenChunk) -> ChunkSnapshot {
        ChunkSnapshot(key: chunk.key, samples: chunk.samples, startSample: chunk.start, endSample: chunk.start + chunk.samples.count)
    }

    static func rms(_ frame: [Float]) -> Float {
        guard !frame.isEmpty else { return 0 }
        var sum: Float = 0
        for s in frame { sum += s * s }
        return (sum / Float(frame.count)).squareRoot()
    }
}
