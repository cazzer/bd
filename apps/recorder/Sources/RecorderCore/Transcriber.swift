// The one seam between the recorder and a speech-to-text engine
// (design.md decision 3). The app holds engines only through this
// protocol, so Whisper (primary) and Apple's SpeechTranscriber (fallback
// until the Whisper model is ready) are interchangeable per chunk, and
// tests drive the pipeline with a fake.

/// A speech-to-text engine that turns one chunk of audio into text.
public protocol Transcriber: AnyObject, Sendable {
    /// Shown in the menu, e.g. "Whisper large-v3-turbo" or "Apple Speech".
    var engineName: String { get }

    /// Transcribes 16 kHz mono float samples. `final` is false for a partial
    /// pass over a chunk that is still being spoken; an engine may decode a
    /// partial more cheaply.
    func transcribe(_ samples: [Float], final: Bool) async throws -> String

    /// The same, with per-word scores where the engine has them
    /// (transcript-word-confidence). Default: `transcribe` with no words.
    func transcribeWords(_ samples: [Float], final: Bool) async throws -> Transcription
}

extension Transcriber {
    public func transcribeWords(_ samples: [Float], final: Bool) async throws -> Transcription {
        Transcription(text: try await transcribe(samples, final: final))
    }
}

/// Which audio a chunk came from. The raw value is the contract's `stream`.
public enum AudioStream: String, Sendable, Codable, CaseIterable {
    case mic
    case system

    /// The default `speaker` label for this stream: the person running the
    /// recorder is `me`; system audio is `others` until a diarizer labels
    /// each voice `speaker-<n>` (add-speaker-diarization).
    public var speaker: String {
        switch self {
        case .mic: "me"
        case .system: "others"
        }
    }
}

public enum MeetingMode: String, Sendable, Codable {
    case call
    case solo

    public var streams: [AudioStream] {
        switch self {
        case .call: [.mic, .system]
        case .solo: [.mic]
        }
    }
}

public enum MeetingStatus: String, Sendable, Codable {
    case recording
    case ended
}

/// Every engine is fed this format.
public let transcriptionSampleRate: Double = 16_000
