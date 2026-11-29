// The recorder's read of the brain's transcription vocabulary
// (transcript-word-confidence, design.md decision 8; transcription-
// vocabulary design.md decision 6). `POST <server>/vocabulary/slice` with the
// meeting id and caps; the answer's terms become the engine's prompt.
//
// `MeetingVocabulary` runs it for one recording: a first request at start
// (recording never waits longer than the 1 s timeout), then one every
// `refreshSeconds`. A success replaces the terms; a failure keeps the last
// slice, or the fallback list before any slice has arrived. An empty slice
// (a brain with nothing mined yet) counts as no slice: the fallback stays. Pinned names
// always come first. The new terms go to the engine through `apply`, which
// takes effect from the next transcription; nothing already final is redone.

import Foundation

public struct RecorderError: LocalizedError, Sendable {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}

public struct VocabularySlice: Decodable, Sendable, Equatable {
    public struct Term: Decodable, Sendable, Equatable {
        public var term: String
        public var tier: String?
    }
    public var prompt: String
    public var terms: [Term]
}

public struct VocabularyClient: Sendable {
    public typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    public let endpoint: URL
    public let timeout: TimeInterval
    public let token: String?
    private let fetch: Fetch

    public init(endpoint: URL, timeout: TimeInterval = 1, token: String? = nil, fetch: Fetch? = nil) {
        self.endpoint = endpoint
        self.token = token
        self.timeout = timeout
        self.fetch = fetch ?? { request in try await URLSession.shared.data(for: request) }
    }

    /// `<origin of the ingest URL>/vocabulary/slice`: the same loopback server serves both.
    public static func endpoint(forIngest ingest: URL) -> URL {
        var parts = URLComponents(url: ingest, resolvingAgainstBaseURL: false) ?? URLComponents()
        parts.path = "/vocabulary/slice"
        parts.query = nil
        return parts.url ?? ingest
    }

    /// The slice's terms in order. Throws on a timeout, a non-200, or a body that is not a slice.
    public func terms(meetingId: UUID, maxTerms: Int, maxChars: Int) async throws -> [String] {
        var request = URLRequest(url: endpoint, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        RecorderAuth.authorize(&request, token: token)
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "meetingId": meetingId.uuidString.lowercased(), "maxTerms": maxTerms, "maxChars": maxChars,
        ])
        let fetch = self.fetch
        let timeout = self.timeout
        let sent = request
        let (data, response) = try await withThrowingTaskGroup(of: (Data, URLResponse).self) { group in
            group.addTask { try await fetch(sent) }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                throw RecorderError("vocabulary slice timed out after \(timeout) s")
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if RecorderAuth.isUnauthorized(status) { throw RecorderError("vocabulary slice needs a token (HTTP \(status))") }
        guard status == 200 else { throw RecorderError("vocabulary slice answered \(status)") }
        return try JSONDecoder().decode(VocabularySlice.self, from: data).terms.map(\.term)
    }
}

public actor MeetingVocabulary {
    public enum Source: String, Sendable { case slice, fallback, none }

    public let meetingId: UUID
    public let config: VocabularyConfig
    private let client: VocabularyClient?
    private let apply: @Sendable ([String]) async -> Void
    private let onNote: @Sendable (String) -> Void
    public private(set) var terms: [String]
    public private(set) var source: Source
    private var sliceTerms: [String]?
    private var applied: [String]?
    private var loop: Task<Void, Never>?

    public init(
        meetingId: UUID,
        config: VocabularyConfig,
        client: VocabularyClient?,
        apply: @escaping @Sendable ([String]) async -> Void,
        onNote: @escaping @Sendable (String) -> Void = { _ in }
    ) {
        self.meetingId = meetingId
        self.config = config
        self.client = client
        self.apply = apply
        self.onNote = onNote
        let initial = Vocabulary.merge(pinned: config.pinned, terms: config.fallback)
        self.terms = initial
        self.source = config.fallback.isEmpty && config.pinned.isEmpty ? .none : .fallback
    }

    /// Applies the fallback, makes the first request, and starts the refresh loop.
    public func start() async {
        await push()
        await refresh()
        guard client != nil, loop == nil else { return }
        let interval = config.refreshSeconds
        loop = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                guard !Task.isCancelled, let self else { return }
                await self.refresh()
            }
        }
    }

    public func stop() {
        loop?.cancel()
        loop = nil
    }

    /// One request. Returns whether it succeeded.
    @discardableResult
    public func refresh() async -> Bool {
        guard let client else { return false }
        do {
            let got = try await client.terms(meetingId: meetingId, maxTerms: config.maxTerms, maxChars: config.maxChars)
            sliceTerms = got
            if got.isEmpty {
                terms = Vocabulary.merge(pinned: config.pinned, terms: config.fallback)
                source = terms.isEmpty ? .none : .fallback
            } else {
                terms = Vocabulary.merge(pinned: config.pinned, terms: got)
                source = .slice
            }
            await push()
            return true
        } catch {
            onNote("vocabulary: \(error.localizedDescription); keeping \(source.rawValue) (\(terms.count) terms)")
            return false
        }
    }

    private func push() async {
        guard applied != terms else { return }
        applied = terms
        await apply(terms)
    }
}
