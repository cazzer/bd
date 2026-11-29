// Per-final latency for the replay report (meeting-recorder spec,
// "Transcript delivered within seconds"): seconds from the end of the
// words to the brain accepting them, summarized as nearest-rank
// percentiles.

public struct LatencyStats: Sendable {
    private var samples: [Double] = []

    public init() {}

    public struct Summary: Sendable, Equatable {
        public let count: Int
        public let p50: Double
        public let p90: Double
        public let max: Double
    }

    public mutating func record(_ seconds: Double) {
        samples.append(seconds)
    }

    public func summary() -> Summary? {
        guard !samples.isEmpty else { return nil }
        let sorted = samples.sorted()
        func rank(_ p: Double) -> Double {
            sorted[Swift.max(0, Int((p * Double(sorted.count)).rounded(.up)) - 1)]
        }
        return Summary(count: sorted.count, p50: rank(0.5), p90: rank(0.9), max: sorted[sorted.count - 1])
    }
}
