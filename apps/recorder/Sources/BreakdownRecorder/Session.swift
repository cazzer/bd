// One recording: per-stream capture → chunker → pipeline → deliverer.
// Samples flow through an AsyncStream per stream so they reach the chunker
// in capture order; each stream's chunker lives inside its own consumer
// task. Shared by the menu (live capture) and file mode (a file fed as one
// stream).

import Foundation
import RecorderCore

struct Paths {
    static let support: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("Breakdown Recorder", isDirectory: true)
    static let models = support.appendingPathComponent("models", isDirectory: true)
    static let vocabulary = support.appendingPathComponent("vocabulary.json")
}

/// Feeds one stream's samples, in order, through a chunker into a pipeline.
final class StreamRunner: Sendable {
    let stream: AudioStream
    let continuation: AsyncStream<[Float]>.Continuation
    private let consumer: Task<Void, Never>

    init(stream: AudioStream, pipeline: StreamPipeline, chunkerConfig: ChunkerConfig = ChunkerConfig()) {
        self.stream = stream
        let (samples, continuation) = AsyncStream<[Float]>.makeStream(bufferingPolicy: .unbounded)
        self.continuation = continuation
        consumer = Task {
            let chunker = Chunker(stream: stream, config: chunkerConfig)
            for await batch in samples {
                let events = chunker.append(batch)
                if !events.isEmpty { await pipeline.handle(events) }
            }
            await pipeline.handle(chunker.flush())
            await pipeline.waitUntilIdle()
        }
    }

    /// Ends input and waits until every chunk has been transcribed and handed on.
    func finish() async {
        continuation.finish()
        await consumer.value
    }
}

/// The open meeting, remembered so a crash can be closed out on next launch.
struct OpenMeetingRecord: Codable {
    var id: UUID
    var title: String
    var mode: String
    var startedAt: Date
    var lastActivityAt: Date

    static let key = "openMeeting"

    static func load() -> OpenMeetingRecord? {
        guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(OpenMeetingRecord.self, from: data)
    }

    func save() {
        if let data = try? JSONEncoder().encode(self) { UserDefaults.standard.set(data, forKey: Self.key) }
    }

    static func clear() { UserDefaults.standard.removeObject(forKey: key) }
}

func meetingTitle(mode: MeetingMode, at date: Date) -> String {
    let when = date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    return "\(mode == .call ? "Call" : "Solo brainstorm") · \(when)"
}
