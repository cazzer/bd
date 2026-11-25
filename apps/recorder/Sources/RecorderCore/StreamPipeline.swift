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

import Foundation

public actor StreamPipeline {
    public let stream: AudioStream
    private let streamStart: Date
    private let sampleRate: Double
    private let engine: @Sendable () async -> any Transcriber
    private let sink: @Sendable (PendingUtterance) async -> Void
    private let onError: @Sendable (String) -> Void

    private var queue: [ChunkEvent] = []
    private var running = false
    private var lastPartialText: [String: String] = [:]
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []

    public init(
        stream: AudioStream,
        streamStart: Date,
        sampleRate: Double = transcriptionSampleRate,
        engine: @escaping @Sendable () async -> any Transcriber,
        sink: @escaping @Sendable (PendingUtterance) async -> Void,
        onError: @escaping @Sendable (String) -> Void = { _ in }
    ) {
        self.stream = stream
        self.streamStart = streamStart
        self.sampleRate = sampleRate
        self.engine = engine
        self.sink = sink
        self.onError = onError
    }

    public func handle(_ events: [ChunkEvent]) {
        for event in events { enqueue(event) }
        if !running && !queue.isEmpty {
            running = true
            Task { await self.drain() }
        }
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
        do {
            text = TextCleanup.clean(try await transcriber.transcribe(snap.samples, final: event.isFinal))
        } catch {
            onError("\(transcriber.engineName) failed on \(snap.key): \(error.localizedDescription)")
        }
        if event.isFinal {
            let fallback = lastPartialText.removeValue(forKey: snap.key)
            guard let finalText = text ?? fallback else { return }
            text = finalText
        } else {
            guard let partialText = text else { return }
            lastPartialText[snap.key] = partialText
        }
        await sink(PendingUtterance(
            key: snap.key,
            stream: stream,
            text: text!,
            occurredAt: streamStart.addingTimeInterval(Double(snap.startSample) / sampleRate),
            endedAt: streamStart.addingTimeInterval(Double(snap.endSample) / sampleRate),
            final: event.isFinal
        ))
    }
}
