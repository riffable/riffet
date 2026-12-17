import AppKit
import QuartzCore
import SwiftUI

/// Layer-backed AppKit canvas for Phone Screen frames: paints decoded `CGImage` frames without
/// Core Animation crossfade flicker and maps pointer taps, long presses, drags and navigation keys
/// back onto Android's 0...999 normalized touch grid.
struct PhoneScreenCanvas: NSViewRepresentable {
    let image: CGImage?
    let frameSize: CGSize
    let borderColor: NSColor
    let backdropColor: NSColor
    let onTap: (PhoneNormPoint) -> Void
    let onDrag: ([PhoneNormPoint], Int) -> Void
    let onKey: (Int) -> Void
    let onViewport: (CGSize, CGFloat) -> Void

    func makeNSView(context: Context) -> PhoneScreenCanvasView {
        PhoneScreenCanvasView()
    }

    func updateNSView(_ view: PhoneScreenCanvasView, context: Context) {
        view.onTap = onTap
        view.onDrag = onDrag
        view.onKey = onKey
        view.onViewport = onViewport
        view.frameSize = frameSize
        view.applyColors(border: borderColor, backdrop: backdropColor)
        if view.image !== image {
            view.image = image
        }
    }
}

final class PhoneScreenCanvasView: NSView {
    var onTap: ((PhoneNormPoint) -> Void)?
    var onDrag: (([PhoneNormPoint], Int) -> Void)?
    var onKey: ((Int) -> Void)?
    var onViewport: ((CGSize, CGFloat) -> Void)?

    var frameSize: CGSize = .zero {
        didSet {
            if frameSize != oldValue { layoutFrameLayer() }
        }
    }

    var image: CGImage? {
        didSet {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            frameLayer.contents = image
            frameLayer.isHidden = image == nil
            CATransaction.commit()
            layoutFrameLayer()
        }
    }

    private let frameLayer = CALayer()
    private var lastReportedBounds: CGSize = .zero
    private var activeGesture: GestureState?

    private struct GestureState {
        let start: PhoneNormPoint
        var last: PhoneNormPoint
        var points: [PhoneNormPoint]
        let startedAt: TimeInterval
        var moved: Bool
    }

    private static let tapSlop: Double = 8
    private static let minPointDistance: Double = 4
    private static let longPressThresholdMs = 450

    /// Hardware/navigation keys routed directly when the canvas holds focus.
    private static let keyCodeMap: [UInt16: Int] = [
        53: PhoneScreenKeyCode.back,      // Escape
        36: PhoneScreenKeyCode.enter,     // Return
        76: PhoneScreenKeyCode.enter,     // Keypad Enter
        51: PhoneScreenKeyCode.backspace, // Delete
        126: PhoneScreenKeyCode.dpadUp,
        125: PhoneScreenKeyCode.dpadDown,
        123: PhoneScreenKeyCode.dpadLeft,
        124: PhoneScreenKeyCode.dpadRight,
    ]

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .never

        frameLayer.contentsGravity = .resizeAspect
        frameLayer.masksToBounds = true
        frameLayer.cornerRadius = Radius.card
        frameLayer.cornerCurve = .continuous
        frameLayer.borderWidth = 1
        frameLayer.isHidden = true
        layer?.addSublayer(frameLayer)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    func applyColors(border: NSColor, backdrop: NSColor) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frameLayer.borderColor = border.cgColor
        frameLayer.backgroundColor = backdrop.cgColor
        CATransaction.commit()
    }

    override func layout() {
        super.layout()
        layoutFrameLayer()
        if bounds.size != lastReportedBounds, bounds.width > 0, bounds.height > 0 {
            lastReportedBounds = bounds.size
            let scale = window?.backingScaleFactor ?? 2.0
            onViewport?(bounds.size, scale)
        }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        frameLayer.contentsScale = window?.backingScaleFactor ?? 2.0
        if bounds.width > 0, bounds.height > 0 {
            onViewport?(bounds.size, window?.backingScaleFactor ?? 2.0)
        }
    }

    /// Exact aspect-fit rectangle of the current phone frame inside `bounds`.
    private func fittedFrameRect() -> CGRect {
        let natural: CGSize
        if frameSize.width > 0, frameSize.height > 0 {
            natural = frameSize
        } else if let image, image.width > 0, image.height > 0 {
            natural = CGSize(width: image.width, height: image.height)
        } else {
            return .zero
        }
        guard bounds.width > 0, bounds.height > 0 else { return .zero }
        let scale = min(bounds.width / natural.width, bounds.height / natural.height)
        let width = (natural.width * scale).rounded()
        let height = (natural.height * scale).rounded()
        let originX = ((bounds.width - width) / 2).rounded()
        let originY = ((bounds.height - height) / 2).rounded()
        return CGRect(x: originX, y: originY, width: width, height: height)
    }

    private func layoutFrameLayer() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frameLayer.frame = fittedFrameRect()
        CATransaction.commit()
    }

    private func normalizedPoint(for event: NSEvent, clampOutside: Bool = false) -> PhoneNormPoint? {
        let rect = frameLayer.frame
        guard rect.width > 0, rect.height > 0 else { return nil }
        let location = convert(event.locationInWindow, from: nil)
        if !clampOutside, !rect.insetBy(dx: -2, dy: -2).contains(location) { return nil }
        let unitX = min(1, max(0, (location.x - rect.minX) / rect.width))
        let unitY = min(1, max(0, (location.y - rect.minY) / rect.height))
        return PhoneNormPoint(unitX: unitX, unitY: unitY)
    }

    // MARK: Pointer gestures

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        guard let point = normalizedPoint(for: event) else { return }
        activeGesture = GestureState(
            start: point,
            last: point,
            points: [point],
            startedAt: ProcessInfo.processInfo.systemUptime,
            moved: false
        )
    }

    override func mouseDragged(with event: NSEvent) {
        guard var gesture = activeGesture,
              let point = normalizedPoint(for: event, clampOutside: true) else { return }
        if gesture.start.distance(to: point) > Self.tapSlop {
            gesture.moved = true
        }
        if gesture.last.distance(to: point) >= Self.minPointDistance {
            gesture.points.append(point)
            gesture.last = point
        }
        activeGesture = gesture
    }

    override func mouseUp(with event: NSEvent) {
        guard let gesture = activeGesture else { return }
        activeGesture = nil
        let end = normalizedPoint(for: event, clampOutside: true) ?? gesture.last
        let elapsedMs = max(1, Int(((ProcessInfo.processInfo.systemUptime - gesture.startedAt) * 1000).rounded()))

        if !gesture.moved {
            if elapsedMs >= Self.longPressThresholdMs {
                // Android daemon treats a 2-point stationary drag with duration as a long press.
                onDrag?([gesture.start, gesture.start], elapsedMs)
            } else {
                onTap?(gesture.start)
            }
            return
        }

        var points = gesture.points
        if points.last != end { points.append(end) }
        if points.count < 2 { points.append(end) }
        onDrag?(points, elapsedMs)
    }

    override func rightMouseDown(with event: NSEvent) {
        // Suppress context menu on the live screen surface, matching Web's canvas behavior.
    }

    // MARK: Keyboard navigation

    override func keyDown(with event: NSEvent) {
        if let code = Self.keyCodeMap[event.keyCode] {
            onKey?(code)
        } else {
            super.keyDown(with: event)
        }
    }
}
