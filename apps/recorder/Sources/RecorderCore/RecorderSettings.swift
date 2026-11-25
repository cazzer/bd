// Per-machine recorder settings, a JSON object in Application Support
// (`settings.json`) beside the vocabulary file. Every key is optional; a
// missing file, a missing key, or an unreadable file means the default.
// Command-line flags override the file for one run.

import Foundation

public struct RecorderSettings: Codable, Sendable, Equatable {
    /// Diarization engine for system audio: `sortformer` (default) or `lseend`.
    public var diarizer: String?
    /// macOS voice processing (echo cancellation) on the mic during calls. Default on.
    public var voiceProcessing: Bool?

    public init(diarizer: String? = nil, voiceProcessing: Bool? = nil) {
        self.diarizer = diarizer
        self.voiceProcessing = voiceProcessing
    }

    public static func load(from url: URL) -> RecorderSettings {
        guard let data = try? Data(contentsOf: url),
              let settings = try? JSONDecoder().decode(RecorderSettings.self, from: data)
        else { return RecorderSettings() }
        return settings
    }
}
