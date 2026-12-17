import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import LocalAuthentication
import RiffetKit

/// Executes validated T1 input actions (`screen.act`) and safe GUI app launches (`app.launch`) on macOS
/// (docs/guide/mac-scope.md §3.1, §5 #2; docs/DEVICES.md §3「协议（R3，T1）」).
///
/// Security boundaries:
/// - Never executes shell commands, scripts, or arbitrary filesystem paths.
/// - Every event injection requires `AXIsProcessTrusted()` (`MacAccessibility.hasAccess`).
/// - Sensitive operations gate on owner Touch ID / login password (`TouchID.confirm`).
enum MacInputActuator {
    struct Failure: Error {
        let code: String
        let message: String
    }

    private static let maxTextLength = 5000
    private static let unicodeChunkSize = 16
    private static let clickHoldNanos: UInt64 = 35_000_000
    private static let keyHoldNanos: UInt64 = 25_000_000
    private static let chunkDelayNanos: UInt64 = 5_000_000
    private static let readbackDelayNanos: UInt64 = 80_000_000
    private static let scrollStepDelayNanos: UInt64 = 25_000_000
    private static let scrollSteps = 4
    private static let scrollPixelsPerStep: Int32 = 120
    private static let launchPollDelayNanos: UInt64 = 150_000_000
    private static let launchTimeoutSeconds: CFAbsoluteTime = 5.0
    private static let maxAppsListed = 300

    private static let bundleIdRegex = try! NSRegularExpression(pattern: "^[A-Za-z][A-Za-z0-9_-]*(\\.[A-Za-z0-9_-]+)+$")

    private static let blockedShortcuts: Set<String> = [
        "command+option+escape", // Force Quit
        "command+control+q", // Lock Screen
        "command+shift+q", // Log Out
        "command+option+shift+q", // Immediate Log Out
        "command+space", // Spotlight
    ]

    // MARK: Click

    /// Clicks an AX element (preferring non-activating AX actions) or dispatches a CGEvent click at display point (x, y).
    static func click(elementId: String?, x: Int, y: Int, longPress: Bool) async throws {
        try requireAccessibility()
        try Task.checkCancellation()

        if let elementId, let element = MacAccessibility.element(for: elementId) {
            if performAXClick(element, longPress: longPress) { return }
        }

        try Task.checkCancellation()
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Could not create CoreGraphics event source")
        }
        let point = CGPoint(x: x, y: y)
        let downType: CGEventType = longPress ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = longPress ? .rightMouseUp : .leftMouseUp
        let button: CGMouseButton = longPress ? .right : .left

        if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: button) {
            move.post(tap: .cghidEventTap)
        }
        guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: point, mouseButton: button),
              let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: point, mouseButton: button) else {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Could not create mouse click event")
        }
        down.post(tap: .cghidEventTap)
        try await Task.sleep(nanoseconds: clickHoldNanos)
        try Task.checkCancellation()
        up.post(tap: .cghidEventTap)
    }

    private static func performAXClick(_ element: AXUIElement, longPress: Bool) -> Bool {
        let actions: [String] = longPress
            ? [kAXShowMenuAction as String]
            : [kAXPressAction as String, kAXConfirmAction as String, kAXPickAction as String]
        var namesRef: CFArray?
        let available = (AXUIElementCopyActionNames(element, &namesRef) == .success ? (namesRef as? [String]) : nil) ?? []
        for action in actions {
            if available.isEmpty || available.contains(action) {
                if AXUIElementPerformAction(element, action as CFString) == .success { return true }
            }
        }
        return false
    }

    // MARK: Type Text

    /// Types [text] into [elementId] (or the currently focused element) and optionally presses Return.
    /// Returns `"match"`, `"mismatch"`, or `"unknown"` for readback verification.
    static func typeText(elementId: String?, text: String, submit: Bool) async throws -> String {
        try requireAccessibility()
        guard text.count <= maxTextLength else {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "text must be at most \(maxTextLength) characters")
        }
        try Task.checkCancellation()

        var verified = "unknown"
        var axApplied = false
        var targetElement: AXUIElement? = nil
        var isSecure = false

        if let elementId, let element = MacAccessibility.element(for: elementId) {
            targetElement = element
            isSecure = isSecureField(element)
            _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFTypeRef) == .success {
                axApplied = true
            }
        }

        if !axApplied {
            try await postUnicodeText(text)
        }

        if let targetElement, !isSecure {
            try await Task.sleep(nanoseconds: readbackDelayNanos)
            try Task.checkCancellation()
            var valueRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(targetElement, kAXValueAttribute as CFString, &valueRef) == .success,
               let actual = valueRef as? String {
                let expectedTrimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                let actualTrimmed = actual.trimmingCharacters(in: .whitespacesAndNewlines)
                verified = (actualTrimmed == expectedTrimmed || actualTrimmed.hasSuffix(expectedTrimmed)) ? "match" : "mismatch"
            }
        }

        if submit {
            try Task.checkCancellation()
            try await postKey(code: CGKeyCode(kVK_Return), flags: [])
        }
        return verified
    }

    private static func isSecureField(_ element: AXUIElement) -> Bool {
        var ref: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &ref) == .success,
           let subrole = ref as? String, subrole == "AXSecureTextField" {
            return true
        }
        ref = nil
        if AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &ref) == .success,
           let role = ref as? String, role == "AXSecureTextField" {
            return true
        }
        return false
    }

    private static func postUnicodeText(_ text: String) async throws {
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Could not create CoreGraphics event source")
        }
        let segments = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").split(separator: "\n", omittingEmptySubsequences: false)
        for (segmentIndex, segment) in segments.enumerated() {
            if segmentIndex > 0 {
                try Task.checkCancellation()
                try await postKey(code: CGKeyCode(kVK_Return), flags: [])
            }
            let units = Array(segment.utf16)
            var offset = 0
            while offset < units.count {
                try Task.checkCancellation()
                let end = min(offset + unicodeChunkSize, units.count)
                var chunk = Array(units[offset..<end])
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
                    throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Could not create keyboard event")
                }
                down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                down.post(tap: .cghidEventTap)
                up.post(tap: .cghidEventTap)
                offset = end
                if offset < units.count {
                    try await Task.sleep(nanoseconds: chunkDelayNanos)
                }
            }
        }
    }

    // MARK: Keyboard Shortcut

    /// Dispatches a validated keyboard shortcut via `CGEvent`.
    static func shortcut(key: String, modifiers: [String]) async throws {
        try requireAccessibility()
        try Task.checkCancellation()

        let normalizedKey = canonicalKey(key)
        guard let keyCode = keyCodeMap[normalizedKey] else {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Unsupported key: \(key)")
        }

        var flags: CGEventFlags = []
        var canonicalMods: [String] = []
        for rawMod in modifiers {
            let lowered = rawMod.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch lowered {
            case "cmd", "command", "meta":
                flags.insert(.maskCommand)
                if !canonicalMods.contains("command") { canonicalMods.append("command") }
            case "shift":
                flags.insert(.maskShift)
                if !canonicalMods.contains("shift") { canonicalMods.append("shift") }
            case "opt", "option", "alt":
                flags.insert(.maskAlternate)
                if !canonicalMods.contains("option") { canonicalMods.append("option") }
            case "ctrl", "control":
                flags.insert(.maskControl)
                if !canonicalMods.contains("control") { canonicalMods.append("control") }
            default:
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Unsupported modifier: \(rawMod)")
            }
        }
        canonicalMods.sort()
        let comboSignature = (canonicalMods + [normalizedKey]).joined(separator: "+")
        if blockedShortcuts.contains(comboSignature) {
            throw Failure(code: DeviceErrorCode.shared.NOT_ALLOWED, message: "System shortcut \(comboSignature) is not allowed")
        }

        try await postKey(code: keyCode, flags: flags)
    }

    private static func postKey(code: CGKeyCode, flags: CGEventFlags) async throws {
        guard let source = CGEventSource(stateID: .hidSystemState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Could not create keyboard event")
        }
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        try await Task.sleep(nanoseconds: keyHoldNanos)
        try Task.checkCancellation()
        up.post(tap: .cghidEventTap)
    }

    // MARK: Scroll

    /// Scrolls at display point (x, y) toward the content in [direction] (`up`, `down`, `left`, `right`).
    static func scroll(x: Int, y: Int, direction: String) async throws {
        try requireAccessibility()
        try Task.checkCancellation()

        let dx: Int32
        let dy: Int32
        switch direction {
        case "down":
            dx = 0; dy = -scrollPixelsPerStep
        case "up":
            dx = 0; dy = scrollPixelsPerStep
        case "right":
            dx = -scrollPixelsPerStep; dy = 0
        case "left":
            dx = scrollPixelsPerStep; dy = 0
        default:
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "direction must be up, down, left or right")
        }

        let source = CGEventSource(stateID: .hidSystemState)
        let point = CGPoint(x: x, y: y)
        if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            move.post(tap: .cghidEventTap)
        }
        for step in 0..<scrollSteps {
            try Task.checkCancellation()
            guard let wheel = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Could not create scroll wheel event")
            }
            wheel.post(tap: .cghidEventTap)
            if step + 1 < scrollSteps {
                try await Task.sleep(nanoseconds: scrollStepDelayNanos)
            }
        }
    }

    // MARK: Owner Biometric Verification

    /// Reuses the app's Touch ID / login password gate (`LAContext`) for sensitive T1 actions.
    static func confirmSensitiveAction(reason: String) async -> Bool {
        await TouchID.confirm(reason)
    }

    // MARK: Safe GUI App Discovery & Launching (`app.launch`)

    /// Lists installed GUI `.app` bundles from standard macOS application directories.
    static func listInstalledApps(query: String?) async -> [MacInstalledApp] {
        await Task.detached(priority: .userInitiated) {
            let trimmedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines)
            let apps = discoverInstalledApps()
            let filtered: [(bundleId: String, name: String, url: URL)]
            if let q = trimmedQuery, !q.isEmpty {
                filtered = apps.filter {
                    $0.name.localizedCaseInsensitiveContains(q) || $0.bundleId.localizedCaseInsensitiveContains(q)
                }
            } else {
                filtered = apps
            }
            return filtered.prefix(maxAppsListed).map { MacInstalledApp(bundleId: $0.bundleId, name: $0.name) }
        }.value
    }

    /// Launches an installed GUI `.app` bundle via `NSWorkspace.shared.openApplication`.
    /// Never accepts arbitrary filesystem paths, shell scripts, or command-line arguments.
    static func launchApp(bundleId: String?, appName: String?) async throws -> MacAppLaunchResult {
        try requireAccessibility()
        try Task.checkCancellation()

        let resolved: (bundleId: String, name: String, url: URL)
        if let rawBundleId = bundleId {
            let clean = rawBundleId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard isValidBundleId(clean) else {
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Invalid bundle identifier")
            }
            guard let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: clean),
                  let validated = validateAppBundle(at: appURL, expectedBundleId: clean) else {
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "\(clean) is not installed on this Mac")
            }
            resolved = validated
        } else if let rawName = appName {
            let clean = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard isSafeAppName(clean) else {
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Invalid application name")
            }
            let installed = await Task.detached(priority: .userInitiated) { discoverInstalledApps() }.value
            guard let match = installed.first(where: { $0.name.caseInsensitiveCompare(clean) == .orderedSame })
                ?? installed.first(where: { $0.name.localizedCaseInsensitiveContains(clean) }) else {
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "No installed application named \(clean)")
            }
            resolved = match
        } else {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Give either package or name")
        }

        try Task.checkCancellation()
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        config.arguments = []
        do {
            _ = try await NSWorkspace.shared.openApplication(at: resolved.url, configuration: config)
        } catch {
            throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Could not open \(resolved.name)")
        }

        let deadline = CFAbsoluteTimeGetCurrent() + launchTimeoutSeconds
        var frontApp = NSWorkspace.shared.frontmostApplication
        while frontApp?.bundleIdentifier != resolved.bundleId && CFAbsoluteTimeGetCurrent() < deadline {
            try await Task.sleep(nanoseconds: launchPollDelayNanos)
            try Task.checkCancellation()
            frontApp = NSWorkspace.shared.frontmostApplication
        }

        let isFront = frontApp?.bundleIdentifier == resolved.bundleId
        return MacAppLaunchResult(
            bundleId: resolved.bundleId,
            name: resolved.name,
            foreground: isFront,
            frontBundleId: isFront ? nil : frontApp?.bundleIdentifier,
            frontAppName: isFront ? nil : frontApp?.localizedName
        )
    }

    // MARK: Private Helpers

    private static func requireAccessibility() throws {
        guard MacAccessibility.hasAccess else {
            throw Failure(code: DeviceErrorCode.shared.CAPABILITY_MISSING, message: MacAccessibility.permissionMissingMessage)
        }
    }

    private static func isValidBundleId(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 255 else { return false }
        let range = NSRange(location: 0, length: value.utf16.count)
        return bundleIdRegex.firstMatch(in: value, options: [], range: range) != nil
    }

    private static func isSafeAppName(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 200 else { return false }
        if value.hasPrefix(".") || value.hasPrefix("-") { return false }
        if value.contains("..") { return false }
        let forbidden: Set<Character> = ["/", "\\", ":", "\0", "\n", "\r"]
        return !value.contains(where: { forbidden.contains($0) })
    }

    private static func validateAppBundle(at url: URL, expectedBundleId: String? = nil) -> (bundleId: String, name: String, url: URL)? {
        let standardized = url.standardizedFileURL
        guard standardized.isFileURL, standardized.pathExtension.lowercased() == "app" else { return nil }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: standardized.path, isDirectory: &isDir), isDir.boolValue else { return nil }
        guard let bundle = Bundle(url: standardized), let id = bundle.bundleIdentifier, isValidBundleId(id) else { return nil }
        if let expectedBundleId, id != expectedBundleId { return nil }
        let displayName = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
            ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
            ?? standardized.deletingPathExtension().lastPathComponent
        return (id, displayName, standardized)
    }

    private static func discoverInstalledApps() -> [(bundleId: String, name: String, url: URL)] {
        let fm = FileManager.default
        let selfId = Bundle.main.bundleIdentifier
        let roots: [URL] = [
            URL(fileURLWithPath: "/Applications", isDirectory: true),
            URL(fileURLWithPath: "/System/Applications", isDirectory: true),
            URL(fileURLWithPath: "/System/Applications/Utilities", isDirectory: true),
            fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications", isDirectory: true),
        ]
        var seen = Set<String>()
        var results: [(bundleId: String, name: String, url: URL)] = []

        func scan(_ directory: URL, depth: Int) {
            guard let items = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) else {
                return
            }
            for item in items {
                if item.pathExtension.lowercased() == "app" {
                    if let app = validateAppBundle(at: item), app.bundleId != selfId, seen.insert(app.bundleId).inserted {
                        results.append(app)
                    }
                } else if depth == 0, (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
                    scan(item, depth: 1)
                }
            }
        }

        for root in roots { scan(root, depth: 0) }
        return results.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    private static func canonicalKey(_ key: String) -> String {
        let lowered = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lowered {
        case "enter": return "return"
        case "esc": return "escape"
        case "backspace": return "delete"
        default: return lowered
        }
    }

    private static let keyCodeMap: [String: CGKeyCode] = [
        "a": CGKeyCode(kVK_ANSI_A), "b": CGKeyCode(kVK_ANSI_B), "c": CGKeyCode(kVK_ANSI_C), "d": CGKeyCode(kVK_ANSI_D),
        "e": CGKeyCode(kVK_ANSI_E), "f": CGKeyCode(kVK_ANSI_F), "g": CGKeyCode(kVK_ANSI_G), "h": CGKeyCode(kVK_ANSI_H),
        "i": CGKeyCode(kVK_ANSI_I), "j": CGKeyCode(kVK_ANSI_J), "k": CGKeyCode(kVK_ANSI_K), "l": CGKeyCode(kVK_ANSI_L),
        "m": CGKeyCode(kVK_ANSI_M), "n": CGKeyCode(kVK_ANSI_N), "o": CGKeyCode(kVK_ANSI_O), "p": CGKeyCode(kVK_ANSI_P),
        "q": CGKeyCode(kVK_ANSI_Q), "r": CGKeyCode(kVK_ANSI_R), "s": CGKeyCode(kVK_ANSI_S), "t": CGKeyCode(kVK_ANSI_T),
        "u": CGKeyCode(kVK_ANSI_U), "v": CGKeyCode(kVK_ANSI_V), "w": CGKeyCode(kVK_ANSI_W), "x": CGKeyCode(kVK_ANSI_X),
        "y": CGKeyCode(kVK_ANSI_Y), "z": CGKeyCode(kVK_ANSI_Z),
        "0": CGKeyCode(kVK_ANSI_0), "1": CGKeyCode(kVK_ANSI_1), "2": CGKeyCode(kVK_ANSI_2), "3": CGKeyCode(kVK_ANSI_3),
        "4": CGKeyCode(kVK_ANSI_4), "5": CGKeyCode(kVK_ANSI_5), "6": CGKeyCode(kVK_ANSI_6), "7": CGKeyCode(kVK_ANSI_7),
        "8": CGKeyCode(kVK_ANSI_8), "9": CGKeyCode(kVK_ANSI_9),
        "return": CGKeyCode(kVK_Return), "tab": CGKeyCode(kVK_Tab), "space": CGKeyCode(kVK_Space),
        "escape": CGKeyCode(kVK_Escape), "delete": CGKeyCode(kVK_Delete), "forwarddelete": CGKeyCode(kVK_ForwardDelete),
        "left": CGKeyCode(kVK_LeftArrow), "right": CGKeyCode(kVK_RightArrow), "up": CGKeyCode(kVK_UpArrow), "down": CGKeyCode(kVK_DownArrow),
        "home": CGKeyCode(kVK_Home), "end": CGKeyCode(kVK_End), "pageup": CGKeyCode(kVK_PageUp), "pagedown": CGKeyCode(kVK_PageDown),
        "f1": CGKeyCode(kVK_F1), "f2": CGKeyCode(kVK_F2), "f3": CGKeyCode(kVK_F3), "f4": CGKeyCode(kVK_F4),
        "f5": CGKeyCode(kVK_F5), "f6": CGKeyCode(kVK_F6), "f7": CGKeyCode(kVK_F7), "f8": CGKeyCode(kVK_F8),
        "f9": CGKeyCode(kVK_F9), "f10": CGKeyCode(kVK_F10), "f11": CGKeyCode(kVK_F11), "f12": CGKeyCode(kVK_F12),
        "[": CGKeyCode(kVK_ANSI_LeftBracket), "]": CGKeyCode(kVK_ANSI_RightBracket),
        "-": CGKeyCode(kVK_ANSI_Minus), "=": CGKeyCode(kVK_ANSI_Equal),
        "/": CGKeyCode(kVK_ANSI_Slash), ",": CGKeyCode(kVK_ANSI_Comma), ".": CGKeyCode(kVK_ANSI_Period),
        ";": CGKeyCode(kVK_ANSI_Semicolon), "'": CGKeyCode(kVK_ANSI_Quote),
        "\\": CGKeyCode(kVK_ANSI_Backslash), "`": CGKeyCode(kVK_ANSI_Grave),
    ]
}
