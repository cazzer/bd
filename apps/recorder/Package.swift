// swift-tools-version: 6.0
// Breakdown Recorder (add-meeting-recorder): a menu-bar app that records a
// call or a solo brainstorm, transcribes it on-device, and posts utterances
// to the brain's loopback ingest endpoint. Built with the Command Line
// Tools alone (no Xcode project); scripts/bundle.sh wraps the executable in
// a signed .app so macOS can grant it microphone and system-audio access.
//
// RecorderCore holds everything testable without a device or a model
// (chunking, batching, payloads, vocabulary); BreakdownRecorder holds
// capture, engines, the menu, and the HTTP client.

import PackageDescription

let package = Package(
    name: "BreakdownRecorder",
    platforms: [.macOS("26.0")],
    dependencies: [
        .package(url: "https://github.com/argmaxinc/WhisperKit.git", exact: "1.1.1"),
    ],
    targets: [
        .target(name: "RecorderCore"),
        .executableTarget(
            name: "BreakdownRecorder",
            dependencies: [
                "RecorderCore",
                .product(name: "WhisperKit", package: "WhisperKit"),
            ]
        ),
        .testTarget(name: "RecorderCoreTests", dependencies: ["RecorderCore"]),
    ]
)
