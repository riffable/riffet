import AppKit
import SwiftUI

enum PopupEdge { case above, below }

extension NSPanel {
    /// For panels sized by their owner. A hosting view at the window root can resize the
    /// window again during layout, even with sizingOptions disabled.
    func installManuallySizedContent(_ host: NSView) {
        let container = NSView()
        host.frame = container.bounds
        host.autoresizingMask = [.width, .height]
        container.addSubview(host)
        contentView = container
    }
}

extension NSVisualEffectView {
    static func frostedPanel(_ material: Material, radius: CGFloat) -> NSVisualEffectView {
        let effect = NSVisualEffectView()
        effect.material = material
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.maskImage = roundedCardMask(radius)
        return effect
    }

    /// The effect owns its stretchable mask for the lifetime of the panel.
    private static func roundedCardMask(_ radius: CGFloat) -> NSImage {
        let edge = radius * 2 + 2
        let image = NSImage(size: NSSize(width: edge, height: edge))
        image.lockFocus()
        NSColor.black.setFill()
        NSBezierPath(roundedRect: NSRect(x: 0, y: 0, width: edge, height: edge), xRadius: radius, yRadius: radius).fill()
        image.unlockFocus()
        image.capInsets = NSEdgeInsets(top: radius + 1, left: radius + 1, bottom: radius + 1, right: radius + 1)
        image.resizingMode = .stretch
        return image
    }
}

private struct MenuBackdrop: NSViewRepresentable {
    let radius: CGFloat
    func makeNSView(context: Context) -> NSVisualEffectView { .frostedPanel(.menu, radius: radius) }
    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
}

private struct PopupAvailableSizeKey: EnvironmentKey {
    static let defaultValue = CGSize(width: 420, height: 800)
}

extension EnvironmentValues {
    var popupAvailableSize: CGSize {
        get { self[PopupAvailableSizeKey.self] }
        set { self[PopupAvailableSizeKey.self] = newValue }
    }
}

/// Menu placement in screen coordinates. Its left edge follows the trigger, and content updates
/// never change that alignment. Only an actual window/screen boundary can move it sideways.
enum PopupPlacement {
    static func frame(anchor: CGRect, size: CGSize, bounds: CGRect, edge: PopupEdge, alignment: HorizontalAlignment = .leading, gap: CGFloat = 8) -> CGRect {
        let width = min(size.width, bounds.width)
        let height = min(size.height, bounds.height)
        let above = bounds.maxY - anchor.maxY - gap
        let below = anchor.minY - bounds.minY - gap
        let useAbove = edge == .above ? (above >= height || above >= below) : !(below >= height || below >= above)
        let preferredX = alignment == .trailing ? anchor.maxX - width : anchor.minX
        let x = min(max(preferredX, bounds.minX), bounds.maxX - width)
        let y = useAbove ? anchor.maxY + gap : anchor.minY - gap - height
        return CGRect(x: x, y: min(max(y, bounds.minY), bounds.maxY - height), width: width, height: height)
    }
}

extension View {
    /// A native child panel for compact menus, without the system popover's bubble and arrow.
    /// [inset] is transparent room the content leaves around itself for a shadow it draws; the
    /// window then draws none of its own, and the content, not the window, is what sits at the anchor.
    func anchoredPopup<Content: View>(
        isPresented: Binding<Bool>,
        edge: PopupEdge = .above,
        alignment: HorizontalAlignment = .leading,
        maxWidth: CGFloat = 420,
        inset: CGFloat = 0,
        @ViewBuilder content: () -> Content
    ) -> some View {
        background(PopupAnchor(isPresented: isPresented, edge: edge, alignment: alignment, maxWidth: maxWidth, inset: inset, content: content()).allowsHitTesting(false))
    }

    /// A non-glass anchored popup with the drawn menu's surface, in place of a system `.popover`. The
    /// arrow edge only picks above or below.
    func stylePopover<Content: View>(
        isPresented: Binding<Bool>,
        arrowEdge: Edge? = nil,
        alignment: HorizontalAlignment = .leading,
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        modifier(StylePopover(isPresented: isPresented, arrowEdge: arrowEdge, alignment: alignment, popup: content))
    }
}

private struct StylePopover<Popup: View>: ViewModifier {
    @Binding var isPresented: Bool
    let arrowEdge: Edge?
    let alignment: HorizontalAlignment
    let popup: () -> Popup

    func body(content: Content) -> some View {
        content.anchoredPopup(isPresented: $isPresented, edge: arrowEdge == .top ? .above : .below, alignment: alignment, inset: PopoverSurface<Popup>.inset) {
            PopoverSurface(content: popup)
        }
    }
}

/// The drawn menu's card around a popup's content: paper fill, hairline, floating radius, and its shadow.
struct PopoverSurface<Content: View>: View {
    static var inset: CGFloat { 44 }

    let content: () -> Content

    var body: some View {
        content()
            .floatingSurface(cornerRadius: DisplayPreferences.shared.style.radii.menu)
            .padding(Self.inset)
    }
}

/// The floating card shared by drawn menus and toasts: popover fill, hairline and shadow, following the theme.
private struct FloatingSurface: ViewModifier {
    let cornerRadius: CGFloat
    let frosted: Bool
    let borderColor: Color?
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content
            .background(palette.bgPopover.opacity(frosted ? 0.25 : 1), in: shape)
            .clipShape(shape)
            // One edge, the same in both appearances (DECISIONS 2026-12-12): a top highlight on top of
            // it read as a second, brighter rim in dark mode.
            .overlay(shape.strokeBorder(borderColor ?? palette.lineStrong, lineWidth: 0.5))
            .modifier(ElevationShadow(tier: .pop, dark: scheme == .dark))
            .background {
                if frosted { MenuBackdrop(radius: cornerRadius).allowsHitTesting(false) }
            }
    }
}

/// An `Elevation` tier's shadows (docs/design/system/foundations.md §6), generated from the web's
/// `--shadow-*`. The surface strokes its own hairline; this adds only the drop shadows.
struct ElevationShadow: ViewModifier {
    let tier: Elevation?
    let dark: Bool

    func body(content: Content) -> some View {
        // Always two shadow slots, whatever the tier: a changing modifier chain would rebuild the
        // content (and lose its state) when a surface rises or settles. No tier has more than two layers.
        let layers = tier?.layers(dark: dark) ?? []
        let first = layers.first ?? .none, second = layers.dropFirst().first ?? .none
        content
            .shadow(color: first.color, radius: first.radius, x: first.x, y: first.y)
            .shadow(color: second.color, radius: second.radius, x: second.x, y: second.y)
    }
}

extension ShadowLayer {
    static let none = ShadowLayer(red: 0, green: 0, blue: 0, opacity: 0, radius: 0, x: 0, y: 0)
    var color: Color { Color(.sRGB, red: red, green: green, blue: blue, opacity: opacity) }
    var cgColor: CGColor { CGColor(srgbRed: red, green: green, blue: blue, alpha: opacity) }
}

extension Elevation {
    /// A layer-backed view carries one shadow: the tier's widest layer, which is the one that reads.
    func apply(to layer: CALayer, dark: Bool) {
        guard let drop = layers(dark: dark).max(by: { $0.radius < $1.radius }) else {
            layer.shadowOpacity = 0
            return
        }
        layer.shadowColor = drop.cgColor
        layer.shadowOpacity = 1
        layer.shadowRadius = drop.radius
        // A macOS layer's y grows upward, flipped view or not: a shadow below has a negative offset.
        layer.shadowOffset = CGSize(width: drop.x, height: -drop.y)
    }
}

extension View {
    /// The shadows of an `Elevation` tier in the current appearance; `nil` draws none, so a surface
    /// that rises only in some states keeps one modifier chain.
    func elevation(_ tier: Elevation?) -> some View { modifier(EnvironmentElevation(tier: tier)) }
}

private struct EnvironmentElevation: ViewModifier {
    let tier: Elevation?
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View { content.modifier(ElevationShadow(tier: tier, dark: scheme == .dark)) }
}

extension View {
    func floatingSurface(cornerRadius: CGFloat, frosted: Bool = false, borderColor: Color? = nil) -> some View {
        modifier(FloatingSurface(cornerRadius: cornerRadius, frosted: frosted, borderColor: borderColor))
    }
}

private struct PopupAnchor<Content: View>: NSViewRepresentable {
    @Binding var isPresented: Bool
    let edge: PopupEdge
    let alignment: HorizontalAlignment
    let maxWidth: CGFloat
    let inset: CGFloat
    let content: Content

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.changed = { [weak coordinator = context.coordinator] in coordinator?.position() }
        context.coordinator.anchorSlot.attach(view)
        return view
    }

    func updateNSView(_ view: AnchorView, context: Context) {
        let coordinator = context.coordinator
        coordinator.anchorSlot.attach(view)
        coordinator.presented = $isPresented
        coordinator.edge = edge
        coordinator.alignment = alignment
        coordinator.maxWidth = maxWidth
        coordinator.inset = inset
        if !isPresented {
            coordinator.pendingDismissBinding = false
        }
        guard isPresented, context.environment.isEnabled else {
            coordinator.close(updateBinding: isPresented, restoreFocus: false)
            return
        }
        guard !coordinator.pendingDismissBinding else { return }
        coordinator.show(AnyView(content
            .environment(\.palette, context.environment.palette)
            .environment(\.colorScheme, context.environment.colorScheme)))
    }

    static func dismantleNSView(_ view: AnchorView, coordinator: Coordinator) {
        coordinator.close(updateBinding: false, restoreFocus: false, animated: false)
        view.changed = nil
    }

    final class AnchorView: NSView {
        var changed: (() -> Void)?
        override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); changed?() }
        override func layout() { super.layout(); changed?() }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    @MainActor
    final class Coordinator: NSObject {
        let anchorSlot = ViewSlot()
        private var anchor: AnchorView? { anchorSlot.view as? AnchorView }
        var presented: Binding<Bool>?
        var edge = PopupEdge.above
        var alignment: HorizontalAlignment = .leading
        var maxWidth: CGFloat = 420
        var inset: CGFloat = 0
        private var panel: MenuPanel?
        private var host: NSHostingController<AnyView>?
        private var content: AnyView?
        private var localMonitor: Any?
        private var globalMonitor: Any?
        private var observers: [NSObjectProtocol] = []
        private weak var previousResponder: NSResponder?
        private var trackingMenus = 0
        private var availableSize = CGSize.zero
        private var isClosing = false
        var pendingDismissBinding = false
        private var transitionID = 0
        private var resolvedEdge = PopupEdge.above
        private var anchorPivotX: CGFloat?

        func show(_ content: AnyView) {
            self.content = content
            guard let window = anchor?.window else { return }
            availableSize = availableSpace(in: window)
            let fitted = AnyView(content.environment(\.popupAvailableSize, availableSize))
            if let host, let panel, panel.isVisible, !isClosing {
                host.rootView = fitted
                position()
                return
            }
            if let host, let panel, isClosing {
                isClosing = false
                transitionID += 1
                panel.ignoresMouseEvents = false
                host.rootView = fitted
                if panel.parent !== window {
                    panel.parent?.removeChildWindow(panel)
                    panel.level = max(panel.level, window.level)
                    window.addChildWindow(panel, ordered: .above)
                }
                previousResponder = window.firstResponder
                position()
                panel.layoutIfNeeded()
                animateOpen(view: host.view, fromCurrent: true)
                panel.makeKeyAndOrderFront(nil)
                monitor(window)
                return
            }
            let host = NSHostingController(rootView: fitted)
            host.sizingOptions = []
            host.view.wantsLayer = true
            let panel = MenuPanel(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.backgroundColor = .clear
            panel.isOpaque = false
            panel.hasShadow = inset == 0
            panel.hidesOnDeactivate = true
            panel.animationBehavior = .none
            panel.installManuallySizedContent(host.view)
            panel.appearance = window.effectiveAppearance
            self.host = host
            self.panel = panel
            isClosing = false
            transitionID += 1
            previousResponder = window.firstResponder
            panel.level = max(panel.level, window.level)
            window.addChildWindow(panel, ordered: .above)
            position()
            panel.layoutIfNeeded()
            animateOpen(view: host.view, fromCurrent: false)
            panel.makeKeyAndOrderFront(nil)
            monitor(window)
        }

        func position() {
            guard !isClosing, let anchor, let window = anchor.window else { return }
            if panel == nil, let content, presented?.wrappedValue == true { show(content); return }
            guard let panel, let host, let screen = window.screen ?? NSScreen.main else { return }
            let bounds = screen.visibleFrame.insetBy(dx: 8, dy: 8)
            let nextAvailableSize = availableSpace(in: window)
            if availableSize != nextAvailableSize, let content {
                availableSize = nextAvailableSize
                host.rootView = AnyView(content.environment(\.popupAvailableSize, availableSize))
            }
            panel.appearance = window.effectiveAppearance
            let size = host.sizeThatFits(in: availableSize)
            guard size.width > 0, size.height > 0 else { return }
            let rect = window.convertToScreen(anchor.convert(anchor.bounds, to: nil))
            let inner = CGSize(width: max(1, size.width - 2 * inset), height: max(1, size.height - 2 * inset))
            let placed = PopupPlacement.frame(anchor: rect, size: inner, bounds: bounds, edge: edge, alignment: alignment)
            let frame = placed.insetBy(dx: -inset, dy: -inset)
            resolvedEdge = placed.midY >= rect.midY ? .above : .below
            anchorPivotX = rect.midX - frame.minX
            if panel.frame != frame { panel.setFrame(frame, display: true) }
        }

        private func availableSpace(in window: NSWindow) -> CGSize {
            let bounds = (window.screen ?? NSScreen.main)?.visibleFrame.insetBy(dx: 8, dy: 8) ?? window.frame
            return CGSize(width: min(maxWidth, bounds.width), height: bounds.height)
        }

        private func dismissBinding() {
            guard let presented, presented.wrappedValue else { return }
            pendingDismissBinding = true
            DispatchQueue.main.async { presented.wrappedValue = false }
        }

        func close(updateBinding: Bool = true, restoreFocus: Bool = false, animated: Bool = true) {
            if !animated {
                transitionID += 1
                teardownMonitors()
                let parent = panel?.parent
                host?.view.layer?.removeAnimation(forKey: "popupTransition")
                finishClose(restoreFocus: restoreFocus, parent: parent)
                if updateBinding { dismissBinding() } else { pendingDismissBinding = false }
                return
            }
            if isClosing {
                if updateBinding { dismissBinding() }
                return
            }
            guard let panel else {
                teardownMonitors()
                content = nil
                previousResponder = nil
                if updateBinding { dismissBinding() } else { pendingDismissBinding = false }
                return
            }
            isClosing = true
            transitionID += 1
            let currentID = transitionID
            teardownMonitors()
            panel.ignoresMouseEvents = true
            let parent = panel.parent
            if restoreFocus, let parent { parent.makeKeyAndOrderFront(nil); parent.makeFirstResponder(previousResponder) }
            previousResponder = nil
            if updateBinding { dismissBinding() }
            guard panel.isVisible, let layer = host?.view.layer else {
                finishClose(restoreFocus: false, parent: nil)
                return
            }

            let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            let duration: CFTimeInterval = 0.09
            let timing = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
            let currentOpacity = layer.presentation()?.opacity ?? layer.opacity
            let currentTransform = layer.presentation()?.transform ?? layer.transform

            CATransaction.begin()
            CATransaction.setCompletionBlock { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.transitionID == currentID else { return }
                    self.finishClose(restoreFocus: false, parent: nil)
                }
            }
            layer.removeAnimation(forKey: "popupTransition")
            if reduceMotion {
                let fade = CABasicAnimation(keyPath: "opacity")
                fade.fromValue = currentOpacity
                fade.toValue = Float(0)
                fade.duration = duration
                fade.timingFunction = timing
                layer.opacity = 0
                layer.add(fade, forKey: "popupTransition")
            } else {
                let endTransform = transitionTransform(for: layer, scale: 0.97, shift: 3)
                let fade = CABasicAnimation(keyPath: "opacity")
                fade.fromValue = currentOpacity
                fade.toValue = Float(0)

                let transform = CABasicAnimation(keyPath: "transform")
                transform.fromValue = currentTransform
                transform.toValue = endTransform

                let group = CAAnimationGroup()
                group.animations = [fade, transform]
                group.duration = duration
                group.timingFunction = timing
                layer.opacity = 0
                layer.transform = endTransform
                layer.add(group, forKey: "popupTransition")
            }
            CATransaction.commit()
        }

        private func animateOpen(view: NSView, fromCurrent: Bool) {
            view.wantsLayer = true
            guard let layer = view.layer else { return }
            let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            let startOpacity: Float = fromCurrent ? (layer.presentation()?.opacity ?? layer.opacity) : 0
            let startTransform: CATransform3D = fromCurrent
                ? (layer.presentation()?.transform ?? layer.transform)
                : transitionTransform(for: layer, scale: 0.96, shift: 4)

            layer.removeAnimation(forKey: "popupTransition")
            layer.opacity = 1
            layer.transform = CATransform3DIdentity

            if reduceMotion {
                let fade = CABasicAnimation(keyPath: "opacity")
                fade.fromValue = startOpacity
                fade.toValue = Float(1)
                fade.duration = 0.09
                fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
                fade.fillMode = .backwards
                layer.add(fade, forKey: "popupTransition")
                return
            }

            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = startOpacity
            fade.toValue = Float(1)

            let transform = CABasicAnimation(keyPath: "transform")
            transform.fromValue = startTransform
            transform.toValue = CATransform3DIdentity

            let group = CAAnimationGroup()
            group.animations = [fade, transform]
            group.duration = 0.14
            group.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1)
            group.fillMode = .backwards
            layer.add(group, forKey: "popupTransition")
        }

        private func transitionTransform(for layer: CALayer, scale: CGFloat, shift: CGFloat) -> CATransform3D {
            let w = layer.bounds.width
            let h = layer.bounds.height
            let ax = layer.anchorPoint.x * w
            let ay = layer.anchorPoint.y * h
            let flipped = layer.isGeometryFlipped
            let minX = min(inset, w / 2)
            let maxX = max(w - inset, w / 2)
            let px = min(max(anchorPivotX ?? (w / 2), minX), maxX)
            let minY = min(inset, h / 2)
            let maxY = max(h - inset, h / 2)
            // When placed above the anchor, emerge from the bottom edge and rise into place;
            // when placed below, emerge from the top edge and drop into place.
            let py: CGFloat
            let offsetY: CGFloat
            switch resolvedEdge {
            case .above:
                py = flipped ? maxY : minY
                offsetY = flipped ? shift : -shift
            case .below:
                py = flipped ? minY : maxY
                offsetY = flipped ? -shift : shift
            }
            let dx = px - ax
            let dy = py - ay
            let toOrigin = CATransform3DMakeTranslation(-dx, -dy, 0)
            let scaled = CATransform3DMakeScale(scale, scale, 1)
            let back = CATransform3DMakeTranslation(dx, dy + offsetY, 0)
            return CATransform3DConcat(CATransform3DConcat(toOrigin, scaled), back)
        }

        private func teardownMonitors() {
            if let localMonitor { NSEvent.removeMonitor(localMonitor) }
            if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
            localMonitor = nil
            globalMonitor = nil
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            trackingMenus = 0
        }

        private func finishClose(restoreFocus: Bool, parent: NSWindow?) {
            if let panel {
                panel.parent?.removeChildWindow(panel)
                panel.orderOut(nil)
            }
            panel = nil
            host = nil
            content = nil
            isClosing = false
            if restoreFocus, let parent { parent.makeKeyAndOrderFront(nil); parent.makeFirstResponder(previousResponder) }
            previousResponder = nil
        }

        private func monitor(_ parent: NSWindow) {
            teardownMonitors()
            localMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]) { [weak self] event in
                guard let self, let panel = self.panel else { return event }
                // AppKit menus have their own tracking windows and consume their own Escape key.
                if self.trackingMenus > 0 { return event }
                if event.type == .keyDown {
                    if event.window === panel, event.keyCode == 53 { self.close(restoreFocus: true); return nil }
                } else if event.window !== panel, event.window === parent || event.window?.isKeyWindow == true {
                    if event.window === parent, let anchor = self.anchor,
                       anchor.bounds.contains(anchor.convert(event.locationInWindow, from: nil)) { return event }
                    self.close()
                }
                return event
            }
            globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in self?.close() }
            let center = NotificationCenter.default
            observers.append(center.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.trackingMenus += 1 }
            })
            observers.append(center.addObserver(forName: NSMenu.didEndTrackingNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.trackingMenus = max(0, self.trackingMenus - 1)
                }
            })
            for name in [NSWindow.didMoveNotification, NSWindow.didResizeNotification] {
                observers.append(center.addObserver(forName: name, object: parent, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.position() } })
            }
            observers.append(center.addObserver(forName: NSWindow.willCloseNotification, object: parent, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.close(animated: false) } })
            observers.append(center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.close() } })
        }
    }
}

private final class MenuPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}
