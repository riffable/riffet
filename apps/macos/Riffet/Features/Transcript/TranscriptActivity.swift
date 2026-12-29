import AppKit
import QuartzCore

/// Moves a bright band across [layer] by masking it: the content reads dimmer except under the band.
@MainActor
func applyShimmer(_ layer: CALayer?, on: Bool, diagonal: Bool = false) {
    guard let layer else { return }
    if !on || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
        layer.mask = nil
        return
    }
    let frame = layer.bounds.insetBy(dx: -layer.bounds.width, dy: diagonal ? -layer.bounds.height : 0)
    // AppKit can keep the mask but discard its animations when a row leaves the table.
    if let mask = layer.mask, mask.animation(forKey: "shimmer") != nil {
        mask.frame = frame
        return
    }
    let mask = CAGradientLayer()
    mask.startPoint = CGPoint(x: 0, y: diagonal ? 0 : 0.5)
    mask.endPoint = CGPoint(x: 1, y: diagonal ? 1 : 0.5)
    mask.frame = frame
    let dim = NSColor.black.withAlphaComponent(diagonal ? 0.4 : 0.55).cgColor
    let bright = NSColor.black.cgColor
    let animation = CABasicAnimation(keyPath: "locations")
    if diagonal {
        // A broad crest illuminates adjacent diagonals. The longer trailing edge fades out
        // before the next sweep, matching TurnProcess on the web.
        mask.colors = [dim, bright, bright, dim]
        let stops = [0.365, 0.475, 0.515, 0.6]
        mask.locations = stops.map { NSNumber(value: $0) }
        animation.fromValue = stops.map { $0 - 0.25 }
        animation.toValue = stops.map { $0 + 0.25 }
    } else {
        mask.colors = [dim, dim, bright, dim, dim]
        mask.locations = [0, 0.4, 0.5, 0.6, 1]
        animation.fromValue = [0, 0.0, 0.1, 0.2, 1]
        animation.toValue = [0, 0.8, 0.9, 1.0, 1]
    }
    animation.duration = 1.6
    // motion-loop: in-progress shimmer, skipped under Reduce Motion
    animation.repeatCount = .infinity
    layer.mask = mask
    mask.add(animation, forKey: "shimmer")
}

/// The process header's mark shares the tool icon column. Its nine dots are drawn once;
/// a single Core Animation mask passes over them while the process runs.
final class ProcessMark: FragmentView {
    var running = false {
        didSet { if running != oldValue { updateActivity() } }
    }

    private var active: Bool { running && window != nil && !isHiddenOrHasHiddenAncestor }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        updateActivity()
    }

    override func viewDidHide() {
        super.viewDidHide()
        updateActivity()
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        updateActivity()
    }

    private func updateActivity() {
        let center = NSWorkspace.shared.notificationCenter
        let name = NSWorkspace.accessibilityDisplayOptionsDidChangeNotification
        center.removeObserver(self, name: name, object: nil)
        if active {
            center.addObserver(self, selector: #selector(refresh(_:)), name: name, object: nil)
        }
        refresh()
    }

    @objc private func refresh(_ notification: Notification? = nil) {
        applyShimmer(layer, on: active, diagonal: true)
        needsDisplay = true
    }

    override func layout() {
        super.layout()
        if running { refresh() }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let style = host?.style else { return }
        style.color(layer?.mask == nil ? \.fg4 : \.fg3).setFill()
        for y in -1...1 {
            for x in -1...1 {
                let radius: CGFloat = [1.8, 1.35, 0.85][abs(x) + abs(y)]
                let cx = bounds.midX + CGFloat(x) * 5
                let cy = bounds.midY + CGFloat(y) * 5
                NSBezierPath(ovalIn: CGRect(x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2)).fill()
            }
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}
