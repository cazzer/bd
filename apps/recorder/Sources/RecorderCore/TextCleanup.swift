// What an engine returns is not always speech. Whisper in particular
// "hears" captions on silence or music ("[BLANK_AUDIO]", "(upbeat music)",
// "Thanks for watching!") and can loop a phrase. The chunker keeps most
// silence away from the engine; this drops what still gets through.
// Ordinary short replies ("Thank you.", "Yeah.") are kept: they are real
// speech far more often than artifacts in a meeting.

import Foundation

public enum TextCleanup {
    private static let artifactPhrases: Set<String> = [
        "thanks for watching",
        "thank you for watching",
        "please subscribe",
        "subtitles by the amara.org community",
    ]

    /// The text to store, or nil when it is empty or an artifact.
    public static func clean(_ raw: String) -> String? {
        var text = raw.replacingOccurrences(of: #"<\|[^|]*\|>"#, with: "", options: .regularExpression)
        // Bracketed or parenthesized non-speech annotations: [Music], (laughs), [BLANK_AUDIO].
        text = text.replacingOccurrences(of: #"[\[\(][^\]\)]{0,40}[\]\)]"#, with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.rangeOfCharacter(from: .alphanumerics) != nil else { return nil }
        let bare = text.lowercased().trimmingCharacters(in: CharacterSet.punctuationCharacters.union(.whitespaces))
        if artifactPhrases.contains(bare) { return nil }
        if isLoop(text) { return nil }
        return text
    }

    /// True when the whole text is one short phrase repeated four or more times.
    static func isLoop(_ text: String) -> Bool {
        let words = text.lowercased().split(whereSeparator: { $0.isWhitespace || $0.isPunctuation }).map(String.init)
        guard words.count >= 8 else { return false }
        for size in 1...4 where words.count % size == 0 && words.count / size >= 4 {
            let unit = Array(words.prefix(size))
            if stride(from: 0, to: words.count, by: size).allSatisfy({ Array(words[$0..<$0 + size]) == unit }) { return true }
        }
        return false
    }
}
