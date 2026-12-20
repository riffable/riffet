import AppKit
import SwiftUI

/// Hit-test boundary for floating detail panels expanded above the measured composer dock.
@MainActor
final class DockOverlayBoundary {
    let panel = ViewSlot()
    let workflowTrigger = ViewSlot()
    let roomTrigger = ViewSlot()

    func contains(windowPoint: NSPoint, in window: NSWindow) -> Bool {
        for slot in [panel, workflowTrigger, roomTrigger] {
            guard let view = slot.view, view.window === window, !view.isHiddenOrHasHiddenAncestor else { continue }
            let local = view.convert(windowPoint, from: nil)
            if view.bounds.contains(local) { return true }
        }
        return false
    }
}

/// Dismisses an expanded floating dock panel on outside clicks or Escape without stealing pointer hits.
struct DockOverlayDismissMonitor: NSViewRepresentable {
    let boundary: DockOverlayBoundary
    let onDismiss: () -> Void

    func makeNSView(context: Context) -> Anchor {
        let view = Anchor(boundary: boundary, onDismiss: onDismiss)
        view.start()
        return view
    }

    func updateNSView(_ view: Anchor, context: Context) {
        view.boundary = boundary
        view.onDismiss = onDismiss
    }

    static func dismantleNSView(_ view: Anchor, coordinator: ()) { view.stop() }

    final class Anchor: NSView {
        var boundary: DockOverlayBoundary
        var onDismiss: () -> Void
        private var monitor: Any?

        init(boundary: DockOverlayBoundary, onDismiss: @escaping () -> Void) {
            self.boundary = boundary
            self.onDismiss = onDismiss
            super.init(frame: .zero)
        }

        required init?(coder: NSCoder) { fatalError() }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        deinit {
            if let monitor { NSEvent.removeMonitor(monitor) }
        }

        func start() {
            guard monitor == nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown]) { [weak self] event in
                guard let self, let window = self.window, event.window === window, window.attachedSheet == nil else {
                    return event
                }
                if event.type == .keyDown {
                    if event.keyCode == 53 {
                        self.onDismiss()
                        return nil
                    }
                    return event
                }
                if !self.boundary.contains(windowPoint: event.locationInWindow, in: window) {
                    self.onDismiss()
                }
                return event
            }
        }

        func stop() {
            if let monitor {
                NSEvent.removeMonitor(monitor)
                self.monitor = nil
            }
        }
    }
}
