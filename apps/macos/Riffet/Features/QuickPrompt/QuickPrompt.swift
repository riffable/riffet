import Foundation
import AppKit
import CoreGraphics
import KeyboardShortcuts

extension KeyboardShortcuts.Name {
    // Keep the stored name so existing custom shortcuts survive the move into the app.
    // ⌥Space as the shared table says (`quickPrompt`): ⌃Space and ⌃⌥Space are the system's input-source keys.
    static let quickPrompt: Self = {
        QuickPromptShortcutMigration.run()
        return Self("quickPrompt", initial: .init(.space, modifiers: [.option]))
    }()
}

/// The package writes a name's initial shortcut into UserDefaults the first time it is created, so a Mac
/// that never recorded its own key still holds the old initial ⌃⌥Space, and it looks the same as one
/// recorded on purpose. Once, that value becomes ⌥Space; any other key stays. Must run before the name exists.
enum QuickPromptShortcutMigration {
    private static let done = "riffet.quickPromptShortcut.v2"

    static func run() {
        let defaults = UserDefaults.standard
        guard !defaults.bool(forKey: done) else { return }
        defaults.set(true, forKey: done)
        let key = "KeyboardShortcuts_quickPrompt"
        guard let text = defaults.string(forKey: key),
              let stored = try? JSONDecoder().decode(KeyboardShortcuts.Shortcut.self, from: Data(text.utf8)),
              stored == KeyboardShortcuts.Shortcut(.space, modifiers: [.control, .option]) else { return }
        defaults.removeObject(forKey: key)
    }
}

/// The frontmost app and window when the global shortcut fired, shown as a removable chip and attached to
/// the submission as a context prefix. Captured before the app activates, so it never steals focus.
struct QuickPromptDesktopContext: Equatable {
    let appName: String
    let windowTitle: String?

    /// The chip's one-line label; the window title is omitted when it repeats the app name.
    var chipText: String {
        if let windowTitle, !windowTitle.isEmpty, windowTitle != appName {
            return "\(appName) · \(windowTitle)"
        }
        return appName
    }

    /// The clear prefix attached to the message. The delimiters mark it as context, not an instruction.
    var promptPrefix: String {
        var lines = [String(localized: "【桌面上下文】")]
        lines.append(String(localized: "前台应用：\(appName)"))
        if let windowTitle, !windowTitle.isEmpty, windowTitle != appName {
            lines.append(String(localized: "窗口标题：\(windowTitle)"))
        }
        return lines.joined(separator: "\n") + "\n\n"
    }
}

enum QuickPromptDesktopCapture {
    /// Reads the frontmost app and its main window title with passive system APIs. No permission prompt is
    /// needed for the app name; a window title the system withholds is simply omitted.
    static func current() -> QuickPromptDesktopContext? {
        guard let app = NSWorkspace.shared.frontmostApplication,
              let appName = app.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !appName.isEmpty else { return nil }
        // The shortcut fired while Riffet itself was frontmost: the context would be our own window.
        if app.bundleIdentifier == Bundle.main.bundleIdentifier { return nil }
        return QuickPromptDesktopContext(appName: appName, windowTitle: windowTitle(for: app.processIdentifier))
    }

    private static func windowTitle(for pid: pid_t) -> String? {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { return nil }
        for window in windows {
            guard (window[kCGWindowOwnerPID as String] as? pid_t) == pid,
                  (window[kCGWindowLayer as String] as? Int) == 0,
                  let title = window[kCGWindowName as String] as? String,
                  !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            return title
        }
        return nil
    }
}

/// System entries open the app's composer, sharing its drafts and conversation lifecycle.
@MainActor
enum QuickPrompt {
    static func install() {
        KeyboardShortcuts.onKeyUp(for: .quickPrompt) {
            // Capture before showMain activates Riffet and changes frontmostApplication.
            let context = QuickPromptDesktopCapture.current()
            show(context: context)
        }
    }

    static func show(prefill: String = "", skipped: Int = 0, context: QuickPromptDesktopContext? = nil) {
        WindowRouter.shared.showMain()
        AppModel.shared.whenReady { $0.openQuickChat(prefill: prefill, skipped: skipped, desktopContext: context) }
    }
}
