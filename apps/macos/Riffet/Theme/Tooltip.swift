import AppKit
import SwiftUI

// The app's tooltip, the web's `Tip` (`apps/web/src/components/ui/tooltip.tsx`): white text on the
// toast colour, 12pt, a shortcut in its own chip, 6pt under the element it names. Every tooltip
// goes through `.tip(_:)`, never the system's `.help` (DECISIONS 2026-12-12).

extension View {
    /// A tooltip for this view; also its accessibility help. A trailing shortcut in parentheses,
    /// "全屏 (⌥⌘F)", is shown as a chip.
    func tip(_ text: LocalizedStringResource) -> some View {
        modifier(TipModifier(content: TipContent(String(localized: text))))
    }

    /// A tooltip whose text is already resolved (a name, a path); shown as given.
    @_disfavoredOverload
    func tip(_ text: String) -> some View {
        modifier(TipModifier(content: TipContent(text)))
    }

    /// A tooltip from a key already typed as one; shown as given.
    @_disfavoredOverload
    func tip(_ key: LocalizedStringKey) -> some View {
        modifier(TipModifier(content: TipContent(text: Text(key), keys: nil, empty: false)))
    }

    /// A tooltip whose text is a `Text`, shown as given.
    func tip(_ text: Text) -> some View {
        modifier(TipModifier(content: TipContent(text: text, keys: nil, empty: false)))
    }
}

extension NSView {
    /// The app's tooltip for an AppKit view, in place of `toolTip`; also its accessibility help.
    /// Nil removes it.
    func setTip(_ text: String?) { ViewTip.set(text, on: self) }
}

/// Follows the pointer over one AppKit view for its tooltip; kept alive by the view.
@MainActor
private final class ViewTip: NSResponder {
    private static var key: UInt8 = 0
    private weak var view: NSView?
    private var text: String?
    private var content: TipContent?
    private var id = UUID()

    private init(view: NSView) {
        self.view = view
        super.init()
    }

    required init?(coder: NSCoder) { nil }

    static func set(_ text: String?, on view: NSView) {
        let tip: ViewTip
        if let existing = objc_getAssociatedObject(view, &key) as? ViewTip {
            tip = existing
        } else {
            tip = ViewTip(view: view)
            view.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect], owner: tip))
            objc_setAssociatedObject(view, &key, tip, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
        guard text != tip.text else { return }
        // A tooltip showing the old words closes; the next hover shows the new ones.
        TipCenter.shared.leave(tip.id)
        tip.id = UUID()
        tip.text = text
        tip.content = text.map { TipContent($0) }
        view.setAccessibilityHelp(text)
    }

    override func mouseEntered(with event: NSEvent) {
        guard let view, let window = view.window, let content, !content.empty else { return }
        // A view taken out of its window under the pointer gets no mouseExited: one gone by the time the
        // delay is up does not show its tooltip.
        TipCenter.shared.hover(id, content: content, anchor: window.convertToScreen(view.convert(view.bounds, to: nil))) { [weak view] in
            view?.window != nil
        }
    }

    override func mouseExited(with event: NSEvent) { TipCenter.shared.leave(id) }

    deinit {
        let id = id
        Task { @MainActor in TipCenter.shared.leave(id) }
    }
}

struct TipContent {
    let text: Text
    let keys: String?
    let empty: Bool

    init(text: Text, keys: String?, empty: Bool) {
        self.text = text
        self.keys = keys
        self.empty = empty
    }

    /// Splits "全屏 (⌥⌘F)" into the words and the shortcut.
    init(_ string: String) {
        let trimmed = string.trimmingCharacters(in: .whitespaces)
        if let match = trimmed.firstMatch(of: /\s*[(（]([⌘⌥⇧⌃][^()（）]*)[)）]$/) {
            text = Text(verbatim: String(trimmed[..<match.range.lowerBound]))
            keys = String(match.1)
        } else {
            text = Text(verbatim: trimmed)
            keys = nil
        }
        empty = trimmed.isEmpty
    }
}

private struct TipModifier: ViewModifier {
    let content: TipContent
    @State private var id = UUID()
    @State private var size = CGSize.zero

    func body(content view: Content) -> some View {
        if content.empty {
            view
        } else {
            view
                .onGeometryChange(for: CGSize.self) { $0.size } action: {
                    if abs(size.width - $0.width) > 0.5 || abs(size.height - $0.height) > 0.5 { size = $0 }
                }
                .onContinuousHover(coordinateSpace: .local) { phase in
                    switch phase {
                    case .active(let location):
                        // The view's screen rect, from the pointer: its screen position less its
                        // position inside the view (whose y grows down; the screen's grows up).
                        let mouse = NSEvent.mouseLocation
                        let top = mouse.y + location.y
                        let rect = NSRect(x: mouse.x - location.x, y: top - size.height, width: size.width, height: size.height)
                        TipCenter.shared.hover(id, content: content, anchor: rect)
                    case .ended:
                        TipCenter.shared.leave(id)
                    }
                }
                .onDisappear { TipCenter.shared.leave(id) }
                .accessibilityHint(content.text)
        }
    }
}

/// One tooltip on screen at a time, in a panel that never takes the key window or the pointer.
@MainActor
final class TipCenter {
    static let shared = TipCenter()

    /// The pointer rests this long before a tooltip shows; within `warm` of the last one closing,
    /// the next shows at once, as moving along a toolbar does.
    private static let delay: TimeInterval = 0.6
    private static let warm: TimeInterval = 0.3
    /// Between the element and the tooltip.
    private static let gap: CGFloat = 6
    /// Transparent room around the bubble for the shadow it draws.
    private static let margin: CGFloat = 16
    private static let maxWidth: CGFloat = 288

    private var panel: TipPanel?
    private var host: NSHostingController<AnyView>?
    private var owner: UUID?
    /// The element a press, key or scroll dismissed: its tooltip stays away until the pointer leaves it,
    /// as the system's does, instead of coming back on the next move.
    private var suppressed: UUID?
    private var pending: DispatchWorkItem?
    private var closedAt = Date.distantPast
    private var monitor: Any?
    private var resign: NSObjectProtocol?

    func hover(_ id: UUID, content: TipContent, anchor: NSRect, alive: (() -> Bool)? = nil) {
        guard owner != id, suppressed != id else { return }
        pending?.cancel()
        owner = id
        let showing = panel?.isVisible == true
        let work = DispatchWorkItem { [weak self] in
            guard alive?() ?? true else { self?.close(); return }
            self?.show(content, anchor: anchor)
        }
        pending = work
        watch()
        if showing || Date.now.timeIntervalSince(closedAt) < Self.warm {
            work.perform()
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.delay, execute: work)
        }
    }

    func leave(_ id: UUID) {
        if suppressed == id { suppressed = nil }
        guard owner == id else { return }
        close()
    }

    private func close() {
        pending?.cancel()
        pending = nil
        owner = nil
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        guard let panel, panel.isVisible else { return }
        closedAt = .now
        panel.parent?.removeChildWindow(panel)
        panel.orderOut(nil)
    }

    /// A press, a key or a scroll ends the tooltip, as the system's does.
    private func watch() {
        if monitor == nil {
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]) { [weak self] event in
                if let self {
                    suppressed = owner
                    close()
                }
                return event
            }
        }
        if resign == nil {
            resign = NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.close() }
            }
        }
    }

    private func show(_ content: TipContent, anchor: NSRect) {
        pending = nil
        let number = NSWindow.windowNumber(at: NSEvent.mouseLocation, belowWindowWithWindowNumber: 0)
        guard let window = NSApp.window(withWindowNumber: number), !(window is TipPanel),
              let screen = window.screen ?? NSScreen.main else { return }
        let bubble = AnyView(
            TipBubble(content: content)
                .padding(Self.margin)
                .environment(\.palette, ThemeStore.shared.palette)
        )
        let panel = self.panel ?? makePanel()
        let host = self.host ?? NSHostingController(rootView: bubble)
        if self.host == nil {
            host.sizingOptions = []
            panel.installManuallySizedContent(host.view)
            self.host = host
        } else {
            host.rootView = bubble
        }
        panel.appearance = window.effectiveAppearance
        let size = host.sizeThatFits(in: CGSize(width: Self.maxWidth + 2 * Self.margin, height: 400))
        let bounds = screen.visibleFrame.insetBy(dx: Self.gap, dy: Self.gap)
        let inner = CGSize(width: size.width - 2 * Self.margin, height: size.height - 2 * Self.margin)
        // Under the element; above it when the screen ends first.
        var y = anchor.minY - Self.gap - inner.height
        if y < bounds.minY { y = anchor.maxY + Self.gap }
        let x = min(max(anchor.midX - inner.width / 2, bounds.minX), bounds.maxX - inner.width)
        let frame = NSRect(x: x, y: y, width: inner.width, height: inner.height).insetBy(dx: -Self.margin, dy: -Self.margin)
        panel.setFrame(frame, display: true)
        if panel.parent !== window {
            panel.parent?.removeChildWindow(panel)
            panel.level = max(panel.level, window.level)
            window.addChildWindow(panel, ordered: .above)
        }
        panel.alphaValue = 0
        panel.orderFront(nil)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.12
            panel.animator().alphaValue = 1
        }
    }

    private func makePanel() -> TipPanel {
        let panel = TipPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.isReleasedWhenClosed = false
        panel.animationBehavior = .none
        self.panel = panel
        return panel
    }
}

private final class TipPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private struct TipBubble: View {
    let content: TipContent
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.sm) {
            content.text
                .fixedSize(horizontal: false, vertical: true)
            if let keys = content.keys {
                Text(verbatim: keys)
                    .font(RiffetFont.footnote)
                    .foregroundStyle(Color.white.opacity(0.8))
                    .padding(.horizontal, Space.xs)
                    .background(Color.white.opacity(0.15), in: RoundedRectangle(cornerRadius: Space.xs, style: .continuous))
                    .fixedSize()
            }
        }
        .font(RiffetFont.caption)
        .foregroundStyle(Color.white)
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.xs)
        // Hugs its words: the panel is measured with `maxWidth` on offer, and text takes only what it needs.
        .background(palette.toast, in: RoundedRectangle(cornerRadius: Radius.control - Space.xxs, style: .continuous))
        .elevation(.pop)
    }
}
