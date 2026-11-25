// Speaker diarization engines (add-speaker-diarization, design.md
// decisions 1, 2). FluidAudio's streaming diarizers behind RecorderCore's
// `SpeakerDiarizer`: Sortformer by default (most stable identities, up to
// 4 voices), LS-EEND by choice (up to 10). Both run on-device; models
// download once from Hugging Face, with no credential, into the recorder's
// own models folder.
//
// FluidAudio reports per-frame speaker probabilities for finalized and
// tentative frames. Each frame goes to the most probable voice when that
// voice clears `activityThreshold`, else to nobody; runs of one voice
// become `DiarizedSpan`s in stream sample offsets. Frame-level output is
// used rather than FluidAudio's segments because a segment is only
// finalized once its turn has ended, which would hold a line's label for
// the whole turn.

import CoreML
import FluidAudio
import Foundation
import RecorderCore

enum DiarizerChoice: String, Sendable, CaseIterable {
    /// Sortformer v2.1 weights, ~1 s latency.
    case sortformer
    /// Sortformer v2 weights (balanced), documented as better with many speakers.
    case sortformerV2 = "sortformer-v2"
    /// LS-EEND (DIHARD III variant), up to 10 voices.
    case lseend

    var engineName: String {
        switch self {
        case .sortformer: "Sortformer v2.1"
        case .sortformerV2: "Sortformer v2"
        case .lseend: "LS-EEND"
        }
    }

    var sortformerConfig: SortformerConfig? {
        switch self {
        case .sortformer: .default
        case .sortformerV2: .balancedV2
        case .lseend: nil
        }
    }
}

/// One meeting's diarizer for one stream. Not reusable across meetings.
/// FluidAudio's diarizers are non-Sendable classes built from models the
/// provider actor owns, so this wraps one behind a lock rather than in an
/// actor; its only caller is one `DiarizationFeed`, which is serial anyway.
final class FluidDiarizer: SpeakerDiarizer, @unchecked Sendable {
    let engineName: String
    private let lock = NSLock()
    private let diarizer: any Diarizer
    private let samplesPerFrame: Double
    private let activityThreshold: Float
    /// Finalized frames seen so far. Counted here rather than read from
    /// `DiarizerChunkResult.startFrame`, which LS-EEND stops advancing once
    /// its stored-prediction window (~100 s) is full.
    private var frameCursor = 0

    init(_ diarizer: any Diarizer, engineName: String, activityThreshold: Float = 0.5) {
        self.diarizer = diarizer
        self.engineName = engineName
        self.samplesPerFrame = transcriptionSampleRate / (diarizer.modelFrameHz ?? 12.5)
        self.activityThreshold = activityThreshold
    }

    func append(_ samples: [Float]) async throws -> DiarizerOutput? {
        try lock.withLock {
            guard let update = try diarizer.process(samples: samples, sourceSampleRate: transcriptionSampleRate) else { return nil }
            return convert(update.chunkResult)
        }
    }

    func finish() async throws -> DiarizerOutput? {
        try lock.withLock {
            guard let update = try diarizer.finalizeSession() else { return nil }
            return convert(update.chunkResult)
        }
    }

    private static let debug = ProcessInfo.processInfo.environment["BREAKDOWN_DEBUG_DIARIZER"] != nil

    private func convert(_ chunk: DiarizerChunkResult) -> DiarizerOutput {
        if Self.debug && chunk.startFrame != frameCursor {
            FileHandle.standardError.write(Data("[diarizer] chunk startFrame \(chunk.startFrame) != counted \(frameCursor)\n".utf8))
        }
        let start = frameCursor
        frameCursor += chunk.finalizedFrameCount
        let finalized = spans(chunk.finalizedPredictions, frames: chunk.finalizedFrameCount, startFrame: start)
        if Self.debug {
            for s in finalized {
                FileHandle.standardError.write(Data(String(format: "[diarizer] voice %d %6.2f–%6.2f\n", s.voice, Double(s.startSample) / 16_000, Double(s.endSample) / 16_000).utf8))
            }
        }
        let tentative = spans(chunk.tentativePredictions, frames: chunk.tentativeFrameCount, startFrame: frameCursor)
        return DiarizerOutput(finalized: finalized, tentative: tentative, finalizedThrough: sample(frameCursor))
    }

    private func sample(_ frame: Int) -> Int { Int((Double(frame) * samplesPerFrame).rounded()) }

    private func spans(_ predictions: [Float], frames: Int, startFrame: Int) -> [DiarizedSpan] {
        guard frames > 0, predictions.count >= frames else { return [] }
        let stride = predictions.count / frames
        var result: [DiarizedSpan] = []
        var run: (voice: Int, start: Int)?
        func close(at frame: Int) {
            if let r = run { result.append(DiarizedSpan(voice: r.voice, startSample: sample(r.start), endSample: sample(frame))) }
            run = nil
        }
        for i in 0..<frames {
            var best = -1
            var bestP = activityThreshold
            for speaker in 0..<stride where predictions[i * stride + speaker] >= bestP {
                best = speaker
                bestP = predictions[i * stride + speaker]
            }
            let frame = startFrame + i
            if best < 0 {
                close(at: frame)
            } else if run?.voice != best {
                close(at: frame)
                run = (best, frame)
            }
        }
        close(at: startFrame + frames)
        return result
    }
}

/// Loads the chosen diarization model once, in the background, and makes
/// a fresh diarizer per meeting from it.
actor DiarizerProvider {
    enum State: Sendable, Equatable {
        case idle
        case loading
        case ready
        case failed(String)
    }

    let choice: DiarizerChoice
    private(set) var state: State = .idle
    private var sortformer: SortformerModels?
    private var lseend: LSEENDModel?
    private var loadTask: Task<Void, Never>?
    private let modelBase: URL
    private let onChange: @Sendable (String) -> Void

    init(choice: DiarizerChoice, modelBase: URL, onChange: @escaping @Sendable (String) -> Void = { _ in }) {
        self.choice = choice
        self.modelBase = modelBase.appendingPathComponent("fluidaudio", isDirectory: true)
        self.onChange = onChange
    }

    func startLoading() {
        guard loadTask == nil else { return }
        state = .loading
        onChange("Speakers: loading \(choice.engineName)…")
        loadTask = Task { await self.load() }
    }

    /// Waits for the model (file replay, so labels start at the first line).
    func waitUntilReady() async -> Bool {
        startLoading()
        await loadTask?.value
        return state == .ready
    }

    /// A new diarizer for one stream of one meeting, or nil while the model is not ready.
    func makeSession() -> (any SpeakerDiarizer)? {
        switch choice {
        case .sortformer, .sortformerV2:
            guard let sortformer, let config = choice.sortformerConfig else { return nil }
            let d = SortformerDiarizer(config: config)
            d.initialize(models: sortformer)
            return FluidDiarizer(d, engineName: choice.engineName)
        case .lseend:
            guard let lseend else { return nil }
            let d = LSEENDDiarizer()
            do {
                try d.initialize(model: lseend)
            } catch {
                onChange("Speakers: \(choice.engineName) could not start: \(error.localizedDescription)")
                return nil
            }
            return FluidDiarizer(d, engineName: choice.engineName)
        }
    }

    private func load() async {
        let started = Date()
        do {
            try FileManager.default.createDirectory(at: modelBase, withIntermediateDirectories: true)
            switch choice {
            case .sortformer, .sortformerV2:
                sortformer = try await SortformerModels.loadFromHuggingFace(config: choice.sortformerConfig!, cacheDirectory: modelBase)
            case .lseend:
                lseend = try await LSEENDModel.loadFromHuggingFace(variant: .dihard3, cacheDirectory: modelBase)
            }
            state = .ready
            onChange(String(format: "Speakers: %@ ready (%.0f s)", choice.engineName, Date().timeIntervalSince(started)))
        } catch {
            state = .failed(error.localizedDescription)
            onChange("Speakers: \(choice.engineName) unavailable (\(error.localizedDescription)); call lines are labelled 'others'")
        }
    }
}
