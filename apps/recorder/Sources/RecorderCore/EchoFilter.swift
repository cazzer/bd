// Echo suppression, text layer (add-speaker-diarization, design.md
// decision 6; meeting-recorder spec, "Echo suppression on the
// microphone"). On laptop speakers the mic hears the call a moment after
// the system tap does, and the copy is transcribed a second time as `me`.
// This drops a mic line whose words repeat a recent system line.
//
// One filter per call, shared by the two pipelines:
//   - the system side reports its chunks (open, queued for the final
//     transcription, settled) and every system line it produces;
//   - the mic side asks `admit` before delivering anything.
//
// Mic partials are held back (never delivered) while the call side is
// talking or was within `holdWindow`, because the contract has no delete:
// a partial sent for a line that later turns out to be an echo would stay
// in the brain. A mic final first waits until every system chunk that
// started before the mic line ended has been transcribed (bounded by
// `finalWait`), then is compared with the system lines around it.
//
// Mic lines are also cut where call lines start and end (tunable-line-
// segmentation): with long lines, the echo of a call line and the
// person's own reply would otherwise share one mic line that matches no
// single call line. `takeBoundaries` hands the mic runner those times.
//
// Matching is on normalized words in order: the mic line is an echo when
// at least `minMatch` of its words appear, in order, in one system line
// near it in time. A one-word mic line is an echo when that word is in a
// system line that overlaps it closely. Times are wall-clock Dates, which
// both streams share once their clocks are anchored (decision 7).

import Foundation

public struct EchoFilterConfig: Sendable, Equatable {
    /// Mic partials are held while the call side spoke this recently.
    public var holdWindow: Double = 8
    /// A system line this far before the mic line can be its original.
    public var lookBack: Double = 8
    /// …and this far after it (clock jitter).
    public var lookAhead: Double = 2
    /// Share of the mic line's words that must appear in order.
    public var minMatch: Double = 0.6
    /// A one-word mic line must overlap the system line within this slack.
    public var singleWordSlack: Double = 1.5
    /// How long a mic final waits for the system side to catch up.
    public var finalWait: Double = 3
    /// System lines older than this behind the newest are forgotten.
    public var retention: Double = 30
    /// The echo of a call line ends this long after the line itself
    /// (speaker-to-mic delay plus room tail); mic lines are cut there.
    public var echoTail: Double = 0.3

    public init() {}
}

public actor EchoFilter {
    public let config: EchoFilterConfig
    public private(set) var dropped: [PendingUtterance] = []

    private struct SystemLine {
        var words: [String]
        var start: Date
        var end: Date
    }
    private var lines: [String: SystemLine] = [:]
    private var openSince: Date?
    private var queued: [String: Date] = [:]
    private var lastSystemEnd: Date?
    private var boundaries: [Date] = []
    private var systemThrough: Date?

    public init(config: EchoFilterConfig = EchoFilterConfig()) {
        self.config = config
    }

    // MARK: System side

    /// The system chunker's open chunk start, or nil when it has none.
    public func systemChunkOpen(since: Date?) {
        openSince = since
        if let since { boundaries.append(since) }
    }

    /// A system line closed (reported when the chunker closes it, before
    /// it is transcribed, so the mic can still cut its open line there).
    public func systemLineEnded(at time: Date) {
        boundaries.append(time.addingTimeInterval(config.echoTail))
    }

    /// The system runner has chunked audio up to `time` (`.distantFuture` when it has finished).
    public func systemProgress(through time: Date) {
        systemThrough = max(systemThrough ?? time, time)
    }

    /// Waits (up to `timeout`) until the system side has chunked audio up to
    /// `time`, so the mic never cuts a line before the call boundaries for
    /// that moment are known. Live, both streams run in real time and this
    /// returns at once; in a max-speed replay it keeps the mic in step.
    public func waitForSystem(through time: Date, timeout: Double = 2) async {
        let deadline = Date().addingTimeInterval(timeout)
        while (systemThrough ?? .distantPast) < time, Date() < deadline {
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
    }

    /// Times where a call line started or ended (plus `echoTail`) since the
    /// last call, in order: where the mic runner cuts its open line.
    public func takeBoundaries() -> [Date] {
        defer { boundaries = [] }
        return boundaries.sorted()
    }

    /// A system final is queued for transcription.
    public func systemFinalQueued(key: String, start: Date) {
        queued[key] = start
    }

    /// A system final was delivered or dropped.
    public func systemFinalSettled(key: String) {
        queued.removeValue(forKey: key)
    }

    /// Every system line, partial or final; the newest text per key wins.
    public func systemLine(_ u: PendingUtterance) {
        lines[u.key] = SystemLine(words: Self.words(u.text), start: u.occurredAt, end: u.endedAt)
        if u.final { lastSystemEnd = max(lastSystemEnd ?? u.endedAt, u.endedAt) }
        let horizon = (lastSystemEnd ?? u.endedAt).addingTimeInterval(-config.retention)
        lines = lines.filter { $0.value.end >= horizon }
    }

    // MARK: Mic side

    /// Whether a mic line may be delivered.
    public func admit(_ u: PendingUtterance) async -> Bool {
        if !u.final { return !systemRecentlyActive(at: u.occurredAt) }
        let deadline = Date().addingTimeInterval(config.finalWait)
        while let pending = systemPendingSince(), pending <= u.endedAt, Date() < deadline {
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        if isEcho(u) {
            dropped.append(u)
            return false
        }
        return true
    }

    private func systemRecentlyActive(at time: Date) -> Bool {
        if openSince != nil || !queued.isEmpty { return true }
        guard let last = lastSystemEnd else { return false }
        return time < last.addingTimeInterval(config.holdWindow)
    }

    private func systemPendingSince() -> Date? {
        ([openSince].compactMap { $0 } + queued.values).min()
    }

    private func isEcho(_ u: PendingUtterance) -> Bool {
        let mic = Self.words(u.text)
        guard !mic.isEmpty else { return false }
        let from = u.occurredAt.addingTimeInterval(-config.lookBack)
        let to = u.endedAt.addingTimeInterval(config.lookAhead)
        for line in lines.values where line.end >= from && line.start <= to && !line.words.isEmpty {
            if mic.count == 1 {
                let near = line.end >= u.occurredAt.addingTimeInterval(-config.singleWordSlack)
                    && line.start <= u.endedAt.addingTimeInterval(config.singleWordSlack)
                if near && line.words.contains(mic[0]) { return true }
                continue
            }
            if Double(Self.inOrderMatches(mic, line.words)) >= config.minMatch * Double(mic.count) { return true }
        }
        return false
    }

    /// Lowercased words, punctuation stripped (apostrophes kept).
    public static func words(_ text: String) -> [String] {
        let kept = text.lowercased().unicodeScalars.map { scalar -> Character in
            CharacterSet.alphanumerics.contains(scalar) || scalar == "'" ? Character(scalar) : " "
        }
        return String(kept).split(separator: " ").map(String.init)
    }

    /// Longest common subsequence length: how many of `a`'s words appear in `b` in order.
    public static func inOrderMatches(_ a: [String], _ b: [String]) -> Int {
        guard !a.isEmpty, !b.isEmpty else { return 0 }
        var previous = [Int](repeating: 0, count: b.count + 1)
        var current = previous
        for x in a {
            for (j, y) in b.enumerated() {
                current[j + 1] = x == y ? previous[j] + 1 : max(previous[j + 1], current[j])
            }
            swap(&previous, &current)
        }
        return previous[b.count]
    }
}
