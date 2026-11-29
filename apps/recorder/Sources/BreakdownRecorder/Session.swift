// One recording: per-stream capture → StreamRunner (RecorderCore) →
// pipeline → deliverer. Shared by the menu (live capture) and file mode.

import Foundation
import RecorderCore

struct Paths {
    static let support: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("Breakdown Recorder", isDirectory: true)
    static let models = support.appendingPathComponent("models", isDirectory: true)
    /// Legacy fallback list, read only when settings.json has no `vocabulary.fallback`.
    static let legacyVocabulary = support.appendingPathComponent("vocabulary.json")
    static let settings = support.appendingPathComponent("settings.json")
    /// Uncertain-word clips, deleted after 7 days (transcript-word-confidence).
    static let clips = support.appendingPathComponent("clips", isDirectory: true)
}

/// One meeting's streams wired together (add-speaker-diarization): a
/// pipeline and runner per stream; on system audio, a diarization feed and
/// speaker timeline when a diarizer provider is given; in a call with both
/// streams, one echo filter between them. Shared by the menu and replay.
struct MeetingWiring {
    let runners: [AudioStream: StreamRunner]
    let echo: EchoFilter?
    let timeline: SpeakerTimeline?

    init(
        streams: [AudioStream],
        mode: MeetingMode,
        settings: RecorderSettings,
        startedAt: Date,
        meetingId: UUID,
        clips: ClipStore?,
        clock: StreamClock,
        engine: @escaping @Sendable () async -> any Transcriber,
        diarizers: DiarizerProvider?,
        sink: @escaping @Sendable (PendingUtterance) async -> Void,
        onError: @escaping @Sendable (String) -> Void
    ) {
        let echo: EchoFilter? = streams.contains(.mic) && streams.contains(.system) ? EchoFilter() : nil
        let timeline: SpeakerTimeline? = streams.contains(.system) && diarizers != nil ? SpeakerTimeline() : nil
        var runners: [AudioStream: StreamRunner] = [:]
        for stream in streams {
            var hooks = PipelineHooks()
            var feed: DiarizationFeed?
            var onOpen: (@Sendable (Date?) async -> Void)?
            var externalCuts: (@Sendable () async -> [Date])?
            var onProgress: (@Sendable (Date) async -> Void)?
            var awaitPeer: (@Sendable (Date) async -> Void)?
            var onLineEnd: (@Sendable (Date) async -> Void)?
            switch stream {
            case .system:
                if let timeline, let diarizers {
                    hooks.speaker = { range, final in await timeline.speaker(for: range, final: final) }
                    feed = DiarizationFeed(timeline: timeline, provider: { await diarizers.makeSession() }, onError: onError)
                }
                if let echo {
                    hooks.admit = { u in
                        await echo.systemLine(u)
                        return true
                    }
                    hooks.finalQueued = { key, start in await echo.systemFinalQueued(key: key, start: start) }
                    hooks.finalSettled = { key in await echo.systemFinalSettled(key: key) }
                    onOpen = { since in await echo.systemChunkOpen(since: since) }
                    onProgress = { time in await echo.systemProgress(through: time) }
                    onLineEnd = { time in await echo.systemLineEnded(at: time) }
                }
            case .mic:
                if let echo {
                    hooks.admit = { u in await echo.admit(u) }
                    externalCuts = { await echo.takeBoundaries() }
                    awaitPeer = { time in await echo.waitForSystem(through: time) }
                }
            }
            if let clips {
                hooks.clip = { key, word, chunk in
                    do {
                        return try clips.write(meeting: meetingId, key: key, word: word, chunk: chunk).path
                    } catch {
                        onError("clip for \(key) not written: \(error.localizedDescription)")
                        return nil
                    }
                }
            }
            let pipeline = StreamPipeline(
                stream: stream, streamStart: startedAt, engine: engine, sink: sink, onError: onError, hooks: hooks,
                uncertainty: UncertaintyConfig.resolved(settings)
            )
            runners[stream] = StreamRunner(
                stream: stream, pipeline: pipeline,
                chunkerConfig: ChunkerConfig.resolved(mode: mode, settings: settings),
                clock: clock, diarization: feed, onOpenChunk: onOpen, externalCuts: externalCuts,
                onProgress: onProgress, awaitPeer: awaitPeer, onLineEnd: onLineEnd
            )
        }
        self.runners = runners
        self.echo = echo
        self.timeline = timeline
    }

    /// Ends every stream together (a mic final may be waiting on the system side).
    func finish() async {
        await withTaskGroup(of: Void.self) { group in
            for runner in runners.values { group.addTask { await runner.finish() } }
        }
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
