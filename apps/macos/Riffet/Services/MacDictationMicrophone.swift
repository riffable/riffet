import AppKit
import AVFoundation
import Foundation
import RiffetKit

/// The Mac microphone for voice input: 16 kHz mono PCM16LE in exact 100 ms frames (3 200 bytes),
/// each paired with its normalized RMS loudness (`0...1`).
final class MacDictationMicrophone: NSObject, DictationMicrophone, @unchecked Sendable {
    private static let frameBytes = 3200
    private static let sampleRate: Double = 16_000
    /// One serial queue keeps a stop's engine teardown ahead of the next start's setup, and keeps
    /// CoreAudio device startup off the main thread.
    private static let audio = DispatchQueue(label: "riffet.dictation.microphone", qos: .userInitiated)

    private let lock = NSLock()
    private var engine: AVAudioEngine?
    private var defaultObservers: [NSObjectProtocol] = []
    private var workspaceObservers: [NSObjectProtocol] = []
    /// Bumped by every start and stop so a permission answer, tap callback or notification from an
    /// earlier run is ignored.
    private var run = 0

    deinit {
        stop()
    }

    static var permissionDenied: Bool {
        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        return status == .denied || status == .restricted
    }

    static func openSystemSettings() {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") else { return }
        NSWorkspace.shared.open(url)
    }

    func start(sink: any DictationSink) {
        lock.lock()
        run += 1
        let mine = run
        lock.unlock()

        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            Self.audio.async { self.begin(sink, mine) }
        case .denied, .restricted:
            fail(sink, .denied, mine)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                guard let self else { return }
                guard granted else {
                    self.fail(sink, .denied, mine)
                    return
                }
                Self.audio.async { self.begin(sink, mine) }
            }
        @unknown default:
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                guard let self else { return }
                guard granted else {
                    self.fail(sink, .denied, mine)
                    return
                }
                Self.audio.async { self.begin(sink, mine) }
            }
        }
    }

    func stop() {
        lock.lock()
        run += 1
        let running = engine
        engine = nil
        let defObservers = defaultObservers
        defaultObservers = []
        let wsObservers = workspaceObservers
        workspaceObservers = []
        lock.unlock()

        defObservers.forEach { NotificationCenter.default.removeObserver($0) }
        wsObservers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }

        guard let running else { return }
        Self.audio.async {
            running.inputNode.removeTap(onBus: 0)
            running.stop()
            running.reset()
        }
    }

    private func current(_ mine: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return run == mine
    }

    private func fail(_ sink: any DictationSink, _ problem: MicrophoneProblem, _ mine: Int) {
        guard current(mine) else { return }
        sink.failed(problem: problem)
    }

    private func begin(_ sink: any DictationSink, _ mine: Int) {
        guard current(mine) else { return }
        guard AVCaptureDevice.default(for: .audio) != nil else {
            return fail(sink, .noMicrophone, mine)
        }

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            return fail(sink, .noMicrophone, mine)
        }
        guard let target = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Self.sampleRate,
            channels: 1,
            interleaved: true
        ), let converter = AVAudioConverter(from: format, to: target) else {
            return fail(sink, .failed, mine)
        }

        let pending = Pending()
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
            guard let self, self.current(mine) else { return }
            let ratio = Self.sampleRate / format.sampleRate
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
            guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
            var supplied = false
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { _, inputStatus in
                if supplied {
                    inputStatus.pointee = .noDataNow
                    return nil
                }
                supplied = true
                inputStatus.pointee = .haveData
                return buffer
            }
            guard status != .error, error == nil, let samples = out.int16ChannelData, out.frameLength > 0 else { return }
            let chunk = UnsafeBufferPointer(start: samples[0], count: Int(out.frameLength))
                .withMemoryRebound(to: UInt8.self) { Data($0) }
            pending.bytes.append(chunk)
            while pending.bytes.count >= Self.frameBytes {
                let frame = Data(pending.bytes.prefix(Self.frameBytes))
                pending.bytes.removeFirst(Self.frameBytes)
                sink.frame(pcm: byteArrayFromData(data: frame), level: Self.level(frame))
            }
        }

        do {
            engine.prepare()
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            engine.stop()
            engine.reset()
            return fail(sink, .failed, mine)
        }

        let interrupt: @Sendable (Notification) -> Void = { [weak self] _ in
            guard let self, self.current(mine) else { return }
            self.stop()
            sink.interrupted()
        }

        let center = NotificationCenter.default
        let defObservers: [NSObjectProtocol] = [
            center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main, using: interrupt),
            center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main, using: interrupt),
            center.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
                self?.stop()
            },
        ]
        let wsObservers: [NSObjectProtocol] = [
            NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.willSleepNotification,
                object: nil,
                queue: .main,
                using: interrupt
            ),
        ]

        lock.lock()
        if run == mine {
            self.engine = engine
            self.defaultObservers = defObservers
            self.workspaceObservers = wsObservers
            lock.unlock()
        } else {
            lock.unlock()
            defObservers.forEach { center.removeObserver($0) }
            wsObservers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
            input.removeTap(onBus: 0)
            engine.stop()
            engine.reset()
        }
    }

    /// Root-mean-square of the frame, normalized to `0...1` on the same scale as Web and iOS.
    private static func level(_ frame: Data) -> Float {
        let count = frame.count / 2
        guard count > 0 else { return 0 }
        let sum = frame.withUnsafeBytes { raw -> Float in
            var total: Float = 0
            for index in 0..<count {
                let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))
                let normalized = Float(sample) / 32768
                total += normalized * normalized
            }
            return total
        }
        return min(1, (sum / Float(count)).squareRoot())
    }

    private final class Pending {
        var bytes = Data()
    }
}
