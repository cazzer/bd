// Optional client token for a brain that is not a loopback peer
// (recorder-token-auth; meeting-recorder spec, "Optional bearer token").
// The server exempts a loopback peer with a loopback Host, so the usual
// setup needs nothing; docker compose or a tailnet host needs a token minted
// there (`pnpm -s client-token create recorder --scope agent`). It is sent as
// `Authorization: Bearer` on ingest and the vocabulary slice, only when set,
// and never logged.

import Foundation

public enum RecorderAuth {
    public static let environmentKey = "BREAKDOWN_TOKEN"

    /// `--token`, else `BREAKDOWN_TOKEN`, else the settings file's `token`; blank counts as unset.
    public static func token(arguments: [String], environment: [String: String], settings: RecorderSettings) -> String? {
        var candidates: [String?] = []
        if let i = arguments.firstIndex(of: "--token"), i + 1 < arguments.count { candidates.append(arguments[i + 1]) }
        candidates.append(environment[environmentKey])
        candidates.append(settings.token)
        for case let value? in candidates {
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return nil
    }

    /// Adds the bearer header when there is a token.
    public static func authorize(_ request: inout URLRequest, token: String?) {
        guard let token else { return }
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }

    /// 401 and 403 mean the server wants a token this recorder does not have (or has wrong).
    public static func isUnauthorized(_ status: Int) -> Bool { status == 401 || status == 403 }
}

/// POST /ingest/recorder (design.md decision 5).
public struct IngestClient: Sendable {
    public typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    public static let defaultURL = URL(string: "http://127.0.0.1:5320/ingest/recorder")!

    public let url: URL
    public let token: String?
    private let fetch: Fetch

    public init(url: URL, token: String? = nil, fetch: Fetch? = nil) {
        self.url = url
        self.token = token
        self.fetch = fetch ?? { request in try await URLSession.shared.data(for: request) }
    }

    public func send(_ body: Data) async -> DeliveryOutcome {
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        RecorderAuth.authorize(&request, token: token)
        request.httpBody = body
        do {
            let (data, response) = try await fetch(request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let message = String(data: data.prefix(300), encoding: .utf8) ?? ""
            switch code {
            case 200: return .delivered
            case 400, 413: return .rejected("HTTP \(code): \(message)")
            case 401, 403:
                return .unauthorized(token == nil
                    ? "the brain server needs a token (HTTP \(code)): set \"token\" in settings.json"
                    : "the brain server refused the token (HTTP \(code)): mint a new one and update \"token\" in settings.json")
            case 404: return .retryable("the brain server has no /ingest/recorder yet; restart it (pnpm mcp:service)")
            default: return .retryable("HTTP \(code): \(message)")
            }
        } catch {
            return .retryable("brain server unreachable at \(url.host() ?? "?"):\(url.port ?? 0) (\(error.localizedDescription))")
        }
    }
}
