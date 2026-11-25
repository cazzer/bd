// Feeds one stream's samples, in capture order, through a Chunker into a
// StreamPipeline. Samples arrive on an AsyncStream; the chunker lives in
// the consumer task, so it sees them strictly in order.
//
// add-speaker-diarization adds three things here, because this is the one
// place that sees every sample of a stream in order:
//   - the clock (design.md decision 7): a live stream anchors its
//     pipeline's clock at the moment its first samples arrive, minus their
//     duration, instead of when the pipeline was built, so capture
//     start-up delay no longer skews one stream against the other;
//   - the diarization feed (system audio): the same samples, in the same
//     order, so diarizer and chunker share sample offsets;
//   - the open-chunk report for the echo filter: when the chunker has a
//     chunk open, and since when.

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
        onOpenChunk: (@Sendable (Date?) async -> Void)? = nil
    ) {
        self.stream = stream
        let (samples, continuation) = AsyncStream<[Float]>.makeStream(bufferingPolicy: .unbounded)
        self.continuation = continuation
        let sampleRate = Double(chunkerConfig.sampleRate)
        consumer = Task {
            let chunker = Chunker(stream: stream, config: chunkerConfig)
            var first = true
            var reportedOpen: Int?? = .none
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
                await diarization?.append(batch)
                let events = chunker.append(batch)
                if !events.isEmpty { await pipeline.handle(events) }
                await reportOpen()
            }
            // Settle the diarizer first so the last finals get settled labels.
            await diarization?.finish()
            await pipeline.handle(chunker.flush())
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
