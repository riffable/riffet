import AppKit
import ApplicationServices
import CoreGraphics
import RiffetKit

/// Reads macOS Accessibility (`AXUIElement`) trees for the `screen.observe` T1 device capability
/// (docs/guide/mac-scope.md §5 #2, docs/DEVICES.md §3「协议（R3，T1）」).
///
/// All AX IPC runs off the main thread with per-app messaging timeouts, node/depth caps, and a
/// wall-clock budget. Reading never activates, raises, or focuses any window.
enum MacAccessibility {
    struct Failure: Error {
        let code: String
        let message: String
    }

    static let defaultMaxNodes = 1500
    static let defaultMaxDepth = 40
    static let hardMaxDepth = 80
    private static let maxVisitedNodes = 4500
    private static let maxActionsPerNode = 16
    private static let maxWindowsPerRead = 4
    private static let messagingTimeoutSeconds: Float = 1.5
    private static let traversalBudgetSeconds: CFAbsoluteTime = 4.0

    private static let askedKey = "riffet.accessibility-asked"

    static let permissionMissingMessage =
        "Accessibility permission is not granted for Riffet on this Mac. Open System Settings > Privacy & Security > Accessibility to allow it."

    /// Fast, thread-safe check for macOS Accessibility permission.
    static var hasAccess: Bool { AXIsProcessTrusted() }

    /// Whether the macOS login session screen is currently locked.
    static var isScreenLocked: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["CGSSessionScreenIsLocked"] as? Bool) == true
    }

    /// Opens System Settings directly to Privacy & Security > Accessibility.
    @MainActor
    static func openAccessibilitySettings() {
        if let pane = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(pane)
        }
    }

    /// First call triggers the system prompt (non-blocking); subsequent calls open System Settings directly.
    @MainActor
    static func requestAccess() {
        if hasAccess { return }
        let defaults = UserDefaults.standard
        if defaults.bool(forKey: askedKey) {
            openAccessibilitySettings()
        } else {
            defaults.set(true, forKey: askedKey)
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(options)
        }
    }

    // MARK: Ephemeral AXUIElement Handle Store

    private static let storeLock = NSLock()
    // perf-rules: allow 临时 AXUIElement 句柄表，窗口解析失败或设备动作结束时由 clearElements() 清空
    private static var elementsById: [String: AXUIElement] = [:]

    static func element(for id: String) -> AXUIElement? {
        storeLock.lock()
        defer { storeLock.unlock() }
        return elementsById[id]
    }

    static func clearElements() {
        storeLock.lock()
        elementsById.removeAll()
        storeLock.unlock()
    }

    private static func replaceElements(_ next: [String: AXUIElement]) {
        storeLock.lock()
        elementsById = next
        storeLock.unlock()
    }

    // MARK: Tree Observation

    /// Reads the AX tree for [windowId] (when non-nil) or the frontmost app's windows without activating anything.
    static func observe(windowId: UInt32?, maxNodes: Int, maxDepth: Int) async throws -> MacScreenRead {
        guard hasAccess else {
            throw Failure(code: DeviceErrorCode.shared.CAPABILITY_MISSING, message: permissionMissingMessage)
        }
        let nodeCap = min(max(maxNodes, 1), defaultMaxNodes)
        let depthCap = min(max(maxDepth, 1), hardMaxDepth)

        return try await Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            guard AXIsProcessTrusted() else {
                throw Failure(code: DeviceErrorCode.shared.CAPABILITY_MISSING, message: permissionMissingMessage)
            }
            return try collectTree(windowId: windowId, nodeCap: nodeCap, depthCap: depthCap)
        }.value
    }

    // MARK: Collection Helpers

    private struct TargetWindow {
        let id: Int
        let pid: pid_t
        let bundleId: String?
        let appName: String?
        let title: String?
        let bounds: CGRect?
        let active: Bool
        let axWindow: AXUIElement
    }

    private final class Budget {
        var remainingNodes: Int
        var remainingVisited: Int
        let maxDepth: Int
        let deadline: CFAbsoluteTime
        var nextElementSeq: Int = 0
        var handles: [String: AXUIElement] = [:]

        init(nodeCap: Int, maxDepth: Int) {
            self.remainingNodes = nodeCap
            self.remainingVisited = min(nodeCap * 3, MacAccessibility.maxVisitedNodes)
            self.maxDepth = maxDepth
            self.deadline = CFAbsoluteTimeGetCurrent() + MacAccessibility.traversalBudgetSeconds
        }

        var exhausted: Bool {
            remainingNodes <= 0 || remainingVisited <= 0 || CFAbsoluteTimeGetCurrent() >= deadline
        }

        func register(_ element: AXUIElement) -> String {
            nextElementSeq += 1
            let id = "ax\(nextElementSeq)"
            handles[id] = element
            return id
        }
    }

    private static func collectTree(windowId: UInt32?, nodeCap: Int, depthCap: Int) throws -> MacScreenRead {
        let targets = try resolveTargetWindows(windowId: windowId)
        guard !targets.isEmpty else {
            clearElements()
            let main = CGDisplayBounds(CGMainDisplayID())
            return MacScreenRead(
                windows: [],
                originX: Int32(main.origin.x.rounded()),
                originY: Int32(main.origin.y.rounded()),
                width: Int32(max(1, main.width.rounded())),
                height: Int32(max(1, main.height.rounded()))
            )
        }

        let displayRect = displayBounds(for: targets.first?.bounds)
        let budget = Budget(nodeCap: nodeCap, maxDepth: depthCap)
        var windows: [MacAxWindow] = []

        for target in targets {
            try Task.checkCancellation()
            if budget.exhausted { break }
            let root = walk(element: target.axWindow, depth: 0, displayOrigin: displayRect.origin, budget: budget)
            let resolvedTitle = target.title ?? stringAttr(target.axWindow, kAXTitleAttribute)
            windows.append(MacAxWindow(
                id: Int32(clamping: target.id),
                type: "app",
                bundleId: target.bundleId,
                appName: target.appName,
                title: resolvedTitle,
                active: target.active,
                root: root
            ))
        }

        replaceElements(budget.handles)
        return MacScreenRead(
            windows: windows,
            originX: Int32(displayRect.origin.x.rounded()),
            originY: Int32(displayRect.origin.y.rounded()),
            width: Int32(max(1, displayRect.width.rounded())),
            height: Int32(max(1, displayRect.height.rounded()))
        )
    }

    private static func resolveTargetWindows(windowId: UInt32?) throws -> [TargetWindow] {
        if let windowId {
            guard let infoList = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]],
                  let info = infoList.first,
                  let pid = info[kCGWindowOwnerPID as String] as? pid_t else {
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "No window has id \(windowId)")
            }
            let running = NSRunningApplication(processIdentifier: pid)
            let cgBounds = cgRect(from: info[kCGWindowBounds as String])
            let cgTitle = info[kCGWindowName as String] as? String
            let appElement = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(appElement, messagingTimeoutSeconds)
            let axWindows = axWindowList(of: appElement)
            guard let matched = matchAXWindow(in: axWindows, targetTitle: cgTitle, targetBounds: cgBounds) ?? axWindows.first else {
                throw Failure(code: DeviceErrorCode.shared.FAILED, message: "Accessibility tree is unavailable for window \(windowId)")
            }
            return [TargetWindow(
                id: Int(windowId),
                pid: pid,
                bundleId: running?.bundleIdentifier,
                appName: running?.localizedName ?? (info[kCGWindowOwnerName as String] as? String),
                title: cgTitle,
                bounds: cgBounds ?? frame(of: matched),
                active: running?.isActive ?? false,
                axWindow: matched
            )]
        }

        guard let front = NSWorkspace.shared.frontmostApplication else { return [] }
        let pid = front.processIdentifier
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, messagingTimeoutSeconds)

        let cgWindows = onScreenCGWindows(for: pid)
        let axWindows = axWindowList(of: appElement)
        guard !axWindows.isEmpty else { return [] }

        var result: [TargetWindow] = []
        var usedIds = Set<Int>()
        for (index, axWin) in axWindows.prefix(maxWindowsPerRead).enumerated() {
            let axFrame = frame(of: axWin)
            let axTitle = stringAttr(axWin, kAXTitleAttribute)
            let matchedCG = matchCGWindow(in: cgWindows, axTitle: axTitle, axBounds: axFrame, excluding: usedIds)
            let id = matchedCG?.id ?? (index + 1)
            usedIds.insert(id)
            result.append(TargetWindow(
                id: id,
                pid: pid,
                bundleId: front.bundleIdentifier,
                appName: front.localizedName,
                title: axTitle ?? matchedCG?.title,
                bounds: axFrame ?? matchedCG?.bounds,
                active: index == 0,
                axWindow: axWin
            ))
        }
        return result
    }

    private struct CGWindowEntry {
        let id: Int
        let title: String?
        let bounds: CGRect?
    }

    private static func onScreenCGWindows(for pid: pid_t) -> [CGWindowEntry] {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        return list.compactMap { entry in
            guard let owner = entry[kCGWindowOwnerPID as String] as? pid_t, owner == pid,
                  let layer = entry[kCGWindowLayer as String] as? Int, layer == 0,
                  let number = entry[kCGWindowNumber as String] as? Int else { return nil }
            return CGWindowEntry(
                id: number,
                title: entry[kCGWindowName as String] as? String,
                bounds: cgRect(from: entry[kCGWindowBounds as String])
            )
        }
    }

    private static func axWindowList(of appElement: AXUIElement) -> [AXUIElement] {
        var ordered: [AXUIElement] = []
        if let focused = elementAttr(appElement, kAXFocusedWindowAttribute) {
            ordered.append(focused)
        }
        if let main = elementAttr(appElement, kAXMainWindowAttribute), !ordered.contains(where: { CFEqual($0, main) }) {
            ordered.append(main)
        }
        if let all = elementArrayAttr(appElement, kAXWindowsAttribute) {
            for win in all where !ordered.contains(where: { CFEqual($0, win) }) {
                ordered.append(win)
            }
        }
        return ordered
    }

    private static func matchAXWindow(in windows: [AXUIElement], targetTitle: String?, targetBounds: CGRect?) -> AXUIElement? {
        if let targetBounds {
            let best = windows.min { lhs, rhs in
                rectDistance(frame(of: lhs), targetBounds) < rectDistance(frame(of: rhs), targetBounds)
            }
            if let best, rectDistance(frame(of: best), targetBounds) < 32 { return best }
        }
        if let targetTitle, !targetTitle.isEmpty {
            if let exact = windows.first(where: { stringAttr($0, kAXTitleAttribute) == targetTitle }) { return exact }
        }
        return nil
    }

    private static func matchCGWindow(in entries: [CGWindowEntry], axTitle: String?, axBounds: CGRect?, excluding: Set<Int>) -> CGWindowEntry? {
        let candidates = entries.filter { !excluding.contains($0.id) }
        if let axBounds {
            if let best = candidates.min(by: { rectDistance($0.bounds, axBounds) < rectDistance($1.bounds, axBounds) }),
               rectDistance(best.bounds, axBounds) < 32 {
                return best
            }
        }
        if let axTitle, !axTitle.isEmpty {
            if let exact = candidates.first(where: { $0.title == axTitle }) { return exact }
        }
        return candidates.first
    }

    private static func rectDistance(_ a: CGRect?, _ b: CGRect) -> CGFloat {
        guard let a else { return .greatestFiniteMagnitude }
        return abs(a.origin.x - b.origin.x) + abs(a.origin.y - b.origin.y) + abs(a.width - b.width) + abs(a.height - b.height)
    }

    private static func displayBounds(for windowRect: CGRect?) -> CGRect {
        let main = CGDisplayBounds(CGMainDisplayID())
        guard let windowRect else { return main }
        let center = CGPoint(x: windowRect.midX, y: windowRect.midY)
        var displayCount: UInt32 = 0
        var activeDisplays = [CGDirectDisplayID](repeating: 0, count: 16)
        if CGGetActiveDisplayList(UInt32(activeDisplays.count), &activeDisplays, &displayCount) == .success {
            for index in 0..<Int(displayCount) {
                let bounds = CGDisplayBounds(activeDisplays[index])
                if bounds.contains(center) { return bounds }
            }
        }
        return main
    }

    // MARK: AX Node Walker

    private static let clickableRoles: Set<String> = [
        "AXButton", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXPopUpButton",
        "AXMenuButton", "AXTab", "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle",
        "AXIncrementor", "AXSegmentedControl",
    ]

    private static let editableRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField",
    ]

    private static let scrollableRoles: Set<String> = [
        "AXScrollArea", "AXList", "AXOutline", "AXTable", "AXWebArea",
    ]

    private static let checkableRoles: Set<String> = [
        "AXCheckBox", "AXRadioButton", "AXSwitch", "AXToggle",
    ]

    private static func walk(element: AXUIElement, depth: Int, displayOrigin: CGPoint, budget: Budget) -> MacAxNode? {
        if budget.exhausted || depth > budget.maxDepth || Task.isCancelled { return nil }
        budget.remainingVisited -= 1

        let role = stringAttr(element, kAXRoleAttribute) ?? "AXUnknown"
        let subrole = stringAttr(element, kAXSubroleAttribute)
        let effectiveRole = (subrole == "AXSecureTextField" || subrole == "AXSearchField" || subrole == "AXSwitch") ? subrole! : role
        let secret = role == "AXSecureTextField" || subrole == "AXSecureTextField"

        let actions = actionNames(of: element)
        let titleAttr = stringAttr(element, kAXTitleAttribute)
        // Never read kAXValueAttribute on password/secure fields.
        let valueAttr: String? = secret ? nil : stringValueAttr(element)
        let descAttr = stringAttr(element, kAXDescriptionAttribute) ?? stringAttr(element, kAXHelpAttribute)
        let hintAttr = stringAttr(element, kAXPlaceholderValueAttribute)
        let identifierAttr = stringAttr(element, kAXIdentifierAttribute)

        let text: String? = {
            if secret { return nil }
            if let v = valueAttr, !v.isEmpty { return v }
            if let t = titleAttr, !t.isEmpty { return t }
            return nil
        }()
        let desc: String? = {
            if let d = descAttr, !d.isEmpty, d != text { return d }
            if let t = titleAttr, !t.isEmpty, t != text { return t }
            return nil
        }()

        let rect = frame(of: element) ?? .zero
        let left = Int32((rect.minX - displayOrigin.x).rounded())
        let top = Int32((rect.minY - displayOrigin.y).rounded())
        let right = Int32((rect.maxX - displayOrigin.x).rounded())
        let bottom = Int32((rect.maxY - displayOrigin.y).rounded())

        let enabled = boolAttr(element, kAXEnabledAttribute) ?? true
        let focused = boolAttr(element, kAXFocusedAttribute) ?? false
        let selected = boolAttr(element, kAXSelectedAttribute) ?? false

        let checkable = checkableRoles.contains(role) || checkableRoles.contains(effectiveRole)
        let checked = checkable ? ((intAttr(element, kAXValueAttribute) ?? 0) != 0) : false
        let editable = editableRoles.contains(role) || editableRoles.contains(effectiveRole) ||
            (role == "AXStaticText" ? false : isValueSettable(element) && (role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox"))
        let clickable = clickableRoles.contains(role) || clickableRoles.contains(effectiveRole) ||
            actions.contains("AXPress") || actions.contains("AXConfirm") || actions.contains("AXPick")
        let longClickable = actions.contains("AXShowMenu")
        let scrollable = scrollableRoles.contains(role)

        let isMeaningful = text != nil || desc != nil || clickable || longClickable || editable || scrollable || checkable || !actions.isEmpty
        var elementId: String? = nil
        if isMeaningful {
            budget.remainingNodes -= 1
            elementId = budget.register(element)
        }

        var children: [MacAxNode] = []
        if depth < budget.maxDepth && !budget.exhausted {
            let axChildren = elementArrayAttr(element, kAXVisibleChildrenAttribute) ?? elementArrayAttr(element, kAXChildrenAttribute) ?? []
            for child in axChildren {
                if budget.exhausted || Task.isCancelled { break }
                if let built = walk(element: child, depth: depth + 1, displayOrigin: displayOrigin, budget: budget) {
                    children.append(built)
                }
            }
        }

        if !isMeaningful && children.isEmpty { return nil }

        return MacAxNode(
            role: effectiveRole,
            title: text,
            desc: desc,
            hint: hintAttr,
            identifier: identifierAttr,
            left: left,
            top: top,
            right: right,
            bottom: bottom,
            clickable: clickable,
            longClickable: longClickable,
            editable: editable,
            scrollable: scrollable,
            checkable: checkable,
            checked: checked,
            selected: selected,
            focused: focused,
            enabled: enabled,
            secret: secret,
            actions: actions,
            children: children,
            elementId: elementId
        )
    }

    // MARK: Low-level AX Attribute Readers

    private static func copyAttr(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        return error == .success ? value : nil
    }

    private static func stringAttr(_ element: AXUIElement, _ attribute: String) -> String? {
        guard let ref = copyAttr(element, attribute), let str = ref as? String else { return nil }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func stringValueAttr(_ element: AXUIElement) -> String? {
        guard let ref = copyAttr(element, kAXValueAttribute) else { return nil }
        if let str = ref as? String {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        return nil
    }

    private static func boolAttr(_ element: AXUIElement, _ attribute: String) -> Bool? {
        guard let ref = copyAttr(element, attribute) else { return nil }
        if let num = ref as? NSNumber { return num.boolValue }
        return nil
    }

    private static func intAttr(_ element: AXUIElement, _ attribute: String) -> Int? {
        guard let ref = copyAttr(element, attribute), let num = ref as? NSNumber else { return nil }
        return num.intValue
    }

    private static func elementAttr(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        guard let ref = copyAttr(element, attribute), CFGetTypeID(ref) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(ref, to: AXUIElement.self)
    }

    private static func elementArrayAttr(_ element: AXUIElement, _ attribute: String) -> [AXUIElement]? {
        guard let ref = copyAttr(element, attribute), let array = ref as? [AXUIElement], !array.isEmpty else { return nil }
        return array
    }

    private static func isValueSettable(_ element: AXUIElement) -> Bool {
        var settable: DarwinBoolean = false
        let error = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
        return error == .success && settable.boolValue
    }

    private static func actionNames(of element: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
        return Array(list.prefix(maxActionsPerNode))
    }

    private static func frame(of element: AXUIElement) -> CGRect? {
        var pos = CGPoint.zero
        var size = CGSize.zero
        guard let posRef = copyAttr(element, kAXPositionAttribute),
              CFGetTypeID(posRef) == AXValueGetTypeID(),
              AXValueGetValue(unsafeBitCast(posRef, to: AXValue.self), .cgPoint, &pos),
              let sizeRef = copyAttr(element, kAXSizeAttribute),
              CFGetTypeID(sizeRef) == AXValueGetTypeID(),
              AXValueGetValue(unsafeBitCast(sizeRef, to: AXValue.self), .cgSize, &size) else {
            return nil
        }
        return CGRect(origin: pos, size: size)
    }

    private static func cgRect(from value: Any?) -> CGRect? {
        guard let dict = value as? [String: Any] else { return nil }
        var rect = CGRect.zero
        return CGRectMakeWithDictionaryRepresentation(dict as CFDictionary, &rect) ? rect : nil
    }
}
