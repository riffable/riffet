import AVFoundation
import RiffetKit
import Observation

/// A conversation owns the listener. Only the active window can submit a sentence to the
/// system, and only the exact utterance still in flight can acknowledge it to RiffetKit.
@MainActor
@Observable
final class AppleReplySpeech: NSObject, @preconcurrency ReplySpeechListener, AVSpeechSynthesizerDelegate {
    private static weak var active: AppleReplySpeech?
    private(set) static var listening = false
    private weak var workbench: Workbench?
    private var controller: ReplySpeech?
    private var synthesizer: AVSpeechSynthesizer?
    private var playing: (id: Int64, utterance: AVSpeechUtterance)?
    private var preferredVoice: String?
    private var audio: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private(set) var readingKey: String?

    var displayedSession: String? {
        didSet { if oldValue != displayedSession { close() } }
    }

    /// The answer menu is built on demand. Checking its target never replaces a running reader.
    func canRead(_ workbench: Workbench, session: String, key: String, turn: String, text: String) -> Bool {
        guard displayedSession == session, !Self.listening else { return false }
        if let controller { return controller.canRead(key: key, turn: turn, text: text) }
        let reader = ReplySpeech(store: workbench.store, sessionId: session, listener: self)
        defer { reader.close() }
        return reader.canRead(key: key, turn: turn, text: text)
    }

    func toggle(_ workbench: Workbench, session: String, key: String, turn: String, text: String, output: SpeechOutputDeclaration) {
        guard displayedSession == session else { return }
        if key == readingKey { return close() }
        guard !Self.listening, workbench.store.openSession.value.sessionId == session else { return }
        Self.active?.close()
        Self.active = self
        self.workbench = workbench
        preferredVoice = output.voice
        readingKey = key
        let reader = ReplySpeech(store: workbench.store, sessionId: session, listener: self)
        controller = reader
        reader.read(key: key, turn: turn, text: text, adaptive: output.engine == "adaptive")
    }

    static func setListening(_ listening: Bool) {
        Self.listening = listening
        if listening { active?.stop() }
    }

    func stop() { controller?.stop() }

    func close() {
        guard let reader = controller else { return }
        controller = nil
        if Self.active === self { Self.active = nil }
        readingKey = nil
        preferredVoice = nil
        stopSpeaking()
        synthesizer = nil
        reader.close()
        workbench = nil
    }

    func changed(reading: Bool) {
        if !reading { close() }
    }

    func failed() {
        if let workbench, displayedSession == workbench.store.openSession.value.sessionId {
            workbench.speechFailed(String(localized: "朗读已中断", bundle: .riffet))
        }
        close()
    }

    func speak(id: Int64, text: String) {
        guard Self.active === self, let workbench, displayedSession == workbench.store.openSession.value.sessionId,
              !Self.listening else { return close() }
        let chinese = text.range(of: #"\p{Han}"#, options: .regularExpression) != nil
        let language = chinese ? "zh-CN" : "en-US"
        let preferred = preferredVoice.flatMap { AVSpeechSynthesisVoice(identifier: $0) }
        let matches = preferred?.language.prefix(2) == language.prefix(2) && preferred?.identifier.hasPrefix("com.apple.") == true
        guard let voice = matches ? preferred : AVSpeechSynthesisVoice(language: language),
              voice.identifier.hasPrefix("com.apple.") else {
            close()
            workbench.speechFailed(String(localized: "没有匹配的本机语音", bundle: .riffet))
            return
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        playing = (id, utterance)
        let speaker = synthesizer ?? AVSpeechSynthesizer()
        speaker.delegate = self
        synthesizer = speaker
        speaker.speak(utterance)
    }

    /// One player per read. A completion from an old engine must not acknowledge a newer controller.
    func playPcm(id: Int64, bytes: KotlinByteArray, sampleRate: Int32) {
        guard let controller, Self.active === self, !Self.listening else { return close() }
        let samples = dataFromByteArray(bytes: bytes) as Data
        let frames = AVAudioFrameCount(samples.count / MemoryLayout<Int16>.size)
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(sampleRate), channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames),
              let channel = buffer.floatChannelData?[0] else { return controller.finished(id: id, success: false) }
        buffer.frameLength = frames
        samples.withUnsafeBytes { source in
            for i in 0..<Int(frames) {
                let sample = source.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                channel[i] = Float(Int16(littleEndian: sample)) / 32768
            }
        }
        let node: AVAudioPlayerNode
        if let player {
            node = player
        } else {
            let engine = AVAudioEngine()
            node = AVAudioPlayerNode()
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: format)
            do { try engine.start() }
            catch { return controller.finished(id: id, success: false) }
            audio = engine
            player = node
        }
        guard audio?.isRunning == true else { return controller.finished(id: id, success: false) }
        let played: @MainActor @Sendable () -> Void = { [weak self, weak controller] in
            guard let self, let controller, self.controller === controller else { return }
            controller.finished(id: id, success: true)
        }
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in
            Task { @MainActor in played() }
        }
        if !node.isPlaying { node.play() }
    }

    func stopSpeaking() {
        player?.stop()
        audio?.stop()
        player = nil
        audio = nil
        playing = nil
        synthesizer?.stopSpeaking(at: .immediate)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in self?.finished(utterance, success: true) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in self?.finished(utterance, success: false) }
    }

    private func finished(_ utterance: AVSpeechUtterance, success: Bool) {
        guard let playing, playing.utterance === utterance else { return }
        self.playing = nil
        controller?.finished(id: playing.id, success: success)
    }
}

#if os(macOS)
private extension Bundle {
    static var riffet: Bundle { .main }
}

private extension Workbench {
    func speechFailed(_ message: String) { actionToast = .error(message) }
}

#endif
