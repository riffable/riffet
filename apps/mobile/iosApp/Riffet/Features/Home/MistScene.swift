import SwiftUI
import UIKit

/*
 * 雾面 (docs/design/system/mobile.md §9.13): four soft lights of the theme's accent round the new-session page's
 * edges, none behind the mark. Android draws the same field in `ui/home/MistScenery.kt`.
 *
 * Each light is rendered once per theme, mode and recipe into a bitmap: a Gaussian-blurred disc computed in floating
 * point and quantised with random rounding, so the long shallow fall shows neither 8-bit bands nor rings. The bitmap is
 * a plain layer's contents, one point per pixel with nearest filtering so the dither survives scaling. A display link
 * then changes only the layers' position, transform and opacity: no SwiftUI body runs per frame, nothing is drawn
 * again, and nothing is blurred. The link stops while the page is out of sight, in the background and under
 * reduced motion.
 *
 * Dark mode adds the lights up (screen) on Android. The page under them is one flat colour, so each light here is
 * the screened colour `bg + c·(1 − bg)` laid over at the same alpha, which equals screen exactly wherever lights do
 * not overlap; where two overlap at their faint edges the difference is below a step.
 */

/// The keyboard's travel, the one driver of the new-session page's fold. Read from the keyboard's own notifications;
/// SwiftUI updates ride the keyboard's spring, the lights the keyboard's UIKit curve.
@MainActor @Observable
final class KeyboardTravel {
    /// How far the keyboard covers the screen from the bottom, in points; 0 when it is down or floating.
    private(set) var height: CGFloat = 0
    @ObservationIgnored private(set) var duration: TimeInterval = 0
    @ObservationIgnored private(set) var curve: UInt = 7
    /// A sheet of the page is up; a keyboard rising in it is not the page's. Set by the page's owner.
    @ObservationIgnored var sheetsUp = false
    /// The page is on screen: another tab's or a pushed page's keyboard is not the page's either.
    @ObservationIgnored var onScreen = false
    /// Whether a rising keyboard folds the page; a falling one always unfolds it.
    var tracking: Bool { onScreen && !sheetsUp }
    @ObservationIgnored private var observer: NSObjectProtocol?

    init() {
        observer = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated { self?.changed(note) }
        }
    }

    deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }

    /// The page's fold, 0 at rest and 1 once the keyboard has risen `foldDistance`.
    var fold: CGFloat { Self.fold(height) }
    nonisolated static func fold(_ height: CGFloat) -> CGFloat { min(max(height / RiffetNewSession.foldDistance, 0), 1) }

    private func changed(_ note: Notification) {
        guard let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else { return }
        let screen = (note.object as? UIScreen)?.bounds ?? end.union(.zero)
        // Docked keyboards end at the screen's bottom; a floating or undocked one does not lift the page.
        let covered = end.maxY >= screen.maxY - 1 ? max(0, screen.maxY - end.minY) : 0
        guard tracking || covered < height else { return }
        duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0
        curve = (note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
        guard covered != height else { return }
        // The keyboard's own curve (UIKit's curve 7) is this spring.
        withAnimation(duration > 0 ? .interpolatingSpring(mass: 3, stiffness: 1000, damping: 500) : nil) { height = covered }
    }
}

/// The field of lights behind the new-session page; fills the page and clips to it.
struct MistLights: UIViewRepresentable {
    let accent: RiffetRGBA
    let page: RiffetRGBA
    let dark: Bool
    /// The mark's centre in window coordinates; nil before it is placed.
    let markCenter: CGPoint?
    let keyboard: CGFloat
    let keyboardDuration: TimeInterval
    let keyboardCurve: UInt
    /// The page is in sight, the app in the foreground and motion is on.
    let running: Bool

    func makeUIView(context: Context) -> MistLightsView { MistLightsView() }

    func updateUIView(_ view: MistLightsView, context: Context) {
        view.update(recipe: MistRecipe(accent: accent, page: page, dark: dark), markCenter: markCenter, keyboard: keyboard,
                    duration: keyboardDuration, curve: keyboardCurve, running: running)
    }
}

/// What the light bitmaps are made from; a change renders them again.
struct MistRecipe: Equatable {
    let accent: RiffetRGBA
    let page: RiffetRGBA
    let dark: Bool

    static func == (a: MistRecipe, b: MistRecipe) -> Bool {
        a.dark == b.dark && a.accent.hex == b.accent.hex && a.page.hex == b.page.hex
    }
}

final class MistLightsView: UIView {
    private var lightViews: [UIView] = []
    private var lights: [MistLight] = []
    private var recipe: MistRecipe?
    private var rendering: Task<Void, Never>?
    /// Carries the keyboard's state in flight: its centre is the mark's, its height the keyboard's plus one. Moved
    /// with the keyboard's own curve, so its presentation layer tells each frame where the keyboard is.
    private let probe = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    private var link: CADisplayLink?
    private var running = false
    /// Seconds of motion so far; held while stopped, so the lights resume where they were.
    private var elapsed: CFTimeInterval = 0
    private var lastTick: CFTimeInterval?

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        isUserInteractionEnabled = false
        probe.isHidden = true
        addSubview(probe)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func update(recipe next: MistRecipe, markCenter: CGPoint?, keyboard: CGFloat, duration: TimeInterval, curve: UInt, running: Bool) {
        if next != recipe { recipe = next; render(next) }
        let centre = markCenter.map { convert($0, from: nil) } ?? CGPoint(x: bounds.midX, y: bounds.midY)
        let target = CGRect(x: centre.x, y: centre.y, width: 1, height: keyboard + 1)
        if probe.center != centre || probe.bounds.height != target.height {
            let move = {
                self.probe.center = centre
                self.probe.bounds = CGRect(x: 0, y: 0, width: 1, height: target.height)
                if !self.running { self.place(animated: true) }
            }
            if duration > 0, window != nil {
                UIView.animate(withDuration: duration, delay: 0, options: [UIView.AnimationOptions(rawValue: curve << 16), .beginFromCurrentState], animations: move)
            } else {
                move()
            }
        }
        setRunning(running)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        place(animated: false)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        // A page taken out of the window stops its clock even before SwiftUI says so.
        setRunning(running)
    }

    private func setRunning(_ on: Bool) {
        running = on
        let live = on && window != nil && !lights.isEmpty
        if live, link == nil {
            let link = CADisplayLink(target: DisplayLinkProxy(self), selector: #selector(DisplayLinkProxy.tick(_:)))
            // The lights move a few points a second: 30 frames are plenty and spare the battery.
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: 30, preferred: 30)
            link.add(to: .main, forMode: .common)
            self.link = link
            lastTick = nil
        } else if !live, let link {
            link.invalidate()
            self.link = nil
            place(animated: false)
        }
    }

    fileprivate func tick(_ link: CADisplayLink) {
        if let lastTick { elapsed += min(link.targetTimestamp - lastTick, 0.1) }
        lastTick = link.targetTimestamp
        place(animated: false)
    }

    /// Positions every light for the clock and the keyboard in flight. Changes layer properties only.
    private func place(animated: Bool) {
        guard !lights.isEmpty, bounds.width > 0 else { return }
        let state = animated || link == nil ? probe.layer : (probe.layer.presentation() ?? probe.layer)
        let keyboard = max(0, state.bounds.height - 1)
        let mark = state.position
        let fold = KeyboardTravel.fold(keyboard)
        // The keyboard takes off the field what it lifts the composer above its resting place.
        let lift = max(0, keyboard - safeAreaInsets.bottom)
        let width = bounds.width
        let field = max(0, bounds.height - lift)
        let scale = 1 - (1 - RiffetMistGlow.foldedScale) * fold
        let markRadius = RiffetNewSession.markSize / 2
        let seconds = elapsed
        for (index, light) in lights.enumerated() where index < lightViews.count {
            let layer = light.layer
            let i = Double(index)
            var x = layer.x * width + layer.driftX * scale * sin(2 * .pi * seconds / layer.driftPeriodX + i)
            var y = layer.y * field + layer.driftY * scale * sin(2 * .pi * seconds / layer.driftPeriodY + i * 2)
            // Never over the mark: the disc's longest half-axis plus the mark and a margin, pushed back along the
            // line from the mark through the light's centre.
            let clear = layer.radius * max(layer.scaleX, layer.scaleY) * scale + markRadius + RiffetMistGlow.clearance
            let dx = x - mark.x, dy = y - mark.y
            let distance = (dx * dx + dy * dy).squareRoot()
            if distance < clear, distance > 0 {
                x = mark.x + dx / distance * clear
                y = mark.y + dy / distance * clear
            }
            let breath = 0.5 - 0.5 * cos(2 * .pi * seconds / layer.breathPeriod + i * 2)
            let view = lightViews[index]
            view.center = CGPoint(x: x, y: y)
            view.transform = CGAffineTransform(rotationAngle: layer.rotation * .pi / 180).scaledBy(x: layer.scaleX * scale, y: layer.scaleY * scale)
            view.alpha = 1 - RiffetMistGlow.breath * breath
        }
    }

    private func render(_ recipe: MistRecipe) {
        rendering?.cancel()
        let resolved = mistGlow(accent: recipe.accent, dark: recipe.dark)
        rendering = Task { [weak self] in
            let images = await Task.detached(priority: .userInitiated) {
                resolved.map { MistBitmap.render($0, page: recipe.page, dark: recipe.dark) }
            }.value
            guard !Task.isCancelled, let self else { return }
            self.install(resolved, images: images)
        }
    }

    private func install(_ resolved: [MistLight], images: [CGImage?]) {
        let fresh = lightViews.isEmpty
        lightViews.forEach { $0.removeFromSuperview() }
        lights = resolved
        lightViews = zip(resolved, images).map { _, image in
            let view = UIView()
            view.isUserInteractionEnabled = false
            if let image {
                view.bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
                view.layer.contents = image
                view.layer.contentsScale = 1
                // One point per pixel: nearest keeps each pixel's dither intact when the layer is scaled and turned.
                view.layer.magnificationFilter = .nearest
                view.layer.minificationFilter = .nearest
            }
            insertSubview(view, belowSubview: probe)
            return view
        }
        place(animated: false)
        if fresh {
            // The first field arrives after the page: it fades in rather than popping.
            layer.opacity = 0
            UIView.animate(withDuration: 0.3) { self.layer.opacity = 1 }
        }
        setRunning(running)
    }
}

/// Keeps the display link from retaining the view.
private final class DisplayLinkProxy: NSObject {
    weak var view: MistLightsView?
    init(_ view: MistLightsView) { self.view = view }
    @objc func tick(_ link: CADisplayLink) {
        guard let view else { link.invalidate(); return }
        view.tick(link)
    }
}

/// One light as a premultiplied bitmap, one pixel per point.
enum MistBitmap {
    /// How far a light reaches from its centre: the disc and three blur radii, past which nothing is left.
    static func extent(_ layer: MistGlowLayer) -> Double { layer.radius + 3 * layer.blur }

    static func render(_ light: MistLight, page: RiffetRGBA, dark: Bool) -> CGImage? {
        let layer = light.layer
        let extent = extent(layer)
        let side = Int(ceil(extent * 2))
        guard side > 0 else { return nil }
        let profile = discProfile(disc: layer.radius / extent, sigma: layer.blur / extent)
        // Dark mode screens the light onto the page: on a flat page that is this colour at the same alpha.
        let c = light.color
        let colour = dark
            ? [page.red + c.red * (1 - page.red), page.green + c.green * (1 - page.green), page.blue + c.blue * (1 - page.blue)]
            : [c.red, c.green, c.blue]
        let opacity = light.opacity
        let (red, green, blue) = (colour[0] * 255, colour[1] * 255, colour[2] * 255)
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        var seed: UInt64 = 0x9E37_79B9_7F4A_7C15
        let half = Double(side) / 2
        let steps = Double(profile.count - 1)
        let last = profile.count - 1
        // The disc is symmetric: one quadrant is worked out and written to all four (the debug build is slow at this).
        let quadrant = (side + 1) / 2
        pixels.withUnsafeMutableBufferPointer { buffer in
            profile.withUnsafeBufferPointer { profile in
                for row in 0..<quadrant {
                    let dy = (Double(row) + 0.5 - half) / extent
                    for column in 0..<quadrant {
                        let dx = (Double(column) + 0.5 - half) / extent
                        let t = (dx * dx + dy * dy).squareRoot()
                        guard t < 1 else { continue }
                        let at = t * steps
                        let low = Int(at)
                        let alpha = (profile[low] + (profile[min(low + 1, last)] - profile[low]) * (at - Double(low))) * opacity
                        guard alpha > 0 else { continue }
                        // Random rounding to 8 bits: the error averages out instead of lining up into rings.
                        let r = quantise(red * alpha, &seed), g = quantise(green * alpha, &seed)
                        let b = quantise(blue * alpha, &seed), a = quantise(255 * alpha, &seed)
                        let top = row * side, bottom = (side - 1 - row) * side
                        for base in [(top + column) * 4, (top + side - 1 - column) * 4, (bottom + column) * 4, (bottom + side - 1 - column) * 4] {
                            buffer[base] = r; buffer[base + 1] = g; buffer[base + 2] = b; buffer[base + 3] = a
                        }
                    }
                }
            }
        }
        guard let provider = CGDataProvider(data: Data(pixels) as CFData) else { return nil }
        return CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
                       space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                       provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    }

    /// `value` (0–255) down to a byte, rounded up with the probability of its fraction.
    @inline(__always) private static func quantise(_ value: Double, _ seed: inout UInt64) -> UInt8 {
        seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17
        let noise = Double(seed >> 11) * 0x1p-53
        return UInt8(min(255, max(0, value + noise)))
    }

    /**
     * The alpha of a disc of radius `disc` blurred by a Gaussian of `sigma` (both as fractions of the extent), sampled
     * from the centre to the extent: what CSS's `filter: blur()` makes of a filled circle, the tail trimmed to reach
     * zero at the edge (Android's `blurredDisc`).
     */
    private static func discProfile(disc: Double, sigma: Double) -> [Double] {
        let scale = 1 / (sigma * 2.0.squareRoot())
        func cover(_ r: Double) -> Double { 0.5 * (erf((disc - r) * scale) + erf((disc + r) * scale)) }
        let peak = cover(0), tail = cover(1)
        let count = 1024
        return (0...count).map { step in
            let t = Double(step) / Double(count)
            return step == count ? 0 : min(max((cover(t) - tail) / (1 - tail), 0), peak)
        }
    }
}
