// Speaker labels on system audio (add-speaker-diarization, design.md
// decisions 1, 3, 4). A diarization engine sits behind `SpeakerDiarizer`
// so this module never names a model and tests drive it with a script.
//
// `SpeakerTimeline` turns the engine's anonymous voice indexes into the
// meeting's labels, `speaker-1`, `speaker-2`, … numbered from 1 in the
// order voices are first heard and never renumbered. A voice is numbered
// when a change to it is emitted (a second of speech) or when a final line
// is mostly that voice, never for a diarizer blip that owns no line. It answers "who spoke
// over this range" for a transcribed line and publishes `SpeakerChange`
// events for line forming.
//
// Everything is in stream sample offsets (16 kHz), the same coordinates
// the Chunker uses, because both are fed by the same StreamRunner from
// the same samples. `DiarizationFeed` keeps them aligned when the model
// becomes ready partway through a meeting.
//
// Finalized output never changes; tentative output is replaced by every
// update. A label for a final waits (bounded) for the range to be
// finalized; a partial takes whatever is known now.

import Foundation

/// One run of one voice, in stream sample offsets.
public struct DiarizedSpan: Sendable, Equatable {
    /// The engine's speaker index. Not a label.
    public let voice: Int
    public let startSample: Int
    public let endSample: Int

    public init(voice: Int, startSample: Int, endSample: Int) {
        self.voice = voice
        self.startSample = startSample
        self.endSample = endSample
    }

    public var length: Int { endSample - startSample }

    func shifted(by offset: Int) -> DiarizedSpan {
        DiarizedSpan(voice: voice, startSample: startSample + offset, endSample: endSample + offset)
    }
}

/// What one engine call learned. Finalized spans cover new audio only.
public struct DiarizerOutput: Sendable, Equatable {
    public let finalized: [DiarizedSpan]
    /// The provisional tail; replaces the previous call's tentative spans.
    public let tentative: [DiarizedSpan]
    /// Every sample before this offset is settled.
    public let finalizedThrough: Int

    public init(finalized: [DiarizedSpan], tentative: [DiarizedSpan], finalizedThrough: Int) {
        self.finalized = finalized
        self.tentative = tentative
        self.finalizedThrough = finalizedThrough
    }

    func shifted(by offset: Int) -> DiarizerOutput {
        DiarizerOutput(
            finalized: finalized.map { $0.shifted(by: offset) },
            tentative: tentative.map { $0.shifted(by: offset) },
            finalizedThrough: finalizedThrough + offset
        )
    }
}

/// A streaming speaker diarization engine for one stream of one meeting.
public protocol SpeakerDiarizer: AnyObject, Sendable {
    /// Shown in the menu, e.g. "Sortformer".
    var engineName: String { get }
    /// Feeds 16 kHz mono samples; offsets in the output count from this
    /// diarizer's first sample.
    func append(_ samples: [Float]) async throws -> DiarizerOutput?
    /// Settles everything fed so far (end of meeting or file).
    func finish() async throws -> DiarizerOutput?
}

/// The voice on system audio changed. Finalized only, in sample order.
public struct SpeakerChange: Sendable, Equatable {
    /// Always `.system`: the microphone is always `me`.
    public let stream: AudioStream
    /// Where `to` starts, as a stream sample offset (16 kHz).
    public let atSample: Int
    /// The previous voice; nil for the first voice of the meeting.
    public let from: String?
    /// The new voice, `speaker-<n>`.
    public let to: String

    public init(stream: AudioStream, atSample: Int, from: String?, to: String) {
        self.stream = stream
        self.atSample = atSample
        self.from = from
        self.to = to
    }
}

public struct SpeakerTimelineConfig: Sendable, Equatable {
    public var sampleRate: Int = 16_000
    /// A different, already-numbered voice must hold this long before a
    /// change is emitted (and a line is cut). 0.6 s rather than 0.3 s: on
    /// a real call, 0.3 s let diarizer flicker inside one person's speech
    /// cut lines into mislabelled fragments (tunable-line-segmentation, 3.2).
    public var minTurn: Double = 0.6
    /// A voice with no number yet must hold this long before a change to it
    /// is emitted (and it gets its number). Longer than `minTurn` because
    /// the diarizer's false alarms run up to about a second, and a number
    /// given to one would leave a gap in the labels. A shorter new voice
    /// still gets its number from the first final line it dominates.
    public var minTurnForNewVoice: Double = 1.0
    /// How long a final waits for its range to be finalized.
    public var finalLabelTimeout: Double = 2
    /// Finalized spans older than this behind the newest are forgotten.
    /// Generous on purpose: transcription can fall far behind diarization
    /// (a slow engine, or replay at max speed), and a line looked up after
    /// its spans were dropped would come back `others`. Two hours of spans
    /// is a few MB.
    public var retention: Double = 7_200

    public init() {}

    func samples(_ seconds: Double) -> Int { Int(seconds * Double(sampleRate)) }
}

/// The label for a system line when no voice is known.
public let unlabelledSystemSpeaker = AudioStream.system.speaker

public actor SpeakerTimeline {
    public let config: SpeakerTimelineConfig
    public nonisolated let changes: AsyncStream<SpeakerChange>
    private let changeContinuation: AsyncStream<SpeakerChange>.Continuation

    /// True while a diarizer is attached and working; false means every
    /// lookup answers nil at once instead of waiting.
    public private(set) var isLive = false
    public private(set) var finalizedThrough = 0
    public private(set) var emitted: [SpeakerChange] = []

    private var finalized: [DiarizedSpan] = []
    private var tentative: [DiarizedSpan] = []
    private var labels: [Int: String] = [:]
    private var nextNumber = 1
    private var currentVoice: Int?
    private var candidate: (voice: Int, start: Int, length: Int)?
    private var waiters: [UUID: (target: Int, continuation: CheckedContinuation<Bool, Never>)] = [:]

    public init(config: SpeakerTimelineConfig = SpeakerTimelineConfig()) {
        self.config = config
        (changes, changeContinuation) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
    }

    public func setLive(_ live: Bool) {
        isLive = live
        if !live { resumeWaiters(all: true) }
    }

    /// The diarizer has settled everything it will: every range counts as
    /// finalized from now on, waiters are released, and the change stream
    /// ends. Lookups keep answering from what is known.
    public func finish() {
        finalizedThrough = Int.max
        tentative = []
        resumeWaiters(all: true)
        changeContinuation.finish()
    }

    /// Folds one engine update in. Spans must arrive in sample order.
    public func ingest(_ output: DiarizerOutput) {
        for span in output.finalized where span.length > 0 {
            if let last = finalized.last, last.voice == span.voice, span.startSample <= last.endSample {
                finalized[finalized.count - 1] = DiarizedSpan(voice: last.voice, startSample: last.startSample, endSample: max(last.endSample, span.endSample))
            } else {
                finalized.append(span)
            }
            track(span)
        }
        tentative = output.tentative.filter { $0.length > 0 && $0.endSample > output.finalizedThrough }
        finalizedThrough = max(finalizedThrough, output.finalizedThrough)
        let horizon = finalizedThrough - config.samples(config.retention)
        if let first = finalized.first, first.endSample < horizon {
            finalized.removeAll { $0.endSample < horizon }
        }
        resumeWaiters(all: false)
    }

    /// The label of the voice heard most over `range`, or nil when no voice
    /// is known there. `final` also numbers a voice heard there that has no
    /// label yet (its line is real enough to keep); a partial never does.
    public func label(over range: Range<Int>, final: Bool) -> String? {
        var overlap: [Int: Int] = [:]
        for span in finalized where span.endSample > range.lowerBound && span.startSample < range.upperBound {
            overlap[span.voice, default: 0] += min(span.endSample, range.upperBound) - max(span.startSample, range.lowerBound)
        }
        for span in tentative where span.endSample > range.lowerBound && span.startSample < range.upperBound {
            let lo = max(span.startSample, range.lowerBound, finalizedThrough)
            let hi = min(span.endSample, range.upperBound)
            if hi > lo { overlap[span.voice, default: 0] += hi - lo }
        }
        // Most overlap wins; ties go to the voice that already has a label, then the lower index.
        guard let voice = overlap.max(by: { a, b in
            if a.value != b.value { return a.value < b.value }
            if (labels[a.key] != nil) != (labels[b.key] != nil) { return labels[a.key] == nil }
            return a.key > b.key
        })?.key else { return nil }
        if let known = labels[voice] { return known }
        guard final else { return nil }
        assignNumber(voice)
        return labels[voice]
    }

    /// The speaker for a transcribed line: waits up to `finalLabelTimeout`
    /// for a final's range to settle, then falls back to `others`.
    public func speaker(for range: Range<Int>, final: Bool) async -> String {
        guard isLive else { return unlabelledSystemSpeaker }
        if final {
            _ = await waitFinalized(through: range.upperBound, timeout: config.finalLabelTimeout)
        }
        return label(over: range, final: final) ?? unlabelledSystemSpeaker
    }

    /// Changes emitted after the first `count` (a reader that remembers how many it has seen).
    public func changes(after count: Int) -> [SpeakerChange] {
        count < emitted.count ? Array(emitted[count...]) : []
    }

    /// Returns true once every sample before `through` is settled, false on
    /// timeout or when the diarizer goes away.
    public func waitFinalized(through: Int, timeout: Double) async -> Bool {
        if finalizedThrough >= through { return true }
        guard isLive else { return false }
        let id = UUID()
        let nanos = UInt64(max(0, timeout) * 1_000_000_000)
        return await withCheckedContinuation { continuation in
            waiters[id] = (through, continuation)
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: nanos)
                await self?.expire(id)
            }
        }
    }

    private func expire(_ id: UUID) {
        waiters.removeValue(forKey: id)?.continuation.resume(returning: false)
    }

    private func resumeWaiters(all: Bool) {
        for (id, waiter) in waiters where all || finalizedThrough >= waiter.target {
            waiters.removeValue(forKey: id)
            waiter.continuation.resume(returning: finalizedThrough >= waiter.target)
        }
    }

    private func assignNumber(_ voice: Int) {
        guard labels[voice] == nil else { return }
        labels[voice] = "speaker-\(nextNumber)"
        nextNumber += 1
    }

    /// Change detection over finalized spans: silence never resets the
    /// current voice, and a new voice must hold `minTurn` (summed across
    /// short gaps) before it counts.
    private func track(_ span: DiarizedSpan) {
        if span.voice == currentVoice {
            candidate = nil
            return
        }
        if let c = candidate, c.voice == span.voice {
            candidate = (c.voice, c.start, c.length + span.length)
        } else {
            candidate = (span.voice, span.startSample, span.length)
        }
        guard let c = candidate else { return }
        let needed = labels[c.voice] == nil ? config.minTurnForNewVoice : config.minTurn
        guard c.length >= config.samples(needed) else { return }
        assignNumber(c.voice)
        let change = SpeakerChange(stream: .system, atSample: c.start, from: currentVoice.flatMap { labels[$0] }, to: labels[c.voice]!)
        currentVoice = c.voice
        candidate = nil
        emitted.append(change)
        changeContinuation.yield(change)
    }
}

/// Feeds one stream's samples to a diarizer that may not be ready yet, and
/// its output into a timeline, keeping offsets in stream coordinates: a
/// diarizer attached after `n` samples have gone by reports offsets from
/// its own first sample, so they are shifted by `n`.
public actor DiarizationFeed {
    public let timeline: SpeakerTimeline
    private let provider: @Sendable () async -> (any SpeakerDiarizer)?
    private let onError: @Sendable (String) -> Void
    private var diarizer: (any SpeakerDiarizer)?
    private var base = 0
    private var consumed = 0
    private var failed = false

    public init(
        timeline: SpeakerTimeline,
        provider: @escaping @Sendable () async -> (any SpeakerDiarizer)?,
        onError: @escaping @Sendable (String) -> Void = { _ in }
    ) {
        self.timeline = timeline
        self.provider = provider
        self.onError = onError
    }

    public func append(_ samples: [Float]) async {
        defer { consumed += samples.count }
        guard !failed else { return }
        if diarizer == nil {
            guard let made = await provider() else { return }
            diarizer = made
            base = consumed
            await timeline.setLive(true)
        }
        guard let diarizer else { return }
        do {
            if let output = try await diarizer.append(samples) {
                await timeline.ingest(output.shifted(by: base))
            }
        } catch {
            fail("\(diarizer.engineName) failed: \(error.localizedDescription)")
        }
    }

    /// Settles the tail and ends the timeline's change stream.
    public func finish() async {
        if let diarizer, !failed {
            do {
                if let output = try await diarizer.finish() {
                    await timeline.ingest(output.shifted(by: base))
                }
            } catch {
                fail("\(diarizer.engineName) failed at the end: \(error.localizedDescription)")
            }
        }
        await timeline.finish()
    }

    private func fail(_ message: String) {
        failed = true
        onError(message + " — system lines are labelled 'others' for the rest of this meeting")
        Task { await timeline.setLive(false) }
    }
}
