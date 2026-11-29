// A floating status window: recording state, delivery state, and a Stop
// button. Shown whenever a recording starts, because the menu-bar icon can
// be hidden behind the notch.

import AppKit

@MainActor
final class StatusPanel: NSPanel {
    private let stateLabel = NSTextField(labelWithString: "")
    private let deliveryLabel = NSTextField(labelWithString: "")
    private let button = NSButton(title: "Stop", target: nil, action: nil)
    private let onStop: () -> Void

    init(onStop: @escaping () -> Void) {
        self.onStop = onStop
        super.init(contentRect: NSRect(x: 0, y: 0, width: 340, height: 96),
                   styleMask: [.titled, .closable, .utilityWindow, .nonactivatingPanel],
                   backing: .buffered, defer: false)
        title = "Breakdown Recorder"
        level = .floating
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        stateLabel.font = .boldSystemFont(ofSize: 13)
        deliveryLabel.font = .systemFont(ofSize: 11)
        deliveryLabel.textColor = .secondaryLabelColor
        deliveryLabel.lineBreakMode = .byTruncatingTail
        button.target = self
        button.action = #selector(pressed)
        button.bezelStyle = .rounded
        button.keyEquivalent = "\r"

        let stack = NSStackView(views: [stateLabel, deliveryLabel, button])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 6
        stack.edgeInsets = NSEdgeInsets(top: 12, left: 14, bottom: 12, right: 14)
        contentView = stack

        if let screen = NSScreen.main {
            let f = screen.visibleFrame
            setFrameTopLeftPoint(NSPoint(x: f.maxX - 360, y: f.maxY - 20))
        }
    }

    func update(state: String, delivery: String, recording: Bool) {
        stateLabel.stringValue = state
        stateLabel.textColor = recording ? .systemRed : .labelColor
        deliveryLabel.stringValue = delivery
        button.title = recording ? "Stop" : "Close"
        button.isEnabled = true
    }

    @objc private func pressed() {
        if button.title == "Stop" {
            button.isEnabled = false
            button.title = "Stopping…"
            onStop()
        } else {
            close()
        }
    }
}
