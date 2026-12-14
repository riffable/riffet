import AppKit

/// The AppKit view behind a SwiftUI control, for code that needs its window or screen rectangle: where
/// a menu opens, where an image preview grows from, whether a pane is on screen.
///
/// A representable cannot keep this in one weak reference that each `makeNSView` and `updateNSView`
/// overwrites. While SwiftUI rebuilds a subtree it can hold two copies of the same representable, with
/// the same state, and update them in either order; when the copy that wrote last is the one it then
/// removes, the reference goes nil and the control does nothing when clicked. The slot keeps every copy
/// weakly and answers with the newest one still in a window, preferring one that is not hidden; with
/// none in a window, the newest that still exists (the one a disappearing row hides its card for).
@MainActor
final class ViewSlot {
    private struct Entry {
        weak var view: NSView?
    }

    private var entries: [Entry] = []

    nonisolated init() {}

    /// From `makeNSView` and `updateNSView`.
    func attach(_ view: NSView) {
        entries.removeAll { $0.view == nil || $0.view === view }
        entries.append(Entry(view: view))
    }

    var view: NSView? {
        let alive = entries.compactMap(\.view)
        let placed = alive.filter { $0.window != nil }
        return placed.last { !$0.isHiddenOrHasHiddenAncestor } ?? placed.last ?? alive.last
    }
}
