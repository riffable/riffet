import AppKit
import AVFoundation
import Observation
import SwiftUI
import RiffetKit

/// Bridges one macOS composer to the shared `:client` `DictationController` (`/api/dictation/ws`),
/// tracking microphone permission status and keyboard shortcuts (Esc to cancel, Return to finish).
@MainActor
@Observable
final class MacDictationSession {
    private(set) var state: DictationState?
    private(set) var permissionDenied = false

    @ObservationIgnored private var controller: DictationController?
    @ObservationIgnored private weak var controllerAPI: RiffetApi?
    @ObservationIgnored private let flows = FlowSubscriptions()
    @ObservationIgnored private let microphone = MacDictationMicrophone()
    @ObservationIgnored private var permissionGeneration = 0
    @ObservationIgnored private var keyMonitor: Any?

    deinit {
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
    }

    var active: Bool { state?.active == true }
    var isRecording: Bool { state?.phase == .recording }
    var isFinishing: Bool { state?.phase == .finishing }
    var isFailed: Bool { state?.phase == .failed }

    var barModel: MacDictationBarModel? {
        guard let state else { return nil }
        return MacDictationBarModel(state: state, permissionDenied: permissionDenied)
    }

    /// Mirrors the web composer's availability rule: connected server, voice input enabled in
    /// settings, composerVoice not hidden, and recognizer is either remote or an enabled plugin.
    static func isAvailable(in workbench: Workbench?) -> Bool {
        guard let workbench, workbench.connected, workbench.host.api != nil else { return false }
        guard workbench.settings?.sessionViewShows("composerVoice") != false else { return false }
        guard let recognizer = workbench.settings?.voiceInput?.recognizer, !recognizer.isEmpty else { return false }
        if recognizer == "remote" { return true }
        let plugins = PluginsStore.shared.items
        return plugins.isEmpty || plugins.contains { $0.id == recognizer && $0.enabled }
    }

    func start(workbench: Workbench, model: ComposerModel, focused: Bool) {
        guard !isRecording, !isFinishing else { return }
        if isFailed { cancel() }
        guard Self.isAvailable(in: workbench) else { return }

        // Ask for microphone access before opening `/api/dictation/ws` so the server's idle timeout
        // does not run while the reader reads the system permission sheet.
        if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
            permissionGeneration += 1
            let generation = permissionGeneration
            AVCaptureDevice.requestAccess(for: .audio) { [weak self, weak workbench, weak model] _ in
                Task { @MainActor [weak self, weak workbench, weak model] in
                    guard let self, self.permissionGeneration == generation,
                          let workbench, let model else { return }
                    self.begin(workbench: workbench, model: model, focused: focused)
                }
            }
            return
        }

        begin(workbench: workbench, model: model, focused: focused)
    }

    func finish() {
        controller?.finish()
        sync()
    }

    func cancel() {
        permissionGeneration += 1
        permissionDenied = false
        controller?.cancel()
        sync()
    }

    func retry() {
        permissionDenied = false
        controller?.retry()
        sync()
    }

    func close() {
        permissionGeneration += 1
        permissionDenied = false
        stopKeyMonitor()
        GlobalDictation.shared.unregister(self)
        flows.cancelAll()
        controller?.close()
        controller = nil
        controllerAPI = nil
        state = nil
    }

    private func begin(workbench: Workbench, model: ComposerModel, focused: Bool) {
        guard let dictator = ensureController(for: workbench) else { return }
        permissionDenied = MacDictationMicrophone.permissionDenied

        let draft = model.text
        let length = (draft as NSString).length
        // Insert at the caret when editing; append to the end when triggered from an unfocused draft.
        let caret = (focused || model.caret > 0) ? min(max(model.caret, 0), length) : length

        GlobalDictation.shared.register(self)
        installKeyMonitor()

        dictator.start(
            draft: draft,
            selectionStart: Int32(caret),
            selectionEnd: Int32(caret),
            target: MacDictationWriter { [weak model] text, nextCaret in
                model?.replace(text: text, caret: Int(nextCaret))
            }
        )
        sync()
    }

    private func ensureController(for workbench: Workbench) -> DictationController? {
        guard let api = workbench.host.api else { return nil }
        if controller != nil, controllerAPI !== api {
            flows.cancelAll()
            controller?.close()
            controller = nil
            controllerAPI = nil
        }
        if controller == nil, let created = workbench.host.dictation(microphone: microphone) {
            controller = created
            controllerAPI = api
            flows.observe(created.state) { [weak self] next in
                self?.apply(next)
            }
        }
        return controller
    }

    private func sync() {
        guard let current = controller?.state.value else { return }
        apply(current)
    }

    private func apply(_ next: DictationState) {
        state = next
        if next.phase == .failed {
            GlobalDictation.shared.releaseMicrophone(self)
            if MacDictationMicrophone.permissionDenied { permissionDenied = true }
        } else if next.phase == .idle {
            permissionDenied = false
            stopKeyMonitor()
            GlobalDictation.shared.unregister(self)
        }
    }

    /// Captures Esc (cancel) and bare Return (finish) while dictation is active, even if the text
    /// field has not yet settled first responder after a global hotkey activation.
    private func installKeyMonitor() {
        guard keyMonitor == nil else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            return MainActor.assumeIsolated {
                guard self.active else { return event }
                let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
                guard modifiers.isEmpty else { return event }
                switch event.keyCode {
                case 53: // Escape
                    self.cancel()
                    return nil
                case 36, 76: // Return / Keypad Enter
                    if self.isRecording {
                        self.finish()
                        return nil
                    }
                    return event
                default:
                    return event
                }
            }
        }
    }

    private func stopKeyMonitor() {
        if let keyMonitor {
            NSEvent.removeMonitor(keyMonitor)
            self.keyMonitor = nil
        }
    }
}

private final class MacDictationWriter: NSObject, DictationTarget {
    private let apply: (String, Int32) -> Void

    init(_ apply: @escaping (String, Int32) -> Void) {
        self.apply = apply
    }

    func replaceDraft(text: String, caret: Int32) {
        apply(text, caret)
    }
}

/// Restrained microphone icon button sitting beside the composer's attach control.
struct MacDictationButton: View {
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(icon: "mic")
        }
        .buttonStyle(IconButtonStyle(size: 28))
        .disabled(disabled)
        .tip("语音输入")
        .accessibilityLabel("语音输入")
    }
}

/// Pure Swift presentation snapshot for `MacDictationBar`, shared by live dictation and previews.
struct MacDictationBarModel: Equatable {
    enum Phase: Equatable {
        case recording
        case finishing
        case failed
    }

    let phase: Phase
    let elapsedMs: Int64
    let levels: [Float]
    let live: String
    let failure: String?
    let canRetry: Bool
    let permissionDenied: Bool

    init(
        phase: Phase,
        elapsedMs: Int64 = 0,
        levels: [Float] = [],
        live: String = "",
        failure: String? = nil,
        canRetry: Bool = false,
        permissionDenied: Bool = false
    ) {
        self.phase = phase
        self.elapsedMs = elapsedMs
        self.levels = levels
        self.live = live
        self.failure = failure
        self.canRetry = canRetry
        self.permissionDenied = permissionDenied
    }

    init?(state: DictationState, permissionDenied: Bool) {
        let phase: Phase
        switch state.phase {
        case .idle: return nil
        case .recording: phase = .recording
        case .finishing: phase = .finishing
        case .failed: phase = .failed
        }
        self.init(
            phase: phase,
            elapsedMs: state.elapsedMs,
            levels: state.levels.map { $0.floatValue },
            live: state.live,
            failure: state.failure,
            canRetry: state.canRetry,
            permissionDenied: permissionDenied
        )
    }

    static let previewRecording = MacDictationBarModel(
        phase: .recording,
        elapsedMs: 12_400,
        levels: [0.04, 0.08, 0.14, 0.22, 0.18, 0.09, 0.05, 0.12, 0.26, 0.31, 0.21, 0.15, 0.07, 0.19, 0.28, 0.24, 0.11, 0.06, 0.16, 0.25, 0.29, 0.18, 0.10, 0.20, 0.14, 0.08, 0.12, 0.17],
        live: "把这段接口改动补上单测" // i18n-ignore 预览样本数据
    )

    static let previewFinishing = MacDictationBarModel(
        phase: .finishing,
        elapsedMs: 18_200,
        levels: Array(repeating: 0.05, count: 28),
        live: ""
    )

    static let previewPermissionDenied = MacDictationBarModel(
        phase: .failed,
        failure: String(localized: "麦克风权限被拒绝，需要在系统设置里允许"),
        canRetry: false,
        permissionDenied: true
    )

    static let previewError = MacDictationBarModel(
        phase: .failed,
        failure: String(localized: "与服务器的连接中断"),
        canRetry: true,
        permissionDenied: false
    )
}

/// The composer's native dictation footer: cancel on the left, low-saturation level bars with
/// head-truncated live speech and monospaced timer in the middle, and finish on the right.
struct MacDictationBar: View {
    let model: MacDictationBarModel
    let onCancel: () -> Void
    let onFinish: () -> Void
    let onRetry: () -> Void
    var onOpenSettings: () -> Void = MacDictationMicrophone.openSystemSettings

    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var failed: Bool { model.phase == .failed }
    private var finishing: Bool { model.phase == .finishing }
    private var nearLimit: Bool { model.elapsedMs >= DictationGesture.shared.WARN_AT_MS }

    var body: some View {
        HStack(spacing: Space.sm) {
            Button(action: onCancel) {
                Image(icon: "xmark")
            }
            .buttonStyle(IconButtonStyle(size: 28))
            .tip(failed ? "放弃 (esc)" : "取消 (esc)")
            .accessibilityLabel(failed ? "放弃" : "取消")

            if failed {
                failedContent
            } else {
                activeContent
            }
        }
        .padding(.horizontal, Space.xs)
        .padding(.vertical, Space.xxs)
        .background(
            RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                .fill(palette.bgSubtle)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                .strokeBorder(failed ? palette.danger.opacity(0.3) : palette.line, lineWidth: 0.5)
                .allowsHitTesting(false)
        )
        .accessibilityElement(children: .contain)
        .accessibilityLabel("语音输入")
    }

    @ViewBuilder
    private var failedContent: some View {
        HStack(spacing: Space.xs) {
            Image(icon: "exclamationmark.circle")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.danger)
                .accessibilityHidden(true)
            Text(model.failure ?? "")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.danger)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        if model.permissionDenied {
            Button("打开系统设置", action: onOpenSettings)
                .buttonStyle(SolidButtonStyle(kind: .secondary))
                .controlSize(.small)
        } else if model.canRetry {
            Button("重试", action: onRetry)
                .buttonStyle(SolidButtonStyle(kind: .secondary))
                .controlSize(.small)
        }
    }

    @ViewBuilder
    private var activeContent: some View {
        MacDictationWaveform(
            levels: model.levels,
            active: !finishing && appearsActive,
            reduceMotion: reduceMotion
        )

        Group {
            if finishing && model.live.isEmpty {
                Text("正在转写…")
            } else {
                Text(model.live)
            }
        }
        .font(RiffetFont.label)
        .foregroundStyle(palette.fg3)
        .lineLimit(1)
        .truncationMode(.head)
        .frame(maxWidth: .infinity, alignment: .trailing)

        Text(dictationClock(elapsedMs: model.elapsedMs))
            .font(RiffetFont.caption)
            .monospacedDigit()
            .foregroundStyle(nearLimit ? palette.warning : palette.fg3)

        Button(action: onFinish) {
            ZStack {
                if finishing {
                    Spinner(size: .mini)
                } else {
                    Image(icon: "checkmark")
                }
            }
        }
        .buttonStyle(DictationFinishButtonStyle())
        .disabled(finishing)
        .tip("完成 (↩)")
        .accessibilityLabel(finishing ? "正在转写…" : "完成")
    }
}

/// 28 slim low-saturation waveform bars driven by 100 ms microphone RMS frames.
/// Under Reduce Motion the waveform settles into a calm static baseline with zero animation.
private struct MacDictationWaveform: View {
    private static let barCount = 28
    private static let minBarHeight: CGFloat = 2
    private static let maxBarHeight: CGFloat = 18

    let levels: [Float]
    let active: Bool
    let reduceMotion: Bool
    @Environment(\.palette) private var palette

    private var paddedLevels: [Float] {
        let missing = max(0, Self.barCount - levels.count)
        let tail = levels.suffix(Self.barCount)
        return Array(repeating: Float(0), count: missing) + tail
    }

    private func barHeight(for level: Float) -> CGFloat {
        if reduceMotion { return Self.minBarHeight }
        let scaled = Self.minBarHeight + CGFloat(level) * 72
        return max(Self.minBarHeight, min(Self.maxBarHeight, scaled))
    }

    var body: some View {
        HStack(spacing: Space.xxs) {
            ForEach(Array(paddedLevels.enumerated()), id: \.offset) { _, level in
                Capsule()
                    .fill(active ? palette.fg3 : palette.fg4)
                    .frame(width: Space.xxs, height: barHeight(for: level))
            }
        }
        .frame(height: Self.maxBarHeight)
        .animation(reduceMotion ? nil : Motion.fast, value: levels)
        .accessibilityHidden(true)
    }
}

/// Matches the composer's circular primary send button so finish sits naturally in the same slot.
private struct DictationFinishButtonStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(RiffetFont.barTitle)
            .foregroundStyle(enabled ? (appearsActive ? palette.primaryFg : palette.fg3) : palette.fg4)
            .frame(width: 30, height: 30)
            .background(Circle().fill(enabled && appearsActive ? palette.primary : palette.bgMuted))
            .opacity(configuration.isPressed ? 0.8 : 1)
            .scaleEffect(reduceMotion ? 1 : (configuration.isPressed ? 0.965 : 1))
            .animation(reduceMotion ? nil : Motion.fast, value: configuration.isPressed)
            .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
            .contentShape(Circle())
    }
}
