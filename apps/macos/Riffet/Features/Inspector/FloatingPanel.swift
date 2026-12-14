import SwiftUI

/// Where the side panel floats, and what it keeps of its place.
enum InspectorFloat {
    static let frameKey = "riffet.inspector-float-frame"
    static let inset: CGFloat = 8
    static let snap: CGFloat = 16
    static let minimum = CGSize(width: 320, height: 240)
    /// A panel can leave the window on the left, right and bottom, like a desktop window, as long as
    /// this much stays in it to grab: a stretch of the header. The top never leaves; the header is the handle.
    static let keep = CGSize(width: 120, height: 48)
    /// How far a press on a tab or a button of the header travels before it moves the panel instead.
    static let dragThreshold: CGFloat = 4
}

/// The conversation's area in the window's coordinates, where a floating panel rests. Written by the
/// workbench as the area moves; only the floating panel reads it, so a sliding sidebar or a resized
/// window lays nothing else out again.
@Observable @MainActor
final class FloatArea {
    nonisolated static let space = "riffet.float-window"
    var container: CGRect = .zero
}

/// The window and the area in it a floating panel rests in.
struct FloatBox {
    /// The conversation's area, in the window's coordinates.
    let container: CGRect
    let window: CGSize

    private var inset: CGFloat { InspectorFloat.inset }

    /// Moves a rectangle, keeping its header within reach; near an edge of the area or the window it snaps to its inset.
    func moved(_ start: CGRect, by translation: CGSize) -> CGRect {
        let keep = InspectorFloat.keep
        let x = Self.move(
            start.minX, start.width, translation.width,
            near: [container.minX + inset, inset], far: [container.maxX - inset, window.width - inset],
            lowest: keep.width - start.width, highest: window.width - keep.width
        )
        let y = Self.move(
            start.minY, start.height, translation.height,
            near: [container.minY + inset, inset], far: [container.maxY - inset, window.height - inset],
            lowest: 0, highest: window.height - keep.height
        )
        return CGRect(x: x, y: y, width: start.width, height: start.height)
    }

    /// Drags the given edges of a rectangle within the window; the others stay put.
    func resized(_ start: CGRect, edges: Edge.Set, by translation: CGSize) -> CGRect {
        let (x, width) = Self.stretch(
            start.minX, start.width, translation.width, near: edges.contains(.leading), far: edges.contains(.trailing),
            nearTargets: [container.minX + inset, inset], farTargets: [container.maxX - inset, window.width - inset],
            window: window.width, minimum: InspectorFloat.minimum.width
        )
        let (y, height) = Self.stretch(
            start.minY, start.height, translation.height, near: edges.contains(.top), far: edges.contains(.bottom),
            nearTargets: [container.minY + inset, inset], farTargets: [container.maxY - inset, window.height - inset],
            window: window.height, minimum: InspectorFloat.minimum.height
        )
        return CGRect(x: x, y: y, width: width, height: height)
    }

    /// The sizes a panel can take on one axis of a window this long.
    static func lengths(window: CGFloat, minimum: CGFloat) -> ClosedRange<CGFloat> {
        let largest = max(window - InspectorFloat.inset * 2, 0)
        return min(minimum, largest)...largest
    }

    /// The target within snapping distance of `value`, the nearest first; the area's edge wins a tie.
    private static func snapped(_ value: CGFloat, to targets: [CGFloat]) -> CGFloat? {
        targets.filter { abs(value - $0) <= InspectorFloat.snap }.min { abs(value - $0) < abs(value - $1) }
    }

    private static func move(_ start: CGFloat, _ length: CGFloat, _ delta: CGFloat, near: [CGFloat], far: [CGFloat], lowest: CGFloat, highest: CGFloat) -> CGFloat {
        let at = min(max(start + delta, lowest), max(lowest, highest)).rounded()
        let low = snapped(at, to: near), high = snapped(at + length, to: far)
        if let low, high == nil || abs(at - low) <= abs(at + length - high!) { return low }
        if let high { return high - length }
        return at
    }

    private static func stretch(_ start: CGFloat, _ length: CGFloat, _ delta: CGFloat, near: Bool, far: Bool, nearTargets: [CGFloat], farTargets: [CGFloat], window: CGFloat, minimum: CGFloat) -> (CGFloat, CGFloat) {
        let sizes = lengths(window: window, minimum: minimum)
        var a = start, b = start + length
        if near { a = max(min(max(start + delta, 0), b - sizes.lowerBound), b - sizes.upperBound).rounded() }
        if far { b = min(max(start + length + delta, a + sizes.lowerBound), window, a + sizes.upperBound).rounded() }
        if near, let to = snapped(a, to: nearTargets) { a = min(to, b - sizes.lowerBound) }
        if far, let to = snapped(b, to: farTargets) { b = max(to, a + sizes.lowerBound) }
        return (a, b - a)
    }
}

/// The floating panel's place: the last rectangle, from the area's corner, and which edges it rests
/// against. An attached edge keeps its inset when the area or the window changes size; attached on both
/// sides of an axis, the panel spans between them. A free panel is only kept within reach.
struct FloatFrame: Codable, Equatable {
    /// The area's edge, or the window's.
    enum Attachment: String, Codable { case area, window }

    var x: CGFloat
    var y: CGFloat
    var width: CGFloat
    /// 0 until the reader sizes it: most of the area's height.
    var height: CGFloat
    var left: Attachment?
    var right: Attachment?
    var top: Attachment?
    var bottom: Attachment?

    static func initial(width: CGFloat) -> FloatFrame {
        FloatFrame(x: 0, y: 0, width: width, height: 0, right: .area, top: .area)
    }

    /// The rectangle in the window.
    func resolved(in box: FloatBox) -> CGRect {
        let area = box.container, keep = InspectorFloat.keep, minimum = InspectorFloat.minimum
        let (left, width) = Self.axis(
            at: area.minX + x, length: width, near: self.left, far: right,
            area: area.minX...area.maxX, window: box.window.width, minimum: minimum.width,
            reach: { keep.width - $0 }, end: box.window.width - keep.width
        )
        let (upper, height) = Self.axis(
            at: area.minY + y, length: height > 0 ? height : area.height * 0.7, near: top, far: bottom,
            area: area.minY...area.maxY, window: box.window.height, minimum: minimum.height,
            reach: { _ in 0 }, end: box.window.height - keep.height
        )
        return CGRect(x: left, y: upper, width: width, height: height)
    }

    /// One axis: an attached edge sits at its inset; a free one stays between `reach(length)` and `end`.
    private static func axis(at position: CGFloat, length: CGFloat, near: Attachment?, far: Attachment?, area: ClosedRange<CGFloat>, window: CGFloat, minimum: CGFloat, reach: (CGFloat) -> CGFloat, end: CGFloat) -> (CGFloat, CGFloat) {
        let inset = InspectorFloat.inset
        let sizes = FloatBox.lengths(window: window, minimum: minimum)
        let low = near.map { $0 == .window ? inset : area.lowerBound + inset }
        let high = far.map { $0 == .window ? window - inset : area.upperBound - inset }
        if let low, let high { return (low, max(high - low, sizes.lowerBound)) }
        let size = min(max(length, sizes.lowerBound), sizes.upperBound)
        if let low { return (low, size) }
        if let high { return (high - size, size) }
        let lowest = reach(size)
        return (min(max(position, lowest), max(lowest, end)), size)
    }

    /// The frame of a rectangle just placed: an edge at an inset is attached there, the area's first.
    init(_ rect: CGRect, in box: FloatBox) {
        let area = box.container, inset = InspectorFloat.inset
        func at(_ value: CGFloat, _ area: CGFloat, _ window: CGFloat) -> Attachment? {
            abs(value - area) < 0.5 ? .area : abs(value - window) < 0.5 ? .window : nil
        }
        self.init(x: rect.minX - area.minX, y: rect.minY - area.minY, width: rect.width, height: rect.height)
        left = at(rect.minX, area.minX + inset, inset)
        right = at(rect.maxX, area.maxX - inset, box.window.width - inset)
        top = at(rect.minY, area.minY + inset, inset)
        bottom = at(rect.maxY, area.maxY - inset, box.window.height - inset)
    }

    init(x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, left: Attachment? = nil, right: Attachment? = nil, top: Attachment? = nil, bottom: Attachment? = nil) {
        self.x = x; self.y = y; self.width = width; self.height = height
        self.left = left; self.right = right; self.top = top; self.bottom = bottom
    }
}

/// The side panel drawn over the window: it rests in the conversation's area and can be dragged by its
/// header anywhere in the window, over the sidebar too, and partly out of it; resized from every edge and
/// corner; snapping to the area's edges and the window's. Only the panel's frame changes while the
/// pointer moves; nothing under it is laid out again.
struct FloatingPanel<Content: View>: View {
    let area: FloatArea
    let defaultWidth: CGFloat
    @ViewBuilder let content: Content
    @AppStorage(InspectorFloat.frameKey) private var stored = ""
    /// The rectangle while a gesture runs, in the window.
    @State private var live: CGRect?
    /// The rectangle when the current gesture began.
    @State private var origin: CGRect?

    private var storedFrame: FloatFrame {
        (try? JSONDecoder().decode(FloatFrame.self, from: Data(stored.utf8))) ?? .initial(width: defaultWidth)
    }

    var body: some View {
        GeometryReader { geometry in
            let box = FloatBox(container: area.container, window: geometry.size)
            // Not measured yet: nothing to rest in.
            if !box.container.isEmpty {
                let rect = live ?? storedFrame.resolved(in: box)
                content
                    .environment(\.panelDrag, { translation, ended in
                        change(box, ended: ended) { box.moved($0, by: translation) }
                    })
                    .frame(width: rect.width, height: rect.height)
                    .floatingSurface(cornerRadius: Radius.floating)
                    .overlay { resizeZones(box) }
                    .offset(x: rect.minX, y: rect.minY)
            }
        }
    }

    /// Applies one step of a drag or resize to the rectangle the gesture began with.
    private func change(_ box: FloatBox, ended: Bool, _ step: (CGRect) -> CGRect) {
        let start = origin ?? live ?? storedFrame.resolved(in: box)
        origin = start
        let next = step(start)
        if ended {
            if let data = try? JSONEncoder().encode(FloatFrame(next, in: box)) { stored = String(decoding: data, as: UTF8.self) }
            live = nil
            origin = nil
        } else {
            live = next
        }
    }

    // MARK: Resize zones

    private func resizeZones(_ box: FloatBox) -> some View {
        let edge: CGFloat = 6, corner: CGFloat = 14
        return ZStack {
            zone([.leading], .leading, box).frame(width: edge).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            zone([.trailing], .trailing, box).frame(width: edge).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
            zone([.top], .top, box).frame(height: edge).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            zone([.bottom], .bottom, box).frame(height: edge).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            zone([.top, .leading], .topLeading, box).frame(width: corner, height: corner).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            zone([.top, .trailing], .topTrailing, box).frame(width: corner, height: corner).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
            zone([.bottom, .leading], .bottomLeading, box).frame(width: corner, height: corner).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
            zone([.bottom, .trailing], .bottomTrailing, box).frame(width: corner, height: corner).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
        }
    }

    private func zone(_ edges: Edge.Set, _ position: FrameResizePosition, _ box: FloatBox) -> some View {
        Color.clear
            .contentShape(Rectangle())
            .pointerStyle(.frameResize(position: position))
            .gesture(
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .onChanged { value in change(box, ended: false) { box.resized($0, edges: edges, by: value.translation) } }
                    .onEnded { value in change(box, ended: true) { box.resized($0, edges: edges, by: value.translation) } }
            )
    }
}

// MARK: Header

/// Set by the floating panel: moves it by a drag's translation, and settles it when the drag ends.
typealias PanelDrag = (CGSize, Bool) -> Void

extension EnvironmentValues {
    @Entry var panelDrag: PanelDrag?
}

private struct PanelDragHandle: ViewModifier {
    @Environment(\.panelDrag) private var drag

    func body(content: Content) -> some View {
        if let drag {
            // A panel mostly out of the window may show little more than a tab or a button, so a press
            // on them that travels moves the panel too, and their click is dropped; one that stays is
            // still a click.
            content
                .contentShape(Rectangle())
                .highPriorityGesture(
                    DragGesture(minimumDistance: InspectorFloat.dragThreshold, coordinateSpace: .global)
                        .onChanged { drag($0.translation, false) }
                        .onEnded { drag($0.translation, true) }
                )
        } else {
            content
        }
    }
}

extension View {
    /// Lets the floating panel be dragged by this bar; nothing in a docked panel.
    func panelDragHandle() -> some View { modifier(PanelDragHandle()) }
}
