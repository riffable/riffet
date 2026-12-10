import SwiftUI
import UIKit

/// An open arc that turns: a running row's spinner. On the 14-unit grid of `TaskStatusIcon` (r 5.5, stroke 1.25)
/// unless `lineWidth` is given. The turn is a Core Animation rotation on the render server at one constant speed:
/// a SwiftUI `repeatForever` restarts whenever the row redraws under another transaction, and each restart read as a
/// burst that slowed down. It turns only while in a window with the app active, and stands still under Reduce Motion
/// (ios-performance.md §2.7).
struct TurningArc: View {
    let color: Color
    var lineWidth: CGFloat?
    /// The share of the circle the arc covers.
    var sweep: Double = 0.7
    /// The arc grows from its middle and shrinks back once a turn (`breath`), so it never reads as a fixed ring; `sweep`
    /// is then ignored. A running session's ring round its mark (Android `RiffetBreathingRing`).
    var breathing = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        TurningArcLayer(color: UIColor(color), lineWidth: lineWidth, sweep: sweep, breathing: breathing, turning: scenePhase == .active && !reduceMotion)
            .accessibilityHidden(true)
    }
}

private struct TurningArcLayer: UIViewRepresentable {
    let color: UIColor
    let lineWidth: CGFloat?
    let sweep: Double
    let breathing: Bool
    let turning: Bool

    func makeUIView(context: Context) -> ArcView { ArcView() }
    func updateUIView(_ view: ArcView, context: Context) {
        view.configure(color: color, lineWidth: lineWidth, sweep: breathing ? nil : sweep, turning: turning)
    }

    final class ArcView: UIView {
        private let arc = CAShapeLayer()
        private var lineWidth: CGFloat?
        /// Nil: the arc breathes.
        private var sweep: Double? = 0.7
        private var turning = false
        /// One turn, as before (`RiffetMotion` has no loop period).
        private static let period: CFTimeInterval = 1.05
        private static let key = "turn"
        private static let breathKey = "breath"
        /// The breathing arc at its shortest and longest, as shares of the circle (Android `BREATH_MIN`, `BREATH_MAX`).
        private static let breath: ClosedRange<Double> = 0.12...0.72

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            backgroundColor = .clear
            arc.fillColor = nil
            arc.lineCap = .round
            layer.addSublayer(arc)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        func configure(color: UIColor, lineWidth: CGFloat?, sweep: Double?, turning: Bool) {
            arc.strokeColor = color.resolvedColor(with: traitCollection).cgColor
            let reshaped = lineWidth != self.lineWidth || sweep != self.sweep
            self.lineWidth = lineWidth
            self.sweep = sweep
            if reshaped { setNeedsLayout() }
            if turning != self.turning || reshaped { self.turning = turning; updateTurn() }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            let side = min(bounds.width, bounds.height)
            guard side > 0 else { return }
            let width = lineWidth ?? 1.25 * side / 14
            let inset = lineWidth == nil ? 1.5 * side / 14 : width / 2
            let radius = side / 2 - inset
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            arc.frame = CGRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2, width: side, height: side)
            arc.lineWidth = width
            // From twelve o'clock, clockwise, as the SwiftUI arc it replaces. A breathing arc strokes part of the whole
            // circle, centred at half way round; at rest, its longest.
            arc.path = UIBezierPath(arcCenter: CGPoint(x: side / 2, y: side / 2), radius: radius,
                                    startAngle: -.pi / 2, endAngle: -.pi / 2 + 2 * .pi * (sweep ?? 1), clockwise: true).cgPath
            arc.strokeStart = sweep == nil ? 0.5 - Self.breath.upperBound / 2 : 0
            arc.strokeEnd = sweep == nil ? 0.5 + Self.breath.upperBound / 2 : 1
            CATransaction.commit()
        }

        // A layer's animations are dropped when it leaves the window; put the turn back when it returns.
        override func didMoveToWindow() {
            super.didMoveToWindow()
            updateTurn()
        }

        private func updateTurn() {
            arc.removeAnimation(forKey: Self.key)
            arc.removeAnimation(forKey: Self.breathKey)
            guard turning, window != nil else { return }
            let turn = CABasicAnimation(keyPath: "transform.rotation.z")
            turn.fromValue = 0
            turn.toValue = 2 * Double.pi
            turn.duration = Self.period
            // motion-loop: a running row's spinner, gated on being in a window, the app being active and Reduce Motion
            turn.repeatCount = .infinity
            turn.timingFunction = CAMediaTimingFunction(name: .linear)
            turn.isRemovedOnCompletion = false
            arc.add(turn, forKey: Self.key)
            guard sweep == nil else { return }
            // Shortest as each turn starts, longest half way, eased at both ends; the turn and the breath share one
            // clock, as on Android.
            let start = CABasicAnimation(keyPath: "strokeStart")
            start.fromValue = 0.5 - Self.breath.lowerBound / 2
            start.toValue = 0.5 - Self.breath.upperBound / 2
            let end = CABasicAnimation(keyPath: "strokeEnd")
            end.fromValue = 0.5 + Self.breath.lowerBound / 2
            end.toValue = 0.5 + Self.breath.upperBound / 2
            let breath = CAAnimationGroup()
            breath.animations = [start, end]
            breath.duration = Self.period / 2
            breath.autoreverses = true
            breath.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            // motion-loop: the breathing ring, gated with the turn above
            breath.repeatCount = .infinity
            breath.isRemovedOnCompletion = false
            arc.add(breath, forKey: Self.breathKey)
        }
    }
}

/// The accent arc beside a running row in the iPad sidebar.
struct RunningArc: View {
    let color: Color
    var body: some View { TurningArc(color: color, lineWidth: 2, sweep: 80.0 / 360) }
}
