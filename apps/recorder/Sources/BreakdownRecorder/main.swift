// Entry point: `--replay <file>` (or its first name, `--transcribe-file`)
// runs headless and exits (FileMode.swift);
// otherwise this is the menu-bar app (MenuApp.swift), which also takes
// `--autostart solo|call` to begin recording at launch. The ingest URL is
// `--ingest-url`, else BREAKDOWN_INGEST_URL, else the brain server's
// default loopback address; the vocabulary slice is read from the same
// server. A client token (recorder-token-auth) is `--token`, else
// BREAKDOWN_TOKEN, else `token` in the settings file (replay's `--settings`
// file when given), and is sent only when set.

import AppKit
import Foundation
import RecorderCore

let arguments = CommandLine.arguments

func ingestURL() -> URL {
    if let i = arguments.firstIndex(of: "--ingest-url"), i + 1 < arguments.count, let url = URL(string: arguments[i + 1]) { return url }
    if let env = ProcessInfo.processInfo.environment["BREAKDOWN_INGEST_URL"], let url = URL(string: env) { return url }
    return IngestClient.defaultURL
}

func settingsForToken() -> RecorderSettings {
    if let i = arguments.firstIndex(of: "--settings"), i + 1 < arguments.count {
        return RecorderSettings.load(from: URL(fileURLWithPath: arguments[i + 1]))
    }
    return RecorderSettings.load(from: Paths.settings)
}

let client = IngestClient(
    url: ingestURL(),
    token: RecorderAuth.token(arguments: arguments, environment: ProcessInfo.processInfo.environment, settings: settingsForToken())
)

if ["--replay", "--transcribe-file", "--replay-mic", "--replay-system"].contains(where: arguments.contains) {
    exit(await FileMode.run(arguments, ingest: client))
}

let controller = RecorderController(ingest: client)
NSApplication.shared.delegate = controller
NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.run()
