// Per-machine recorder settings, a JSON object in Application Support
// (`settings.json`). Every key is optional; a missing file, a missing key,
// a key of the wrong type, or an unreadable file means the default.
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

    /// Vocabulary fallback, pinned names, and slice caps (transcript-word-confidence).
    public var vocabulary: VocabularySettings?
    /// Uncertain-word threshold and clips (transcript-word-confidence).
    public var uncertainty: UncertaintySettings?
    /// Client token for a brain that is not a loopback peer (recorder-token-auth).
    public var token: String?

    public init(diarizer: String? = nil, voiceProcessing: Bool? = nil, segmentation: SegmentationSettings? = nil,
                vocabulary: VocabularySettings? = nil, uncertainty: UncertaintySettings? = nil, token: String? = nil) {
        self.token = token
        self.diarizer = diarizer
        self.voiceProcessing = voiceProcessing
        self.segmentation = segmentation
        self.vocabulary = vocabulary
        self.uncertainty = uncertainty
    }

    private enum CodingKeys: String, CodingKey { case diarizer, voiceProcessing, segmentation, vocabulary, uncertainty, token }

    /// Lenient per key: one bad key keeps its default without discarding the rest.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        diarizer = try? c.decodeIfPresent(String.self, forKey: .diarizer)
        voiceProcessing = try? c.decodeIfPresent(Bool.self, forKey: .voiceProcessing)
        segmentation = try? c.decodeIfPresent(SegmentationSettings.self, forKey: .segmentation)
        vocabulary = try? c.decodeIfPresent(VocabularySettings.self, forKey: .vocabulary)
        uncertainty = try? c.decodeIfPresent(UncertaintySettings.self, forKey: .uncertainty)
        token = try? c.decodeIfPresent(String.self, forKey: .token)
    }

    public static func decode(_ data: Data) -> RecorderSettings {
        (try? JSONDecoder().decode(RecorderSettings.self, from: data)) ?? RecorderSettings()
    }

    public static func load(from url: URL) -> RecorderSettings {
        guard let data = try? Data(contentsOf: url) else { return RecorderSettings() }
        return decode(data)
    }
}

/// The vocabulary the recorder falls back on and the slice request's caps
/// (transcript-word-confidence, design.md decision 9). Both lists are empty
/// by default: real terms come from the brain's `/vocabulary/slice`.
public struct VocabularySettings: Codable, Sendable, Equatable {
    /// Used when the slice has not answered yet in this meeting.
    public var fallback: [String]?
    /// Always first in the prompt, before the slice's terms.
    public var pinned: [String]?
    /// Slice caps (1-60, 50-1000) and refresh interval (30-3600 s).
    public var maxTerms: Int?
    public var maxChars: Int?
    public var refreshSeconds: Double?

    public init(fallback: [String]? = nil, pinned: [String]? = nil, maxTerms: Int? = nil, maxChars: Int? = nil, refreshSeconds: Double? = nil) {
        self.fallback = fallback
        self.pinned = pinned
        self.maxTerms = maxTerms
        self.maxChars = maxChars
        self.refreshSeconds = refreshSeconds
    }

    private enum CodingKeys: String, CodingKey { case fallback, pinned, maxTerms, maxChars, refreshSeconds }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        fallback = try? c.decodeIfPresent([String].self, forKey: .fallback)
        pinned = try? c.decodeIfPresent([String].self, forKey: .pinned)
        maxTerms = try? c.decodeIfPresent(Int.self, forKey: .maxTerms)
        maxChars = try? c.decodeIfPresent(Int.self, forKey: .maxChars)
        refreshSeconds = try? c.decodeIfPresent(Double.self, forKey: .refreshSeconds)
    }
}

public struct UncertaintySettings: Codable, Sendable, Equatable {
    /// Words scored below this are uncertain (0-1, default 0.8).
    public var threshold: Double?
    /// Write a clip per uncertain word (default true).
    public var clips: Bool?

    public init(threshold: Double? = nil, clips: Bool? = nil) {
        self.threshold = threshold
        self.clips = clips
    }

    private enum CodingKeys: String, CodingKey { case threshold, clips }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threshold = try? c.decodeIfPresent(Double.self, forKey: .threshold)
        clips = try? c.decodeIfPresent(Bool.self, forKey: .clips)
    }
}

extension UncertaintyConfig {
    /// The settings applied over the defaults; a threshold outside (0, 1] keeps the default.
    public static func resolved(_ settings: RecorderSettings) -> UncertaintyConfig {
        var config = UncertaintyConfig()
        if let t = settings.uncertainty?.threshold, t.isFinite, t > 0, t <= 1 { config.threshold = t }
        if let clips = settings.uncertainty?.clips { config.clips = clips }
        return config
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
