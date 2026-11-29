// Feeds one stream's samples, in capture order, through a Chunker into a
// StreamPipeline. Samples arrive on an AsyncStream; the chunker lives in
// the consumer task, so it sees them strictly in order.
//
// add-speaker-diarization and tunable-line-segmentation add these here,
// because this is the one place that sees every sample of a stream in order:
//   - the clock (design.md decision 7): a live stream anchors its
//     pipeline's clock at the moment its first samples arrive, minus their
//     duration, instead of when the pipeline was built, so capture
//     start-up delay no longer skews one stream against the other;
//   - the diarization feed (system audio): the same samples, in the same
//     order, so diarizer and chunker share sample offsets;
//   - the open-chunk report for the echo filter: when the chunker has a
//     chunk open, and since when;
//   - speaker changes (system audio): after each diarization step, every
//     new `SpeakerChange` cuts the open line back to where the new voice
//     started, before the next samples are chunked;
//   - external cuts (the mic in a call): wall-clock times where call
//     lines started or ended, from the echo filter, cut the open mic line
//     so an echo never shares a line with the person's own words;
//   - the sentence hint: while the open line is in a pause, the
//     pipeline's latest partial for it, so the chunker can close the line
//     at a sentence end; once speech has resumed, the same partial arriving
//     late can still cut the line back at the pause (`lateSentenceCut`).

import Foundation

public enum StreamClock: Sendable, Equatable {
    /// Keep the pipeline's `streamStart` (file replay: every stream shares it).
    case fixed
    /// Anchor at the first samples' arrival (live capture).
    case firstSamples
}

public final class StreamRunner: Sendable {
    public let stream: AudioStream
    public let continuation: AsyncStream<[Float]>.Continuation
    private let consumer: Task<Void, Never>

    public init(
        stream: AudioStream,
        pipeline: StreamPipeline,
        chunkerConfig: ChunkerConfig = ChunkerConfig(),
        clock: StreamClock = .fixed,
        diarization: DiarizationFeed? = nil,
        onOpenChunk: (@Sendable (Date?) async -> Void)? = nil,
        externalCuts: (@Sendable () async -> [Date])? = nil,
        onProgress: (@Sendable (Date) async -> Void)? = nil,
        awaitPeer: (@Sendable (Date) async -> Void)? = nil,
        onLineEnd: (@Sendable (Date) async -> Void)? = nil
    ) {
        self.stream = stream
        let (samples, continuation) = AsyncStream<[Float]>.makeStream(bufferingPolicy: .unbounded)
        self.continuation = continuation
        let sampleRate = Double(chunkerConfig.sampleRate)
        consumer = Task {
            let chunker = Chunker(stream: stream, config: chunkerConfig)
            var first = true
            var reportedOpen: Int?? = .none
            var changesSeen = 0
            var fed = 0
            var pendingCuts: [Int] = []
            func hand(_ events: [ChunkEvent]) async {
                guard !events.isEmpty else { return }
                await pipeline.handle(events)
                if let onLineEnd {
                    for event in events where event.isFinal {
                        await onLineEnd(await pipeline.time(ofSample: event.snapshot.endSample))
                    }
                }
            }
            func reportOpen() async {
                guard let onOpenChunk else { return }
                let open = chunker.openChunkStart
                if case .some(let last) = reportedOpen, last == open { return }
                reportedOpen = .some(open)
                if let open { await onOpenChunk(await pipeline.time(ofSample: open)) } else { await onOpenChunk(nil) }
            }
            for await batch in samples {
                if first {
                    first = false
                    if clock == .firstSamples {
                        await pipeline.anchor(at: Date().addingTimeInterval(-Double(batch.count) / sampleRate))
                    }
                }
                if let diarization {
                    await diarization.append(batch)
                    let changes = await diarization.timeline.changes(after: changesSeen)
                    changesSeen += changes.count
                    for change in changes {
                        await hand(chunker.cut(atSample: change.atSample))
                    }
                }
                fed += batch.count
                if let awaitPeer { await awaitPeer(await pipeline.time(ofSample: fed)) }
                if let externalCuts {
                    for time in await externalCuts() { pendingCuts.append(await pipeline.sample(at: time)) }
                }
                var hint: LineHint?
                if chunker.isPausing, let key = chunker.openChunkKey {
                    hint = await pipeline.latestPartial(for: key)
                }
                await hand(chunker.append(batch, hint: hint))
                // A sentence hint that arrived after the speaker went on
                // cuts the line back at that pause (sentence-end-late-cut).
                if !chunker.isPausing, let key = chunker.openChunkKey, let late = await pipeline.latestPartial(for: key) {
                    await hand(chunker.lateSentenceCut(hint: late))
                }
                // External cuts apply once the chunker has passed them: a
                // boundary at or ahead of the audio seen so far would land
                // outside the open line and be lost.
                if !pendingCuts.isEmpty {
                    let due = pendingCuts.filter { $0 < chunker.consumedSamples }.sorted()
                    pendingCuts.removeAll { $0 < chunker.consumedSamples }
                    for at in due { await hand(chunker.cut(atSample: at)) }
                }
                await reportOpen()
                if let onProgress { await onProgress(await pipeline.time(ofSample: fed)) }
            }
            if let onProgress { await onProgress(.distantFuture) }
            // Settle the diarizer first so the last finals get settled labels.
            await diarization?.finish()
            await hand(chunker.flush())
            await reportOpen()
            await pipeline.waitUntilIdle()
        }
    }

    /// Ends input and waits until every chunk has been transcribed and handed on.
    public func finish() async {
        continuation.finish()
        await consumer.value
    }
}
