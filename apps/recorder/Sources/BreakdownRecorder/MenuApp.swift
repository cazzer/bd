// The menu-bar app (meeting-recorder spec): explicit start/stop in two
// modes, a recording indicator that is red exactly while audio is being
// captured, the live engine and model download state, and delivery status.

import AppKit
@preconcurrency import AVFoundation
import RecorderCore

@MainActor
final class RecorderController: NSObject, NSApplicationDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let stateLine = NSMenuItem(title: "Idle", action: nil, keyEquivalent: "")
    private let engineLine = NSMenuItem(title: "Engine: starting…", action: nil, keyEquivalent: "")
    private let speakersLine = NSMenuItem(title: "Speakers: starting…", action: nil, keyEquivalent: "")
    private let deliveryLine = NSMenuItem(title: "Brain: nothing sent yet", action: nil, keyEquivalent: "")
    private var startCall: NSMenuItem!
    private var startSolo: NSMenuItem!
    private var stopItem: NSMenuItem!

    private let ingest: IngestClient
    private var engines: EngineProvider!
    private var diarizers: DiarizerProvider!
    private var settings = RecorderSettings()
    private var vocabulary: MeetingVocabulary?
    private var sweeper: Timer?

    private var deliverer: Deliverer?
    private var wiring: MeetingWiring?
    private var sources: [AudioSource] = []
    private var meeting: MeetingState?
    private var ticker: Timer?
    private var stopping = false
    private var panel: StatusPanel?

    init(ingest: IngestClient) {
        self.ingest = ingest
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        settings = RecorderSettings.load(from: Paths.settings)
        let fallback = VocabularyConfig.resolved(settings, legacyFile: Paths.legacyVocabulary)
        engines = EngineProvider(modelBase: Paths.models, vocabulary: Vocabulary.merge(pinned: fallback.pinned, terms: fallback.fallback)) { [weak self] name in
            Task { @MainActor in self?.engineLine.title = "Engine: \(name)" }
        }
        sweepClips()
        sweeper = Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { _ in
            Task { @MainActor in RecorderController.sweepClipsNow() }
        }
        let choice = DiarizerChoice(rawValue: settings.diarizer ?? "") ?? .sortformer
        diarizers = DiarizerProvider(choice: choice, modelBase: Paths.models) { [weak self] line in
            Task { @MainActor in self?.speakersLine.title = line }
        }
        buildMenu()
        setIcon(recording: false)
        Task { await engines.startLoadingWhisper() }
        Task { await diarizers.startLoading() }
        Task {
            await closeCrashedMeeting()
            // `--autostart solo|call`: start recording at launch, for scripted
            // checks. Still an explicit choice: it is a launch argument the
            // person typed, never a default.
            if let i = CommandLine.arguments.firstIndex(of: "--autostart"), i + 1 < CommandLine.arguments.count,
               let mode = MeetingMode(rawValue: CommandLine.arguments[i + 1]) {
                await start(mode)
            }
        }
    }

    /// A quit from outside (Dock, `osascript -e 'quit app "Breakdown Recorder"'`)
    /// finishes the recording first, the same as the menu's Quit.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard meeting != nil else { return .terminateNow }
        Task {
            await stop()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    /// A small floating window with the recording state and a Stop button, so
    /// the recording can be seen and stopped when the menu-bar icon is hidden
    /// (behind the notch on a crowded menu bar).
    private func showPanel() {
        if panel == nil {
            panel = StatusPanel(onStop: { [weak self] in Task { await self?.stop() } })
        }
        panel?.update(state: stateLine.title, delivery: deliveryLine.title, recording: true)
        panel?.orderFrontRegardless()
    }

    // MARK: Menu

    private func buildMenu() {
        for line in [stateLine, engineLine, speakersLine, deliveryLine] {
            line.isEnabled = false
            menu.addItem(line)
        }
        menu.addItem(.separator())
        startCall = menu.addItem(withTitle: "Start call", action: #selector(startCallRecording), keyEquivalent: "")
        startSolo = menu.addItem(withTitle: "Start solo brainstorm", action: #selector(startSoloRecording), keyEquivalent: "")
        stopItem = menu.addItem(withTitle: "Stop", action: #selector(stopRecording), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Edit settings…", action: #selector(editSettings), keyEquivalent: "")
        menu.addItem(withTitle: "Quit Breakdown Recorder", action: #selector(quit), keyEquivalent: "q")
        for item in menu.items where item.action != nil { item.target = self }
        menu.autoenablesItems = false
        statusItem.menu = menu
        refreshControls()
    }

    private func refreshControls() {
        let recording = meeting != nil
        startCall.isEnabled = !recording && !stopping
        startSolo.isEnabled = !recording && !stopping
        stopItem.isEnabled = recording && !stopping
    }

    private func setIcon(recording: Bool) {
        guard let button = statusItem.button else { return }
        if recording {
            let config = NSImage.SymbolConfiguration(paletteColors: [.systemRed])
            button.image = NSImage(systemSymbolName: "record.circle.fill", accessibilityDescription: "Recording")?.withSymbolConfiguration(config)
            button.image?.isTemplate = false
        } else {
            button.image = NSImage(systemSymbolName: "waveform", accessibilityDescription: "Breakdown Recorder")
            button.image?.isTemplate = true
        }
    }

    // MARK: Actions

    @objc private func startCallRecording() { Task { await start(.call) } }
    @objc private func startSoloRecording() { Task { await start(.solo) } }
    @objc private func stopRecording() { Task { await stop() } }

    @objc private func editSettings() {
        if !FileManager.default.fileExists(atPath: Paths.settings.path) {
            try? FileManager.default.createDirectory(at: Paths.support, withIntermediateDirectories: true)
            try? Data("{}\n".utf8).write(to: Paths.settings)
        }
        NSWorkspace.shared.open(Paths.settings)
        stateLine.title = meeting == nil ? "Settings apply on next launch" : stateLine.title
    }

    /// Deletes uncertain-word clips older than 7 days: at launch and hourly.
    private func sweepClips() { Self.sweepClipsNow() }

    private static func sweepClipsNow() {
        let deleted = ClipStore(root: Paths.clips).sweep()
        if deleted > 0 { NSLog("[recorder] deleted %d expired clip(s)", deleted) }
    }

    @objc private func quit() {
        Task {
            if meeting != nil { await stop() }
            NSApp.terminate(nil)
        }
    }

    private func start(_ mode: MeetingMode) async {
        guard meeting == nil else { return }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            stateLine.title = "Microphone access is off — allow it in System Settings › Privacy"
            return
        }
        let startedAt = Date()
        let state = MeetingState(title: meetingTitle(mode: mode, at: startedAt), mode: mode, startedAt: startedAt)
        let deliverer = Deliverer(meeting: state, client: ingest) { [weak self] status in
            Task { @MainActor in self?.show(status) }
        }
        let engines = self.engines!
        settings = RecorderSettings.load(from: Paths.settings)
        let vocabulary = MeetingVocabulary(
            meetingId: state.id,
            config: VocabularyConfig.resolved(settings, legacyFile: Paths.legacyVocabulary),
            client: VocabularyClient(endpoint: VocabularyClient.endpoint(forIngest: ingest.url), token: ingest.token),
            apply: { terms in await engines.setVocabulary(terms) },
            onNote: { NSLog("[recorder] %@", $0) }
        )
        await vocabulary.start()
        let clips = UncertaintyConfig.resolved(settings).clips ? ClipStore(root: Paths.clips) : nil
        let wiring = MeetingWiring(
            streams: mode.streams,
            mode: mode,
            settings: settings,
            startedAt: startedAt,
            meetingId: state.id,
            clips: clips,
            clock: .firstSamples,
            engine: { await engines.current() },
            diarizers: diarizers,
            sink: { await deliverer.submit($0) },
            onError: { message in NSLog("[recorder] %@", message) }
        )
        let voiceProcessing = mode == .call && (settings.voiceProcessing ?? true)
            && !CommandLine.arguments.contains("--no-voice-processing")
        var sources: [AudioSource] = []
        do {
            for stream in mode.streams {
                let source: AudioSource = stream == .mic
                    ? MicCapture(voiceProcessing: voiceProcessing) { message in NSLog("[recorder] %@", message) }
                    : SystemAudioCapture()
                try source.start(wiring.runners[stream]!.continuation)
                sources.append(source)
            }
        } catch {
            for s in sources { s.stop() }
            await vocabulary.stop()
            await wiring.finish()
            stateLine.title = "Could not start: \(error.localizedDescription)"
            return
        }
        meeting = state
        self.deliverer = deliverer
        self.wiring = wiring
        self.vocabulary = vocabulary
        self.sources = sources
        OpenMeetingRecord(id: state.id, title: state.title, mode: mode.rawValue, startedAt: startedAt, lastActivityAt: startedAt).save()
        await deliverer.start()
        setIcon(recording: true)
        refreshControls()
        showPanel()
        ticker = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        tick()
    }

    private func stop() async {
        guard let meeting, let deliverer, !stopping else { return }
        stopping = true
        refreshControls()
        for s in sources { s.stop() }
        setIcon(recording: false)
        ticker?.invalidate()
        stateLine.title = "Finishing transcription…"
        await vocabulary?.stop()
        vocabulary = nil
        await wiring?.finish()
        if let dropped = await wiring?.echo?.dropped.count, dropped > 0 {
            NSLog("[recorder] echo suppression dropped %d mic line(s)", dropped)
        }
        await deliverer.end(at: Date())
        let delivered = await deliverer.drain(timeout: 60)
        stateLine.title = delivered ? "Saved \(meeting.title)" : "Stopped; some text is still unsent (brain server unreachable)"
        panel?.update(state: stateLine.title, delivery: deliveryLine.title, recording: false)
        if delivered { OpenMeetingRecord.clear() }
        self.meeting = nil
        self.deliverer = nil
        wiring = nil
        sources = []
        stopping = false
        refreshControls()
    }

    private func tick() {
        guard let meeting else { return }
        let elapsed = Int(Date().timeIntervalSince(meeting.startedAt))
        stateLine.title = "● Recording \(meeting.mode == .call ? "call" : "solo brainstorm") — \(elapsed / 60):\(String(format: "%02d", elapsed % 60))"
        panel?.update(state: stateLine.title, delivery: deliveryLine.title, recording: true)
        if var record = OpenMeetingRecord.load() {
            record.lastActivityAt = Date()
            record.save()
        }
    }

    private func show(_ status: DeliveryStatus) {
        if status.needsToken {
            deliveryLine.title = "Brain: needs a token — \(status.problem ?? "set \"token\" in settings.json")"
        } else if let problem = status.problem {
            deliveryLine.title = "Brain: delivery paused — \(problem)"
        } else {
            deliveryLine.title = "Brain: \(status.delivered) utterance(s) saved"
        }
        panel?.update(state: stateLine.title, delivery: deliveryLine.title, recording: meeting != nil && !stopping)
    }

    /// A meeting left `recording` by a crash or force-quit is closed at its last known activity.
    private func closeCrashedMeeting() async {
        guard let record = OpenMeetingRecord.load(), let mode = MeetingMode(rawValue: record.mode) else { return }
        var state = MeetingState(id: record.id, title: record.title, mode: mode, startedAt: record.startedAt)
        state.status = .ended
        state.endedAt = max(record.lastActivityAt, record.startedAt)
        guard let body = try? IngestPayload.encode(meeting: state, utterances: []) else { return }
        if await ingest.send(body) == .delivered { OpenMeetingRecord.clear() }
    }
}
