// Capture (design.md decision 2). Both sources hand out 16 kHz mono float
// samples, in order, through an AsyncStream; nothing is ever written to
// disk. The microphone comes from AVAudioEngine. System audio comes from a
// Core Audio process tap — a global stereo tap that excludes nothing (the
// recorder plays no audio) — wrapped in a private aggregate device and
// read through an IO proc. A process tap needs only the System Audio
// Recording permission, not Screen Recording.

@preconcurrency import AVFoundation
import CoreAudio
import Foundation
import RecorderCore

/// Converts any PCM format to 16 kHz mono float. One per source, since an
/// AVAudioConverter is bound to its input format.
final class Resampler: @unchecked Sendable {
    let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: transcriptionSampleRate, channels: 1, interleaved: false)!
    private let converter: AVAudioConverter

    init(from source: AVAudioFormat) throws {
        guard let c = AVAudioConverter(from: source, to: target) else {
            throw RecorderError("cannot convert audio from \(source) to 16 kHz mono")
        }
        // Voice processing can hand the mic over as several channels; mix them down.
        c.downmix = true
        converter = c
    }

    func convert(_ buffer: AVAudioPCMBuffer) -> [Float] {
        let ratio = target.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return [] }
        nonisolated(unsafe) var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed {
                status.pointee = .noDataNow
                return nil
            }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, let data = out.floatChannelData else { return [] }
        return Array(UnsafeBufferPointer(start: data[0], count: Int(out.frameLength)))
    }
}

struct RecorderError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

protocol AudioSource: AnyObject {
    /// Starts capturing; samples arrive in order on `continuation`.
    func start(_ continuation: AsyncStream<[Float]>.Continuation) throws
    func stop()
}

/// The microphone. In a call, macOS voice processing (echo cancellation)
/// can be enabled on the input (add-speaker-diarization, design.md
/// decision 5), with other-audio ducking at its minimum so the call does
/// not get quieter. If voice processing cannot be enabled or the engine
/// will not start with it (known trouble with some device combinations),
/// the mic is captured without it and `onNotice` says so.
final class MicCapture: AudioSource {
    private var engine = AVAudioEngine()
    private let voiceProcessing: Bool
    private let onNotice: @Sendable (String) -> Void

    init(voiceProcessing: Bool = false, onNotice: @escaping @Sendable (String) -> Void = { _ in }) {
        self.voiceProcessing = voiceProcessing
        self.onNotice = onNotice
    }

    func start(_ continuation: AsyncStream<[Float]>.Continuation) throws {
        if voiceProcessing {
            do {
                try startEngine(continuation, voiceProcessing: true)
                onNotice("mic: voice processing on")
                return
            } catch {
                engine.inputNode.removeTap(onBus: 0)
                engine.stop()
                engine = AVAudioEngine()
                onNotice("mic: voice processing unavailable (\(error.localizedDescription)); recording without it")
            }
        }
        try startEngine(continuation, voiceProcessing: false)
    }

    private func startEngine(_ continuation: AsyncStream<[Float]>.Continuation, voiceProcessing: Bool) throws {
        let input = engine.inputNode
        if voiceProcessing {
            try input.setVoiceProcessingEnabled(true)
            input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
                enableAdvancedDucking: false, duckingLevel: .min
            )
            // Voice processing pairs input with output; the recorder plays
            // nothing, so keep the (empty) output path silent.
            engine.mainMixerNode.outputVolume = 0
        }
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw RecorderError("no microphone input is available") }
        let resampler = try Resampler(from: format)
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            continuation.yield(resampler.convert(buffer))
        }
        engine.prepare()
        try engine.start()
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

final class SystemAudioCapture: AudioSource {
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private let queue = DispatchQueue(label: "dev.breakdown.recorder.system-audio")

    func start(_ continuation: AsyncStream<[Float]>.Continuation) throws {
        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        description.uuid = UUID()
        description.name = "Breakdown Recorder"
        description.isPrivate = true
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tapID), "create the system audio tap (is System Audio Recording allowed for Breakdown Recorder?)")

        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var address = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        try check(AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &asbd), "read the tap's audio format")
        guard let format = AVAudioFormat(streamDescription: &asbd) else { throw RecorderError("the tap reported an unusable audio format") }
        let resampler = try Resampler(from: format)

        let outputUID = try defaultOutputDeviceUID()
        let aggregate: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Breakdown Recorder Tap",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: description.uuid.uuidString]],
        ]
        try check(AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &aggregateID), "create the capture device")

        try check(AudioDeviceCreateIOProcIDWithBlock(&ioProcID, aggregateID, queue) { _, inputData, _, _, _ in
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: inputData, deallocator: nil) else { return }
            continuation.yield(resampler.convert(buffer))
        }, "attach to the capture device")
        try check(AudioDeviceStart(aggregateID, ioProcID), "start the capture device")
    }

    func stop() {
        if aggregateID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateID, ioProcID)
            if let id = ioProcID { AudioDeviceDestroyIOProcID(aggregateID, id) }
            AudioHardwareDestroyAggregateDevice(aggregateID)
        }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
        ioProcID = nil
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
    }

    private func defaultOutputDeviceUID() throws -> String {
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultSystemOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device), "find the default output device")
        var uid: Unmanaged<CFString>?
        size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        address.mSelector = kAudioDevicePropertyDeviceUID
        try check(AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid), "read the output device's id")
        guard let value = uid?.takeRetainedValue() else { throw RecorderError("the output device has no id") }
        return value as String
    }

    private func check(_ status: OSStatus, _ what: String) throws {
        guard status == noErr else { throw RecorderError("could not \(what) (OSStatus \(status))") }
    }
}
