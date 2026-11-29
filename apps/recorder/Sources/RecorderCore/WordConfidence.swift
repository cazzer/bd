// Per-word confidence (transcript-word-confidence, design.md decisions 1-4;
// meeting-recorder spec, "Uncertain words are captured on finals"). An
// engine that can score words returns them with the text; on a final the
// pipeline keeps the words below the threshold, lowest first, up to a cap,
// and locates each in the cleaned text so a reader can mark it.

import Foundation

/// One word as the engine heard it. Times are seconds from the chunk's first sample.
public struct TranscribedWord: Sendable, Equatable {
    public var text: String
    public var start: Double
    public var end: Double
    /// 0-1.
    public var probability: Double

    public init(text: String, start: Double, end: Double, probability: Double) {
        self.text = text
        self.start = start
        self.end = end
        self.probability = probability
    }
}

/// What an engine returns for one chunk. `words` is empty when the engine
/// cannot score words (Apple Speech, partials, test fakes).
public struct Transcription: Sendable, Equatable {
    public var text: String
    public var words: [TranscribedWord]

    public init(text: String, words: [TranscribedWord] = []) {
        self.text = text
        self.words = words
    }
}

/// The contract's uncertain-word entry (packages/core/src/meetings.ts, `UncertainWord`).
public struct UncertainWord: Sendable, Equatable, Codable {
    /// Position among the delivered text's whitespace-separated words, from 0.
    public var index: Int
    public var word: String
    /// Seconds from the utterance's start.
    public var offset: Double
    public var duration: Double
    public var score: Double
    /// Absolute path of the clip, when one was written.
    public var clip: String?

    public init(index: Int, word: String, offset: Double, duration: Double, score: Double, clip: String? = nil) {
        self.index = index
        self.word = word
        self.offset = offset
        self.duration = duration
        self.score = score
        self.clip = clip
    }
}

public struct UncertaintyConfig: Sendable, Equatable {
    /// Words scored below this are uncertain.
    public var threshold: Double = 0.8
    /// At most this many per line (the contract's cap).
    public var maxPerLine: Int = 8
    /// Whether clips are written.
    public var clips: Bool = true

    public init(threshold: Double = 0.8, maxPerLine: Int = 8, clips: Bool = true) {
        self.threshold = threshold
        self.maxPerLine = maxPerLine
        self.clips = clips
    }
}

public enum UncertainWords {
    /// The uncertain words of a final, located in `text` (the cleaned text
    /// that is delivered), lowest score first, at most `config.maxPerLine`.
    /// Words are matched in order, so a repeated word resolves to the right
    /// occurrence; a word not found in the text is left out, as are words
    /// of one character and pure punctuation.
    public static func select(_ words: [TranscribedWord], in text: String, config: UncertaintyConfig) -> [UncertainWord] {
        let tokens = text.split(whereSeparator: \.isWhitespace).map { EchoFilter.words(String($0)).joined() }
        var cursor = 0
        var found: [UncertainWord] = []
        for word in words {
            let bare = EchoFilter.words(word.text).joined()
            guard !bare.isEmpty else { continue }
            guard let at = tokens[cursor...].firstIndex(of: bare) else { continue }
            cursor = at + 1
            guard word.probability < config.threshold, bare.count > 1 else { continue }
            let cleanWord = String(text.split(whereSeparator: \.isWhitespace)[at])
            found.append(UncertainWord(
                index: at,
                word: String(cleanWord.prefix(100)),
                offset: max(0, word.start),
                duration: max(0, word.end - word.start),
                score: min(1, max(0, word.probability))
            ))
        }
        return Array(found.sorted { $0.score < $1.score }.prefix(config.maxPerLine))
    }
}
