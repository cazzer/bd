// The terms the speech engine is told to expect (transcript-word-confidence,
// design.md decisions 8-9; meeting-recorder spec, "Per-meeting vocabulary"
// and "No built-in vocabulary"). Real terms come from the brain's
// `/vocabulary/slice` per meeting; this file holds what is per machine: a
// fallback list used until the slice answers, and pinned names always put
// first. Both are empty by default, and nothing here names an organization.
// A legacy `vocabulary.json` (a JSON array of strings) is still read as the
// fallback when the settings file has no `vocabulary.fallback`.

import Foundation

public struct VocabularyConfig: Sendable, Equatable {
    public var fallback: [String] = []
    public var pinned: [String] = []
    public var maxTerms = 24
    public var maxChars = 400
    public var refreshSeconds: Double = 120

    public init() {}

    /// The settings applied over the defaults. Caps outside the endpoint's
    /// ranges (maxTerms 1-60, maxChars 50-1000) and a refresh outside
    /// 30-3600 s keep the default.
    public static func resolved(_ settings: RecorderSettings, legacyFile: URL? = nil) -> VocabularyConfig {
        var config = VocabularyConfig()
        let v = settings.vocabulary
        if let fallback = v?.fallback {
            config.fallback = Vocabulary.cleaned(fallback)
        } else if let legacyFile, let legacy = Vocabulary.loadLegacy(from: legacyFile) {
            config.fallback = legacy
        }
        config.pinned = Vocabulary.cleaned(v?.pinned ?? [])
        if let n = v?.maxTerms, (1...60).contains(n) { config.maxTerms = n }
        if let n = v?.maxChars, (50...1000).contains(n) { config.maxChars = n }
        if let s = v?.refreshSeconds, s.isFinite, (30...3600).contains(s) { config.refreshSeconds = s }
        return config
    }
}

public enum Vocabulary {
    /// The prompt text: the terms as a comma list, the way they would appear in a transcript.
    public static func prompt(_ words: [String]) -> String {
        words.isEmpty ? "" : " " + words.joined(separator: ", ") + "."
    }

    /// Pinned names first, then the other terms, without case-insensitive repeats.
    public static func merge(pinned: [String], terms: [String]) -> [String] {
        var seen = Set<String>()
        return cleaned(pinned + terms).filter { seen.insert($0.lowercased()).inserted }
    }

    /// The longest prefix of `terms` whose prompt fits `maxTokens`, dropping
    /// whole terms from the end (the slice lists corrections first).
    public static func fit(_ terms: [String], maxTokens: Int, tokenCount: ([String]) -> Int) -> [String] {
        var kept = terms
        while !kept.isEmpty, tokenCount(kept) > maxTokens { kept.removeLast() }
        return kept
    }

    /// Trimmed, non-empty.
    public static func cleaned(_ words: [String]) -> [String] {
        words.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    /// A legacy vocabulary file's terms, or nil when it is missing or unreadable.
    public static func loadLegacy(from url: URL) -> [String]? {
        guard let data = try? Data(contentsOf: url),
              let words = try? JSONDecoder().decode([String].self, from: data)
        else { return nil }
        return cleaned(words)
    }
}
