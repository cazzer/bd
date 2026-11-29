// File replay (design.md decision 9; meeting-recorder spec, "File replay
// input"): feed an audio or video file through the same chunker, engine,
// pipeline, and delivery as a live recording. No speaker plays and no
// microphone listens, so it can run during a call and needs no permission.
//
//   BreakdownRecorder --replay <file> [--stream mic|system] [--speed 1x|max]
//     [--mode solo|call] [--engine auto|whisper|apple] [--ingest-url URL]
//     [--title TEXT] [--diarizer sortformer|sortformer-v2|lseend|off]
//   BreakdownRecorder --replay-mic <file> --replay-system <file> [same options]
//   [--settings <file>] reads another settings file instead of the app's,
//   to compare segmentation thresholds side by side.
//   [--token <t>] (else BREAKDOWN_TOKEN, else `token` in the settings file)
//   authorizes against a brain that is not a loopback peer.
//   [--no-vocabulary] skips the brain's /vocabulary/slice (the fallback
//   list from settings is used); [--keep-clips] writes uncertain-word clips
//   to the app's clips folder instead of a temporary one removed at exit,
//   so replaying a confidential file leaves no audio behind by default.
//
// The two-file form (add-speaker-diarization) feeds both streams on one
// clock into one call meeting, with the echo filter between them, so call
// audio bleeding into the mic can be tested without playing anything.
//
// (`--transcribe-file` is the same flag under its first name.)
//
// Any container AVFoundation reads with an audio track works: wav, aiff,
// m4a, mp3, and mp4/mov video (only the audio track is read). The file is
// decoded straight to 16 kHz mono float by AVAssetReader and streamed in
// 100 ms slices, so a long recording is never held in memory whole.
//
// `--speed 1x` paces the slices on the wall clock, so the meeting unfolds
// as it did live and the latency report is realistic: for each final
// utterance, the time from the end of its words (meeting start + offset in
// the file) to the moment the brain accepted it. `--speed max` (the
// default) feeds as fast as it decodes, for bulk loading, and reports no
// latency.
//
// Mic lines are `me`. System lines are labelled per voice by the
// diarizer (`speaker-<n>`), which replay waits for before starting, or
// `others` with `--diarizer off`.

@preconcurrency import AVFoundation
import CoreMedia
import Foundation
import RecorderCore

enum ReplaySpeed: Sendable, Equatable {
    case realtime
    case max

    init?(_ text: String) {
        switch text.lowercased() {
        case "1", "1x", "realtime": self = .realtime
        case "max", "fast": self = .max
        default: return nil
        }
    }
}

enum FileMode {
    static func run(_ args: [String], ingest: IngestClient) async -> Int32 {
        func value(_ flag: String) -> String? {
            guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
            return args[i + 1]
        }
        func fail(_ message: String, code: Int32 = 2) -> Int32 {
            FileHandle.standardError.write(Data("\(message)\n".utf8))
            return code
        }
        @Sendable func note(_ message: String) { FileHandle.standardError.write(Data("\(message)\n".utf8)) }

        // Inputs: one file and the stream it labels, or one file per stream.
        var inputs: [(stream: AudioStream, path: String)] = []
        if let path = value("--replay") ?? value("--transcribe-file") {
            guard let stream = AudioStream(rawValue: value("--stream") ?? "mic") else { return fail("--stream must be mic or system") }
            inputs.append((stream, path))
        }
        if let path = value("--replay-mic") { inputs.append((.mic, path)) }
        if let path = value("--replay-system") { inputs.append((.system, path)) }
        guard !inputs.isEmpty else { return fail("--replay needs a file path (or --replay-mic / --replay-system)") }
        guard Set(inputs.map(\.stream)).count == inputs.count else { return fail("each stream takes one file") }
        let streams = inputs.map(\.stream)
        guard let speed = ReplaySpeed(value("--speed") ?? "max") else { return fail("--speed must be 1x or max") }
        let mode = MeetingMode(rawValue: value("--mode") ?? (streams.contains(.system) ? "call" : "solo")) ?? .solo
        guard let choice = EngineChoice(rawValue: value("--engine") ?? "auto") else { return fail("--engine must be auto, whisper, or apple") }
        let settings = RecorderSettings.load(from: value("--settings").map { URL(fileURLWithPath: $0) } ?? Paths.settings)
        let diarizerName = value("--diarizer") ?? settings.diarizer ?? DiarizerChoice.sortformer.rawValue
        let diarizerChoice = DiarizerChoice(rawValue: diarizerName)
        guard diarizerChoice != nil || diarizerName == "off" else { return fail("--diarizer must be sortformer, sortformer-v2, lseend, or off") }

        var readers: [(stream: AudioStream, reader: AudioFileReader)] = []
        for input in inputs {
            do {
                readers.append((input.stream, try await AudioFileReader(url: URL(fileURLWithPath: input.path))))
            } catch {
                return fail("cannot read \(input.path): \(error.localizedDescription)", code: 1)
            }
        }

        let engines = EngineProvider(modelBase: Paths.models) { name in note("[engine] \(name)") }
        if choice == .whisper {
            let loadStart = Date()
            do {
                _ = try await engines.waitForWhisper()
            } catch {
                return fail(error.localizedDescription, code: 1)
            }
            print("whisper ready in \(String(format: "%.1f", Date().timeIntervalSince(loadStart))) s")
        }
        let engineName = (await engines.current(choice)).engineName

        // Diarize system audio from its first line: wait for the model up front.
        var diarizers: DiarizerProvider?
        if streams.contains(.system), let diarizerChoice {
            let provider = DiarizerProvider(choice: diarizerChoice, modelBase: Paths.models) { line in note("[\(line)]") }
            if await provider.waitUntilReady() { diarizers = provider }
        }

        let names = inputs.map { URL(fileURLWithPath: $0.path).lastPathComponent }.joined(separator: " + ")
        let meeting = MeetingState(title: value("--title") ?? "Replay · \(names)", mode: mode, startedAt: Date())

        // Vocabulary for this meeting, as live: fallback, then the slice.
        let vocabulary = MeetingVocabulary(
            meetingId: meeting.id,
            config: VocabularyConfig.resolved(settings, legacyFile: Paths.legacyVocabulary),
            client: args.contains("--no-vocabulary") ? nil : VocabularyClient(endpoint: VocabularyClient.endpoint(forIngest: ingest.url), token: ingest.token),
            apply: { terms in
                await engines.setVocabulary(terms)
                note("[vocabulary → \(terms.count) terms\(terms.isEmpty ? "" : ": " + terms.prefix(8).joined(separator: ", "))]")
            },
            onNote: { note("[\($0)]") }
        )
        await vocabulary.start()
        let vocabTerms = await vocabulary.terms
        print("vocabulary: \(vocabTerms.count) terms from \(await vocabulary.source.rawValue)")

        // Clips go to a temporary folder unless --keep-clips.
        let keepClips = args.contains("--keep-clips")
        let clipRoot = keepClips ? Paths.clips : FileManager.default.temporaryDirectory.appendingPathComponent("breakdown-replay-clips-\(meeting.id.uuidString.lowercased())", isDirectory: true)
        let clips: ClipStore? = UncertaintyConfig.resolved(settings).clips ? ClipStore(root: clipRoot) : nil
        defer { if !keepClips { try? FileManager.default.removeItem(at: clipRoot) } }

        let startedAt = meeting.startedAt
        let deliverer = Deliverer(meeting: meeting, client: ingest) { status in
            if let problem = status.problem { note("[delivery] \(problem)") }
        }
        let latency = LatencyRecorder()
        await deliverer.setOnDelivered { batch, at in
            for u in batch where u.final { latency.record(spokenEnd: u.endedAt, delivered: at) }
        }
        await deliverer.start()

        let labels = LabelTally()
        let wiring = MeetingWiring(
            streams: streams,
            mode: mode,
            settings: settings,
            startedAt: startedAt,
            meetingId: meeting.id,
            clips: clips,
            clock: .fixed,
            engine: { await engines.current(choice) },
            diarizers: diarizers,
            sink: { u in
                if u.final {
                    labels.add(u.speaker)
                    let offset = u.occurredAt.timeIntervalSince(startedAt)
                    print(String(format: "[%@ %6.1fs] %@", u.speaker, offset, u.text))
                    if !u.uncertain.isEmpty {
                        print("    uncertain: " + u.uncertain.map { String(format: "%@(%.2f)%@", $0.word, $0.score, $0.clip == nil ? "" : " ♪") }.joined(separator: ", "))
                    }
                }
                await deliverer.submit(u)
            },
            onError: { note("[recorder] \($0)") }
        )

        // Both streams advance together, 100 ms per stream per step, on one clock.
        let slice = Int(transcriptionSampleRate / 10)
        let feedStart = Date()
        var fed = 0
        var live = readers
        while !live.isEmpty {
            var stillLive: [(stream: AudioStream, reader: AudioFileReader)] = []
            for entry in live {
                do {
                    if let samples = try entry.reader.next(maxSamples: slice) {
                        wiring.runners[entry.stream]!.continuation.yield(samples)
                        stillLive.append(entry)
                    }
                } catch {
                    note("stopped reading the \(entry.stream.rawValue) file: \(error.localizedDescription)")
                }
            }
            live = stillLive
            if !live.isEmpty { fed += slice }
            if speed == .realtime {
                let wait = startedAt.addingTimeInterval(Double(fed) / transcriptionSampleRate).timeIntervalSinceNow
                if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            }
        }
        await wiring.finish()
        await vocabulary.stop()
        let duration = Double(fed) / transcriptionSampleRate
        let processing = Date().timeIntervalSince(feedStart)

        await deliverer.end(at: startedAt.addingTimeInterval(duration))
        let delivered = await deliverer.drain(timeout: 60)
        print("engine: \(engineName)")
        if streams.contains(.system) {
            print("speakers: \(diarizers == nil ? "off ('others')" : diarizerChoice!.engineName) — \(labels.summary())")
        }
        if let echo = wiring.echo {
            let dropped = await echo.dropped
            print("echo suppression dropped \(dropped.count) mic line(s)")
            for u in dropped { print("  dropped [me \(String(format: "%6.1fs", u.occurredAt.timeIntervalSince(startedAt)))] \(u.text)") }
        }
        print("meeting: meeting:\(meeting.id.uuidString.lowercased())")
        if let clips, keepClips {
            let folder = clips.root.appendingPathComponent(meeting.id.uuidString.lowercased())
            let count = (try? FileManager.default.contentsOfDirectory(atPath: folder.path))?.count ?? 0
            print("clips: \(count) in \(folder.path)")
        }
        print(String(format: "audio %.1f s, replayed at %@ in %.1f s, delivered: %@", duration, speed == .realtime ? "1x" : "max", processing, delivered ? "yes" : "NO"))
        // At max speed the file runs ahead of the wall clock, so "latency" would
        // be meaningless (often negative); it is reported only at 1x.
        if speed == .realtime, let summary = latency.summary() {
            print(String(format: "latency, spoken end → in the brain: p50 %.1f s, p90 %.1f s, max %.1f s over %d finals", summary.p50, summary.p90, summary.max, summary.count))
        }
        return delivered ? 0 : 1
    }
}

/// Counts final lines per speaker label for the run summary.
final class LabelTally: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]

    func add(_ speaker: String) { lock.withLock { counts[speaker, default: 0] += 1 } }

    func summary() -> String {
        lock.withLock {
            counts.sorted { $0.key.localizedStandardCompare($1.key) == .orderedAscending }
                .map { "\($0.key) ×\($0.value)" }.joined(separator: ", ")
        }
    }
}

/// Collects per-final latencies from the delivery callback.
final class LatencyRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var stats = LatencyStats()

    func record(spokenEnd: Date, delivered: Date) {
        lock.withLock { stats.record(delivered.timeIntervalSince(spokenEnd)) }
    }

    func summary() -> LatencyStats.Summary? {
        lock.withLock { stats.summary() }
    }
}

/// Decodes any AVFoundation-readable file's first audio track to 16 kHz
/// mono float, a slice at a time.
final class AudioFileReader {
    private let reader: AVAssetReader
    private let output: AVAssetReaderTrackOutput
    private var carry: [Float] = []

    init(url: URL) async throws {
        guard FileManager.default.fileExists(atPath: url.path) else { throw RecorderError("no such file") }
        let asset = AVURLAsset(url: url)
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
            throw RecorderError("the file has no audio track")
        }
        reader = try AVAssetReader(asset: asset)
        output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: transcriptionSampleRate,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsNonInterleaved: false,
            AVLinearPCMIsBigEndianKey: false,
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw RecorderError("cannot decode the audio track") }
        reader.add(output)
        guard reader.startReading() else {
            throw RecorderError(reader.error?.localizedDescription ?? "cannot start reading")
        }
    }

    /// Up to `maxSamples` samples, or nil at the end of the file.
    func next(maxSamples: Int) throws -> [Float]? {
        while carry.count < maxSamples {
            guard let buffer = output.copyNextSampleBuffer() else {
                if reader.status == .failed { throw reader.error ?? RecorderError("decoding failed") }
                break
            }
            guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
            let length = CMBlockBufferGetDataLength(block)
            var samples = [Float](repeating: 0, count: length / MemoryLayout<Float>.size)
            let status = samples.withUnsafeMutableBytes { raw in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: raw.baseAddress!)
            }
            guard status == kCMBlockBufferNoErr else { throw RecorderError("could not copy decoded audio (\(status))") }
            carry.append(contentsOf: samples)
        }
        guard !carry.isEmpty else { return nil }
        let slice = Array(carry.prefix(maxSamples))
        carry.removeFirst(slice.count)
        return slice
    }
}
