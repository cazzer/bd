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
    /// Line segmentation thresholds per mode (tunable-line-segmentation);
    /// see `ChunkerConfig.resolved(mode:settings:)` for defaults and ranges.
    public var segmentation: SegmentationSettings?

    public init(diarizer: String? = nil, voiceProcessing: Bool? = nil, segmentation: SegmentationSettings? = nil) {
        self.diarizer = diarizer
        self.voiceProcessing = voiceProcessing
        self.segmentation = segmentation
    }

    public static func decode(_ data: Data) -> RecorderSettings {
        (try? JSONDecoder().decode(RecorderSettings.self, from: data)) ?? RecorderSettings()
    }

    public static func load(from url: URL) -> RecorderSettings {
        guard let data = try? Data(contentsOf: url),
              let settings = try? JSONDecoder().decode(RecorderSettings.self, from: data)
        else { return RecorderSettings() }
        return settings
    }
}

public struct SegmentationSettings: Codable, Sendable, Equatable {
    public var call: SegmentationOverride?
    public var solo: SegmentationOverride?

    public init(call: SegmentationOverride? = nil, solo: SegmentationOverride? = nil) {
        self.call = call
        self.solo = solo
    }
}

/// Seconds; every key optional.
public struct SegmentationOverride: Codable, Sendable, Equatable {
    /// Quiet that closes a line (0.3-10).
    public var pause: Double?
    /// Quiet that closes a line ending a sentence (0.2-pause).
    public var sentencePause: Double?
    /// Longest line (5-30).
    public var maxLine: Double?
    /// New speech between partials (0.5-10).
    public var partialInterval: Double?

    public init(pause: Double? = nil, sentencePause: Double? = nil, maxLine: Double? = nil, partialInterval: Double? = nil) {
        self.pause = pause
        self.sentencePause = sentencePause
        self.maxLine = maxLine
        self.partialInterval = partialInterval
    }

    private enum CodingKeys: String, CodingKey { case pause, sentencePause, maxLine, partialInterval }

    /// Lenient: a key of the wrong type is ignored on its own (its default
    /// applies) instead of making the whole settings file unreadable.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        pause = try? c.decodeIfPresent(Double.self, forKey: .pause)
        sentencePause = try? c.decodeIfPresent(Double.self, forKey: .sentencePause)
        maxLine = try? c.decodeIfPresent(Double.self, forKey: .maxLine)
        partialInterval = try? c.decodeIfPresent(Double.self, forKey: .partialInterval)
    }
}
