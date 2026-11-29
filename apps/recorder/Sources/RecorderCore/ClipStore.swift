// Uncertain-word clips (transcript-word-confidence, design.md decision 5;
// meeting-recorder spec, "No audio is stored"). The one place the recorder
// writes audio: about 2 s around a word the engine was unsure of, as 16 kHz
// mono 16-bit WAV under `<root>/<meeting>/<segment key>-<index>.wav`, so a
// re-sent final overwrites its own clips. `sweep` deletes clips older than
// the retention by modification date and never touches anything outside
// `root`. Clips are never sent anywhere; the contract carries only the path.

import Foundation

public struct ClipStore: Sendable {
    public static let retention: TimeInterval = 7 * 24 * 3600
    /// Seconds of audio kept either side of the word's midpoint.
    public static let halfWindow: Double = 1.0

    public let root: URL
    public let sampleRate: Double

    public init(root: URL, sampleRate: Double = transcriptionSampleRate) {
        self.root = root
        self.sampleRate = sampleRate
    }

    /// The sample range of a clip around a word, clamped to the chunk.
    public func range(for word: UncertainWord, chunkLength: Int) -> Range<Int> {
        let mid = (word.offset + word.duration / 2) * sampleRate
        let half = Self.halfWindow * sampleRate
        let lower = max(0, min(chunkLength, Int((mid - half).rounded())))
        let upper = max(lower, min(chunkLength, Int((mid + half).rounded())))
        return lower..<upper
    }

    public func url(meeting: UUID, key: String, index: Int) -> URL {
        root.appendingPathComponent(meeting.uuidString.lowercased(), isDirectory: true)
            .appendingPathComponent("\(key)-\(index).wav")
    }

    /// Writes the clip for `word` cut from the chunk's samples; returns its path.
    @discardableResult
    public func write(meeting: UUID, key: String, word: UncertainWord, chunk: [Float]) throws -> URL {
        let target = url(meeting: meeting, key: key, index: word.index)
        try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Self.wav(Array(chunk[range(for: word, chunkLength: chunk.count)]), sampleRate: Int(sampleRate)).write(to: target, options: .atomic)
        return target
    }

    /// Deletes clips last modified before `now - olderThan`, then empty
    /// meeting folders. Returns how many clips were deleted.
    @discardableResult
    public func sweep(olderThan age: TimeInterval = ClipStore.retention, now: Date = Date()) -> Int {
        let fm = FileManager.default
        let cutoff = now.addingTimeInterval(-age)
        guard let meetings = try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey]) else { return 0 }
        var deleted = 0
        for folder in meetings where (try? folder.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
            let files = (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            for file in files where file.pathExtension == "wav" {
                let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantFuture
                if modified < cutoff, (try? fm.removeItem(at: file)) != nil { deleted += 1 }
            }
            if (try? fm.contentsOfDirectory(atPath: folder.path))?.isEmpty == true { try? fm.removeItem(at: folder) }
        }
        return deleted
    }

    /// A RIFF/WAVE file: PCM, 16-bit, mono.
    public static func wav(_ samples: [Float], sampleRate: Int) -> Data {
        var data = Data()
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        data.append(contentsOf: Array("RIFF".utf8)); u32(36 + bytes)
        data.append(contentsOf: Array("WAVE".utf8))
        data.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1)
        u32(UInt32(sampleRate)); u32(UInt32(sampleRate * 2)); u16(2); u16(16)
        data.append(contentsOf: Array("data".utf8)); u32(bytes)
        for s in samples { u16(UInt16(bitPattern: Int16((max(-1, min(1, s)) * 32767).rounded()))) }
        return data
    }
}
