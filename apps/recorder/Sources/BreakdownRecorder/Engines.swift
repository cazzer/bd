// The two speech-to-text engines behind RecorderCore's `Transcriber`, and
// the provider that picks one per chunk (design.md decision 3): Whisper
// large-v3-turbo through WhisperKit once its model is loaded, Apple's
// SpeechTranscriber until then. Both run on-device; neither sees a
// credential or sends audio anywhere. The only network use is WhisperKit's
// one-time model download from Hugging Face.

@preconcurrency import AVFoundation
import Foundation
import RecorderCore
import Speech
@preconcurrency import WhisperKit

/// Serializes async work: one WhisperKit instance is shared by both streams
/// and is not safe to drive concurrently, and an actor alone would not do —
/// it re-enters at every await.
actor AsyncGate {
    private var busy = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func enter() async {
        if !busy {
            busy = true
            return
        }
        await withCheckedContinuation { waiters.append($0) }
    }

    func leave() {
        if waiters.isEmpty {
            busy = false
        } else {
            waiters.removeFirst().resume()
        }
    }
}

// MARK: - Whisper

final class WhisperTranscriber: Transcriber, @unchecked Sendable {
    static let variant = "openai_whisper-large-v3-v20240930_turbo"
    let engineName = "Whisper large-v3-turbo"

    private let kit: WhisperKit
    private let promptTokens: [Int]?
    private let vocabularyWords: Set<String>
    private let gate = AsyncGate()

    private init(kit: WhisperKit, vocabulary: [String]) {
        self.kit = kit
        self.vocabularyWords = Set(vocabulary.flatMap { $0.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" }).map(String.init) })
        if let tokenizer = kit.tokenizer {
            let tokens = tokenizer.encode(text: Vocabulary.prompt(vocabulary)).filter { $0 < tokenizer.specialTokens.specialTokenBegin }
            promptTokens = Array(tokens.suffix(200))
        } else {
            promptTokens = nil
        }
    }

    /// Downloads the model if it is not already under `modelBase`, then loads it.
    static func load(modelBase: URL, vocabulary: [String], progress: @escaping @Sendable (Double) -> Void) async throws -> WhisperTranscriber {
        try FileManager.default.createDirectory(at: modelBase, withIntermediateDirectories: true)
        let folder = try await WhisperKit.download(variant: variant, downloadBase: modelBase, progressCallback: { p in progress(p.fractionCompleted) })
        let config = WhisperKitConfig(modelFolder: folder.path, verbose: false, logLevel: .error, prewarm: true, load: true, download: false)
        let kit = try await WhisperKit(config)
        return WhisperTranscriber(kit: kit, vocabulary: vocabulary)
    }

    func transcribe(_ samples: [Float], final: Bool) async throws -> String {
        await gate.enter()
        do {
            let options = DecodingOptions(
                task: .transcribe,
                language: "en",
                temperature: 0,
                temperatureFallbackCount: final ? 2 : 0,
                usePrefillPrompt: true,
                detectLanguage: false,
                skipSpecialTokens: true,
                withoutTimestamps: true,
                promptTokens: promptTokens
            )
            let results = try await kit.transcribe(audioArray: samples, decodeOptions: options)
            await gate.leave()
            return dropEchoedPrompt(results.map(\.text).joined(separator: " "))
        } catch {
            await gate.leave()
            throw error
        }
    }

    /// Whisper given a prompt sometimes "transcribes" the prompt itself over
    /// near-silence. A result made only of vocabulary words is that echo.
    private func dropEchoedPrompt(_ text: String) -> String {
        let words = text.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" }).map(String.init)
        if words.count >= 3, words.allSatisfy(vocabularyWords.contains) { return "" }
        return text
    }
}

// MARK: - Apple Speech (fallback)

final class AppleSpeechTranscriber: Transcriber, @unchecked Sendable {
    let engineName = "Apple Speech"
    private let locale: Locale
    private let vocabulary: [String]
    private let gate = AsyncGate()

    private init(locale: Locale, vocabulary: [String]) {
        self.locale = locale
        self.vocabulary = vocabulary
    }

    /// Resolves an English locale and installs its on-device assets if needed.
    static func make(vocabulary: [String]) async throws -> AppleSpeechTranscriber {
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) else {
            throw RecorderError("Apple Speech has no English model on this Mac")
        }
        let probe = SpeechTranscriber(locale: locale, preset: .transcription)
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [probe]) {
            try await request.downloadAndInstall()
        }
        return AppleSpeechTranscriber(locale: locale, vocabulary: vocabulary)
    }

    func transcribe(_ samples: [Float], final: Bool) async throws -> String {
        await gate.enter()
        defer { Task { await gate.leave() } }
        let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw RecorderError("Apple Speech offered no audio format")
        }
        let buffer = try Self.buffer(samples, as: format)
        let context = AnalysisContext()
        context.contextualStrings[.general] = vocabulary
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.setContext(context)
        let collector = Task {
            var text = ""
            for try await result in transcriber.results where result.isFinal {
                text += String(result.text.characters)
            }
            return text
        }
        let (input, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        continuation.yield(AnalyzerInput(buffer: buffer))
        continuation.finish()
        try await analyzer.start(inputSequence: input)
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        return try await collector.value
    }

    private static func buffer(_ samples: [Float], as format: AVAudioFormat) throws -> AVAudioPCMBuffer {
        let source = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: transcriptionSampleRate, channels: 1, interleaved: false)!
        guard let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(samples.count)) else {
            throw RecorderError("could not allocate an audio buffer")
        }
        input.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { input.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        if format == source { return input }
        guard let converter = AVAudioConverter(from: source, to: format),
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(samples.count) * format.sampleRate / source.sampleRate) + 64)
        else { throw RecorderError("cannot convert audio for Apple Speech") }
        nonisolated(unsafe) var fed = false
        var error: NSError?
        converter.convert(to: output, error: &error) { _, status in
            if fed {
                status.pointee = .endOfStream
                return nil
            }
            fed = true
            status.pointee = .haveData
            return input
        }
        if let error { throw error }
        return output
    }
}

// MARK: - Provider

enum EngineChoice: String, Sendable {
    case auto, whisper, apple
}

actor EngineProvider {
    enum WhisperState: Sendable, Equatable {
        case idle
        case downloading(Double)
        case loading
        case ready
        case failed(String)
    }

    private(set) var whisperState: WhisperState = .idle
    private var whisper: WhisperTranscriber?
    private var apple: AppleSpeechTranscriber?
    private var whisperTask: Task<Void, Never>?
    private let modelBase: URL
    private let vocabulary: [String]
    private let onChange: @Sendable (String) -> Void

    init(modelBase: URL, vocabulary: [String], onChange: @escaping @Sendable (String) -> Void = { _ in }) {
        self.modelBase = modelBase
        self.vocabulary = vocabulary
        self.onChange = onChange
    }

    /// Starts downloading and loading Whisper in the background (once).
    func startLoadingWhisper() {
        guard whisperTask == nil else { return }
        whisperState = .downloading(0)
        report()
        whisperTask = Task {
            do {
                let loaded = try await WhisperTranscriber.load(modelBase: modelBase, vocabulary: vocabulary) { fraction in
                    Task { await self.downloadProgress(fraction) }
                }
                self.whisperReady(loaded)
            } catch {
                self.whisperFailed(error.localizedDescription)
            }
        }
    }

    /// Waits for Whisper (file mode with `--engine whisper`).
    func waitForWhisper() async throws -> WhisperTranscriber {
        startLoadingWhisper()
        await whisperTask?.value
        if let whisper { return whisper }
        throw RecorderError("Whisper did not load: \(describe(whisperState))")
    }

    /// The engine for the next chunk.
    func current(_ choice: EngineChoice = .auto) async -> any Transcriber {
        if choice != .apple, let whisper { return whisper }
        if let apple { return apple }
        do {
            let made = try await AppleSpeechTranscriber.make(vocabulary: vocabulary)
            apple = made
            return made
        } catch {
            onChange("Apple Speech unavailable: \(error.localizedDescription)")
            return NullTranscriber()
        }
    }

    func liveEngineName() -> String {
        whisper?.engineName ?? "Apple Speech (Whisper \(describe(whisperState)))"
    }

    private func downloadProgress(_ fraction: Double) {
        if case .downloading = whisperState {
            whisperState = fraction >= 1 ? .loading : .downloading(fraction)
            report()
        }
    }

    private func whisperReady(_ loaded: WhisperTranscriber) {
        whisper = loaded
        whisperState = .ready
        report()
    }

    private func whisperFailed(_ message: String) {
        whisperState = .failed(message)
        report()
    }

    private func report() { onChange(liveEngineName()) }

    private func describe(_ state: WhisperState) -> String {
        switch state {
        case .idle: "not started"
        case .downloading(let f): "downloading \(Int(f * 100))%"
        case .loading: "loading"
        case .ready: "ready"
        case .failed(let m): "failed: \(m)"
        }
    }
}

/// Used only when no engine can run: yields no text, so nothing is sent.
final class NullTranscriber: Transcriber, @unchecked Sendable {
    let engineName = "none"
    func transcribe(_ samples: [Float], final: Bool) async throws -> String { "" }
}
