// Chunk events → engine → cleaned text → a PendingUtterance with
// wall-clock times. One pipeline per stream, each with its own serial
// queue, so a slow transcription delays only its own stream (design.md
// decision 4).
//
// The queue coalesces: a newer partial for a chunk replaces a queued one,
// and a final drops every queued partial for its chunk, so a pipeline that
// falls behind skips straight to the freshest text instead of replaying
// stale partials. The engine is fetched per job, so a recording moves from
// the fallback engine to Whisper as soon as the model is ready.
//
// A final that transcribes to nothing (or fails) falls back to the chunk's
// last partial text, so a segment that was shown as partial is always
// closed; a chunk that never produced text is dropped.
//
// `PipelineHooks` (add-speaker-diarization) let a call attach a speaker
// labeller (system audio) and the echo filter (both streams) without the
// pipeline knowing about either. With no hooks it behaves as before:
// every line takes its stream's default speaker.
//
// Uncertain words (transcript-word-confidence): on a final the engine's
// word scores are reduced to the uncertain words in the delivered text
// (`UncertainWords.select`), and the `clip` hook writes a short clip for
// each. Partials, and a final that fell back to its partial's text, carry
// none.

import Foundation

public struct PipelineHooks: Sendable {
    /// The speaker for a line over a chunk's sample range; `final` is
    /// false for a partial. Nil hook: the stream's default speaker.
    public var speaker: (@Sendable (_ range: Range<Int>, _ final: Bool) async -> String)?
    /// Whether a finished line may be delivered. Nil hook: always.
    public var admit: (@Sendable (PendingUtterance) async -> Bool)?
    /// A final was queued for transcription (key, chunk start time).
    public var finalQueued: (@Sendable (String, Date) async -> Void)?
    /// A final was delivered or dropped.
    public var finalSettled: (@Sendable (String) async -> Void)?
    /// Writes the clip for an uncertain word of a final (key, word, the
    /// chunk's samples) and returns its absolute path. Nil hook: no clips.
    public var clip: (@Sendable (String, UncertainWord, [Float]) async -> String?)?

    public init(
        speaker: (@Sendable (Range<Int>, Bool) async -> String)? = nil,
        admit: (@Sendable (PendingUtterance) async -> Bool)? = nil,
        finalQueued: (@Sendable (String, Date) async -> Void)? = nil,
        finalSettled: (@Sendable (String) async -> Void)? = nil,
        clip: (@Sendable (String, UncertainWord, [Float]) async -> String?)? = nil
    ) {
        self.clip = clip
        self.speaker = speaker
        self.admit = admit
        self.finalQueued = finalQueued
        self.finalSettled = finalSettled
    }
}

public actor StreamPipeline {
    public let stream: AudioStream
    public private(set) var streamStart: Date
    private let sampleRate: Double
    private let engine: @Sendable () async -> any Transcriber
    private let sink: @Sendable (PendingUtterance) async -> Void
    private let onError: @Sendable (String) -> Void
    private let hooks: PipelineHooks
    private let uncertainty: UncertaintyConfig

    private var queue: [ChunkEvent] = []
    private var running = false
    private var lastPartialText: [String: String] = [:]
    private var lastPartialThrough: [String: Int] = [:]
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []

    public init(
        stream: AudioStream,
        streamStart: Date,
        sampleRate: Double = transcriptionSampleRate,
        engine: @escaping @Sendable () async -> any Transcriber,
        sink: @escaping @Sendable (PendingUtterance) async -> Void,
        onError: @escaping @Sendable (String) -> Void = { _ in },
        hooks: PipelineHooks = PipelineHooks(),
        uncertainty: UncertaintyConfig = UncertaintyConfig()
    ) {
        self.hooks = hooks
        self.uncertainty = uncertainty
        self.stream = stream
        self.streamStart = streamStart
        self.sampleRate = sampleRate
        self.engine = engine
        self.sink = sink
        self.onError = onError
    }

    /// Moves the stream's clock (decision 7): wall-clock time of sample 0.
    /// Called before the first event, once capture has actually started.
    public func anchor(at start: Date) {
        streamStart = start
    }

    /// Stream sample offset of a wall-clock time.
    public func sample(at time: Date) -> Int {
        Int((time.timeIntervalSince(streamStart) * sampleRate).rounded())
    }

    /// Wall-clock time of a stream sample offset.
    public func time(ofSample offset: Int) -> Date {
        streamStart.addingTimeInterval(Double(offset) / sampleRate)
    }

    public func handle(_ events: [ChunkEvent]) async {
        for event in events {
            enqueue(event)
            if event.isFinal, let queued = hooks.finalQueued {
                await queued(event.snapshot.key, time(ofSample: event.snapshot.startSample))
            }
        }
        if !running && !queue.isEmpty {
            running = true
            Task { await self.drain() }
        }
    }

    /// The latest partial text for a line still open, and where its audio
    /// ended (tunable-line-segmentation: the chunker's sentence rule).
    public func latestPartial(for key: String) -> LineHint? {
        guard let text = lastPartialText[key], let through = lastPartialThrough[key] else { return nil }
        return LineHint(key: key, text: text, throughSample: through)
    }

    /// Returns once every queued job has been transcribed and sunk.
    public func waitUntilIdle() async {
        if !running && queue.isEmpty { return }
        await withCheckedContinuation { idleWaiters.append($0) }
    }

    private func enqueue(_ event: ChunkEvent) {
        let key = event.snapshot.key
        queue.removeAll { !$0.isFinal && $0.snapshot.key == key }
        queue.append(event)
    }

    private func drain() async {
        while !queue.isEmpty {
            let event = queue.removeFirst()
            await process(event)
        }
        running = false
        let waiters = idleWaiters
        idleWaiters = []
        for w in waiters { w.resume() }
    }

    private func process(_ event: ChunkEvent) async {
        let snap = event.snapshot
        let transcriber = await engine()
        var text: String?
        var words: [TranscribedWord] = []
        do {
            let result = try await transcriber.transcribeWords(snap.samples, final: event.isFinal)
            text = TextCleanup.clean(result.text)
            if text != nil { words = result.words }
        } catch {
            onError("\(transcriber.engineName) failed on \(snap.key): \(error.localizedDescription)")
        }
        if event.isFinal {
            let fallback = lastPartialText.removeValue(forKey: snap.key)
            lastPartialThrough.removeValue(forKey: snap.key)
            guard let finalText = text ?? fallback else {
                await hooks.finalSettled?(snap.key)
                return
            }
            text = finalText
        } else {
            guard let partialText = text else { return }
            lastPartialText[snap.key] = partialText
            lastPartialThrough[snap.key] = snap.endSample
        }
        let range = snap.startSample..<snap.endSample
        let speaker = await hooks.speaker?(range, event.isFinal) ?? stream.speaker
        var uncertain: [UncertainWord] = []
        if event.isFinal, !words.isEmpty {
            uncertain = UncertainWords.select(words, in: text!, config: uncertainty)
            if uncertainty.clips, let clip = hooks.clip {
                for i in uncertain.indices { uncertain[i].clip = await clip(snap.key, uncertain[i], snap.samples) }
            }
        }
        let utterance = PendingUtterance(
            key: snap.key,
            stream: stream,
            text: text!,
            occurredAt: time(ofSample: snap.startSample),
            endedAt: time(ofSample: snap.endSample),
            final: event.isFinal,
            speaker: speaker,
            uncertain: uncertain
        )
        let admitted = await hooks.admit?(utterance) ?? true
        if admitted { await sink(utterance) }
        if event.isFinal { await hooks.finalSettled?(snap.key) }
    }
}
