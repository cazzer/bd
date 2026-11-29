// Names and jargon the Whisper engine is told to expect (design.md
// decision 3). The list becomes the decoder's conditioning prompt, which
// is how "Bramble" stops coming out as "Brambel". Stored as a JSON array of
// strings the person edits from the menu; missing or unreadable falls back
// to the defaults.

import Foundation

public enum Vocabulary {
    public static let defaults: [String] = [
        "Bramble", "Grinder", "Fernhill", "MK's", "Halden", "Copper Kettle", "K-L-M",
        "breakdown", "Claude", "Fathom", "OpenSpec", "beads", "Asana", "BigQuery",
    ]

    public static func load(from url: URL) -> [String] {
        guard let data = try? Data(contentsOf: url),
              let words = try? JSONDecoder().decode([String].self, from: data)
        else { return defaults }
        let cleaned = words.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        return cleaned.isEmpty ? defaults : cleaned
    }

    /// Writes the defaults when no file exists yet, so "Edit vocabulary…" has something to open.
    public static func ensureFile(at url: URL) throws {
        guard !FileManager.default.fileExists(atPath: url.path) else { return }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted]
        try encoder.encode(defaults).write(to: url)
    }

    /// The prompt text: the terms as a comma list, the way they would appear in a transcript.
    public static func prompt(_ words: [String]) -> String {
        " " + words.joined(separator: ", ") + "."
    }
}
