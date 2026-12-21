import AppKit
import SwiftUI
import RiffetKit

/// The menu bar item and its panel. The item is the system's (a template mark and a count, drawn with
/// the menu bar's own vibrancy); the panel under it is the app's floating surface, as the workbench's
/// menus and popovers are (DECISIONS 2026-12-12), in place of `MenuBarExtra`'s glass window.
@MainActor
final class MenuBarController: NSObject {
    static let shared = MenuBarController()

    private var item: NSStatusItem?
    private var panel: MenuBarWindow?
    private var host: NSHostingController<MenuBarRoot>?
    private var monitors: [Any] = []
    private var ticker: Timer?
    private var defaultsObserver: NSObjectProtocol?
    private var lastProgressPref = false
    /// An observation of the sessions is pending. Each fires once; the ticker and settings changes refresh
    /// without registering another, or every tick would add one that all fire on the next change.
    private var observing = false
    private static let mark = BrandMark.templateImage()
    /// Transparent room around the surface for its shadow.
    private static let inset: CGFloat = PopoverSurface<EmptyView>.inset

    var isShown: Bool { panel?.isVisible == true }

    func install() {
        guard item == nil else { return }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.target = self
        item.button?.action = #selector(toggle)
        item.button?.sendAction(on: [.leftMouseDown, .rightMouseDown])
        item.button?.imagePosition = .imageLeading
        item.button?.setAccessibilityLabel("Riffet")
        self.item = item
        lastProgressPref = UserDefaults.standard.bool(forKey: MenuBarLabel.progressKey)
        defaultsObserver = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                let next = UserDefaults.standard.bool(forKey: MenuBarLabel.progressKey)
                guard next != self.lastProgressPref else { return }
                self.lastProgressPref = next
                self.refreshLabel()
            }
        }
        refreshLabel()
    }

    // MARK: Label

    /// A mark that turns into a count while conversations run or wait. With 「在菜单栏显示运行进度」 on
    /// it says more: how many wait, or which conversation runs and for how long.
    private func refreshLabel() {
        guard let button = item?.button else { return }
        let read = { Self.label(workbench: AppModel.shared.workbench, progress: UserDefaults.standard.bool(forKey: MenuBarLabel.progressKey)) }
        let label: (waiting: Bool, text: String, ticks: Bool)
        if observing {
            label = read()
        } else {
            observing = true
            label = withObservationTracking(read) { [weak self] in
                Task { @MainActor in
                    self?.observing = false
                    self?.refreshLabel()
                }
            }
        }
        if label.waiting {
            let symbol = NSImage(systemSymbolName: "exclamationmark.bubble.fill", accessibilityDescription: nil)
            symbol?.isTemplate = true
            button.image = symbol
        } else {
            button.image = Self.mark
        }
        let font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .regular)
        button.attributedTitle = NSAttributedString(string: label.text.isEmpty ? "" : " " + label.text, attributes: [.font: font])
        // One conversation running with its time shown: the clock ticks only then.
        if label.ticks, ticker == nil {
            ticker = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.refreshLabel() }
            }
        } else if !label.ticks {
            ticker?.invalidate()
            ticker = nil
        }
    }

    private static func label(workbench: Workbench?, progress: Bool) -> (waiting: Bool, text: String, ticks: Bool) {
        let waiting = workbench?.waitingSessions.count ?? 0
        let running = (workbench?.activeSessions.count ?? 0) - waiting
        if progress, waiting > 0 { return (true, String(localized: "\(waiting) 待确认"), false) }
        if progress, running == 1, let session = workbench?.activeSessions.first(where: { $0.state != .waiting }) {
            let title = session.shownTitle.ifEmpty(String(localized: "新会话"))
            let shown = title.count > 16 ? String(title.prefix(16)) + "…" : title
            guard let since = ServerTime.date(session.activeSince) else { return (false, shown, false) }
            return (false, "\(shown) \(elapsed(Date().timeIntervalSince(since)))", true)
        }
        if progress, running > 1 { return (false, String(localized: "\(running) 个运行中"), false) }
        if waiting > 0 { return (true, "\(waiting)", false) }
        return (false, running > 0 ? "\(running)" : "", false)
    }

    private static func elapsed(_ interval: TimeInterval) -> String {
        let seconds = max(0, Int(interval))
        let (hours, minutes) = (seconds / 3600, seconds % 3600 / 60)
        return hours > 0
            ? String(format: "%d:%02d:%02d", hours, minutes, seconds % 60)
            : String(format: "%02d:%02d", minutes, seconds % 60)
    }

    // MARK: Panel

    @objc private func toggle() {
        if isShown { close() } else { show() }
    }

    func show() {
        guard let button = item?.button, let anchor = button.window else { return }
        let panel = self.panel ?? makePanel()
        self.panel = panel
        // A manually sized host has no intrinsic fittingSize. Measure before clamping
        // the first opening to the right edge, and after changes while hidden.
        if let host, let screen = anchor.screen ?? NSScreen.main {
            let size = host.sizeThatFits(in: screen.visibleFrame.size)
            if size.width > 0, size.height > 0 { panel.setContentSize(CGSize(width: ceil(size.width), height: ceil(size.height))) }
        }
        place(panel, under: anchor.frame)
        panel.alphaValue = 0
        panel.makeKeyAndOrderFront(nil)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.12
            panel.animator().alphaValue = 1
        }
        // The item stays pressed while its panel is open, as a menu's title does.
        DispatchQueue.main.async { button.highlight(true) }
        watch()
    }

    func close() {
        guard let panel, panel.isVisible else { return }
        unwatch()
        item?.button?.highlight(false)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.1
            panel.animator().alphaValue = 0
        } completionHandler: {
            MainActor.assumeIsolated {
                if panel.alphaValue == 0 { panel.orderOut(nil) }
            }
        }
    }

    private func makePanel() -> MenuBarWindow {
        let panel = MenuBarWindow()
        let host = NSHostingController(rootView: MenuBarRoot(inset: Self.inset) { [weak self] size in
            self?.resize(to: size)
        })
        host.sizingOptions = []
        self.host = host
        panel.installManuallySizedContent(host.view)
        return panel
    }

    /// Under the item, its leading edge on the item's, kept on the screen; the shadow's room hangs outside.
    private func place(_ panel: MenuBarWindow, under item: NSRect) {
        let size = panel.frame.size
        let screen = (NSScreen.screens.first { $0.frame.intersects(item) } ?? NSScreen.main)?.visibleFrame ?? item
        let margin = InspectorFloat.inset
        let left = min(max(item.minX - Self.inset, screen.minX + margin - Self.inset), screen.maxX - margin + Self.inset - size.width)
        panel.setFrameTopLeftPoint(NSPoint(x: left, y: item.minY - Space.xs + Self.inset))
    }

    /// The content grew or shrank: the top stays under the menu bar.
    private func resize(to measured: CGSize) {
        // A 1px divider can leave half a point. Compare the same whole points AppKit stores.
        let size = CGSize(width: ceil(measured.width), height: ceil(measured.height))
        guard let panel, panel.isVisible, size.width > 0, size.height > 0, panel.frame.size != size else { return }
        let top = panel.frame.maxY
        panel.setFrame(NSRect(x: panel.frame.minX, y: top - size.height, width: size.width, height: size.height), display: true)
    }

    /// A click anywhere else closes the panel, in this app or another; so does Esc.
    private func watch() {
        unwatch()
        if let global = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown], handler: { [weak self] _ in
            MainActor.assumeIsolated { self?.close() }
        }) { monitors.append(global) }
        if let local = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown], handler: { [weak self] event in
            nonisolated(unsafe) let event = event
            return MainActor.assumeIsolated { self?.passes(event) ?? true } ? event : nil
        }) { monitors.append(local) }
    }

    private func unwatch() {
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
    }

    /// Whether [event] goes on to its window; only the Esc that closes the panel stops there.
    private func passes(_ event: NSEvent) -> Bool {
        guard let panel else { return true }
        if event.type == .keyDown {
            // Esc closes, unless a field is composing text with an input method.
            let composing = (panel.firstResponder as? NSTextView)?.hasMarkedText() == true
            if event.keyCode == 53, event.window === panel, !composing { close(); return false }
            return true
        }
        // The item's own click toggles; a popover or menu opened from the panel is part of it.
        let window = event.window
        if window === panel || window === item?.button?.window || window?.parent === panel || window?.sheetParent === panel {
            return true
        }
        close()
        return true
    }
}

/// `MenuBarLabel.progressKey`: 「在菜单栏显示运行进度」 in the general settings.
enum MenuBarLabel {
    static let progressKey = "riffet.menu-bar-progress"
}

/// A borderless panel that takes the keyboard without bringing the app forward, as a menu bar item's does.
final class MenuBarWindow: NSPanel {
    init() {
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = .popUpMenu
        isMovable = false
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient, .ignoresCycle]
    }

    override var canBecomeKey: Bool { true }
}

/// The panel's content on the app's floating surface, with the theme of the windows.
private struct MenuBarRoot: View {
    let inset: CGFloat
    let resized: (CGSize) -> Void
    @State private var theme = ThemeStore.shared

    var body: some View {
        MenuBarPanel()
            .environment(AppModel.shared)
            .tint(theme.palette.accent)
            .disclosureGroupStyle(.riffet)
            .floatingSurface(cornerRadius: Radius.menu, frosted: DisplayPreferences.shared.material != .solid)
            .environment(\.palette, theme.palette)
            .padding(inset)
            .fixedSize()
            .onGeometryChange(for: CGSize.self) { $0.size } action: { resized($0) }
    }
}
