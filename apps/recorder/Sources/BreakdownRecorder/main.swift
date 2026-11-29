// Entry point: `--replay <file>` (or its first name, `--transcribe-file`)
// runs headless and exits (FileMode.swift);
// otherwise this is the menu-bar app (MenuApp.swift), which also takes
// `--autostart solo|call` to begin recording at launch. The ingest URL is
// `--ingest-url`, else BREAKDOWN_INGEST_URL, else the brain server's
// default loopback address.

import AppKit
import Foundation

let arguments = CommandLine.arguments

func ingestURL() -> URL {
    if let i = arguments.firstIndex(of: "--ingest-url"), i + 1 < arguments.count, let url = URL(string: arguments[i + 1]) { return url }
    if let env = ProcessInfo.processInfo.environment["BREAKDOWN_INGEST_URL"], let url = URL(string: env) { return url }
    return IngestClient.defaultURL
}

let client = IngestClient(url: ingestURL())

if ["--replay", "--transcribe-file", "--replay-mic", "--replay-system"].contains(where: arguments.contains) {
    exit(await FileMode.run(arguments, ingest: client))
}

let controller = RecorderController(ingest: client)
NSApplication.shared.delegate = controller
NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.run()
