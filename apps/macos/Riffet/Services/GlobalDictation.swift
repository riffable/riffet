import AppKit
import Foundation
import KeyboardShortcuts
import RiffetKit

extension KeyboardShortcuts.Name {
    /// Global voice input hotkey: unbound by default so it never collides with system shortcuts.
    /// Configured in 设置 → 快捷键.
    static let dictation = Self("dictation")
}

extension Notification.Name {
    /// Posted to the target `Workbench` when the global dictation shortcut asks the active composer
    /// to focus and start voice input.
    static let riffetStartDictation = Notification.Name("riffet.start-dictation")
}

/// Coordinates the system-wide dictation hotkey (docs/guide/mac-scope.md §5.4).
///
/// Pressing the hotkey activates the main window, ensures a composer is visible, focuses it and
/// starts dictation:
/// - Holding past `DictationGesture.TAP_MS` (300 ms) and releasing finishes dictation (hold-to-talk).
/// - A quick tap leaves dictation running hands-free; pressing the hotkey again finishes it.
/// - Esc cancels at any time (handled by `MacDictationSession`).
@MainActor
final class GlobalDictation {
    static let shared = GlobalDictation()

    private weak var activeSession: MacDictationSession?
    private let microphones = NSHashTable<MacDictationSession>.weakObjects()
    private var pendingTarget: (workbench: Workbench, expiresAt: Date)?
    private var pressedAt: Date?
    private var startedOnPress = false

    private init() {}

    static func install() {
        KeyboardShortcuts.onKeyDown(for: .dictation) {
            GlobalDictation.shared.handleKeyDown()
        }
        KeyboardShortcuts.onKeyUp(for: .dictation) {
            GlobalDictation.shared.handleKeyUp()
        }
    }

    func register(_ session: MacDictationSession) {
        activeSession = session
        microphones.add(session)
        AppleReplySpeech.setListening(true)
    }

    func unregister(_ session: MacDictationSession) {
        if activeSession === session { activeSession = nil }
        releaseMicrophone(session)
    }

    func releaseMicrophone(_ session: MacDictationSession) {
        guard microphones.contains(session) else { return }
        microphones.remove(session)
        if microphones.allObjects.isEmpty { AppleReplySpeech.setListening(false) }
    }

    /// Claims a queued global dictation start for [workbench] once its composer is mounted and uncovered.
    func consumePendingStart(for workbench: Workbench?) -> Bool {
        guard let workbench, let pending = pendingTarget else { return false }
        if Date.now > pending.expiresAt {
            pendingTarget = nil
            return false
        }
        guard pending.workbench === workbench else { return false }
        pendingTarget = nil
        return true
    }

    private func handleKeyDown() {
        // Already recording: a second press finishes dictation cleanly.
        if let active = activeSession, active.isRecording {
            startedOnPress = false
            pressedAt = nil
            active.finish()
            return
        }
        if let active = activeSession, active.isFailed {
            active.cancel()
        }

        pressedAt = Date.now
        startedOnPress = true
        WindowRouter.shared.showMain()

        AppModel.shared.whenReady { [weak self] workbench in
            guard let self else { return }
            guard MacDictationSession.isAvailable(in: workbench) else {
                self.startedOnPress = false
                self.pressedAt = nil
                return
            }
            // Pages without a composer (stats, tasks, plugins, marks, extensions, activity, attempts)
            // switch back to the home composer so voice input has a draft to land in.
            if (workbench.page != nil && workbench.page != .assistant) || workbench.attemptGroupSelection != nil {
                workbench.showHome()
            }
            self.pendingTarget = (workbench, Date.now.addingTimeInterval(2))
            NotificationCenter.default.post(name: .riffetStartDictation, object: workbench)
            // When `showHome()` just un-covered a composer, give SwiftUI one pass to mount it.
            DispatchQueue.main.async { [weak self, weak workbench] in
                guard let self, let workbench, self.pendingTarget?.workbench === workbench else { return }
                NotificationCenter.default.post(name: .riffetStartDictation, object: workbench)
            }
        }
    }

    private func handleKeyUp() {
        guard startedOnPress, let began = pressedAt else { return }
        startedOnPress = false
        pressedAt = nil

        let heldMs = Date.now.timeIntervalSince(began) * 1000
        guard heldMs >= Double(DictationGesture.shared.TAP_MS) else {
            // Quick tap: stay in hands-free dictation mode until the next press, Return, or Esc.
            return
        }

        if let active = activeSession, active.isRecording {
            active.finish()
        } else if pendingTarget != nil {
            pendingTarget = nil
        }
    }
}
