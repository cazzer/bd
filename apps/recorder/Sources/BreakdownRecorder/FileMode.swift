// File replay (design.md decision 9; meeting-recorder spec, "File replay
// input"): feed an audio or video file through the same chunker, engine,
// pipeline, and delivery as a live recording. No speaker plays and no
// microphone listens, so it can run during a call and needs no permission.
//
//   BreakdownRecorder --replay <file> [--stream mic|system] [--speed 1x|max]
//     [--mode solo|call] [--engine auto|whisper|apple] [--ingest-url URL]
//     [--title TEXT]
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
// Every utterance gets the speaker of `--stream` (mic → me, system →
// others); per-person labels are out of scope for v1.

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
        guard let path = value("--replay") ?? value("--transcribe-file") else { return fail("--replay needs a file path") }
        guard let stream = AudioStream(rawValue: value("--stream") ?? "mic") else { return fail("--stream must be mic or system") }
        guard let speed = ReplaySpeed(value("--speed") ?? "max") else { return fail("--speed must be 1x or max") }
        let mode = MeetingMode(rawValue: value("--mode") ?? (stream == .system ? "call" : "solo")) ?? .solo
        guard let choice = EngineChoice(rawValue: value("--engine") ?? "auto") else { return fail("--engine must be auto, whisper, or apple") }

        let reader: AudioFileReader
        do {
            reader = try await AudioFileReader(url: URL(fileURLWithPath: path))
        } catch {
            return fail("cannot read \(path): \(error.localizedDescription)", code: 1)
        }

        let vocabulary = Vocabulary.load(from: Paths.vocabulary)
        let engines = EngineProvider(modelBase: Paths.models, vocabulary: vocabulary) { name in
            FileHandle.standardError.write(Data("[engine] \(name)\n".utf8))
        }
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

        let startedAt = Date()
        let meeting = MeetingState(title: value("--title") ?? "Replay · \(URL(fileURLWithPath: path).lastPathComponent)", mode: mode, startedAt: startedAt)
        let deliverer = Deliverer(meeting: meeting, client: ingest) { status in
            if let problem = status.problem { FileHandle.standardError.write(Data("[delivery] \(problem)\n".utf8)) }
        }
        let latency = LatencyRecorder()
        await deliverer.setOnDelivered { batch, at in
            for u in batch where u.final { latency.record(spokenEnd: u.endedAt, delivered: at) }
        }
        await deliverer.start()

        let pipeline = StreamPipeline(
            stream: stream,
            streamStart: startedAt,
            engine: { await engines.current(choice) },
            sink: { u in
                if u.final {
                    let offset = u.occurredAt.timeIntervalSince(startedAt)
                    print(String(format: "[%@ %6.1fs] %@", stream.speaker, offset, u.text))
                }
                await deliverer.submit(u)
            },
            onError: { FileHandle.standardError.write(Data("[engine] \($0)\n".utf8)) }
        )
        let runner = StreamRunner(stream: stream, pipeline: pipeline)

        let feedStart = Date()
        var fed = 0
        do {
            while let slice = try reader.next(maxSamples: Int(transcriptionSampleRate / 10)) {
                runner.continuation.yield(slice)
                fed += slice.count
                if speed == .realtime {
                    let due = startedAt.addingTimeInterval(Double(fed) / transcriptionSampleRate)
                    let wait = due.timeIntervalSinceNow
                    if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
                }
            }
        } catch {
            FileHandle.standardError.write(Data("stopped reading \(path): \(error.localizedDescription)\n".utf8))
        }
        await runner.finish()
        let duration = Double(fed) / transcriptionSampleRate
        let processing = Date().timeIntervalSince(feedStart)

        await deliverer.end(at: startedAt.addingTimeInterval(duration))
        let delivered = await deliverer.drain(timeout: 60)
        print("engine: \(engineName)")
        print("meeting: meeting:\(meeting.id.uuidString.lowercased())")
        print(String(format: "audio %.1f s, replayed at %@ in %.1f s, delivered: %@", duration, speed == .realtime ? "1x" : "max", processing, delivered ? "yes" : "NO"))
        // At max speed the file runs ahead of the wall clock, so "latency" would
        // be meaningless (often negative); it is reported only at 1x.
        if speed == .realtime, let summary = latency.summary() {
            print(String(format: "latency, spoken end → in the brain: p50 %.1f s, p90 %.1f s, max %.1f s over %d finals", summary.p50, summary.p90, summary.max, summary.count))
        }
        return delivered ? 0 : 1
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
