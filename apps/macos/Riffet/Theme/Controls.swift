import AppKit
import SwiftUI

// BEGIN GENERATED motion (scripts/gen-design-tokens.ts)
/// The animation tiers (docs/design/macos-native.md 3.1); nothing in the app picks a free duration.
enum Motion {
    /// Hover, press, a check, an icon changing shape.
    static let fast = Animation.snappy(duration: 0.15)
    /// Cross-fades, menus and popovers, the selection pill sliding.
    static let standard = Animation.snappy(duration: 0.2)
    /// Panels, a sidebar's content, sheets, the search panel.
    static let expressive = Animation.smooth(duration: 0.3)
    /// A column sliding beside the content (the sidebar, with the content following): ends on time, no settle.
    static let slide = Animation.timingCurve(0.2, 0, 0, 1, duration: 0.25)
}
// END GENERATED motion

// BEGIN GENERATED space (scripts/gen-design-tokens.ts)
/// Spacing steps used everywhere (docs/design/system/foundations.md 3); nothing in the app picks a free number.
enum Space {
    static let xxs: CGFloat = 2
    static let xs: CGFloat = 4
    static let sm: CGFloat = 8
    static let md: CGFloat = 12
    static let lg: CGFloat = 16
    static let xl: CGFloat = 24
    static let xxl: CGFloat = 32
}
// END GENERATED space

/// Keep each tab's rule mounted so the old and new selections can animate together.
struct TabUnderline: ViewModifier {
    let selected: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .frame(height: Space.xxs)
            .scaleEffect(x: selected ? 1 : 0, y: 1, anchor: .center)
            .animation(reduceMotion ? nil : Motion.standard, value: selected)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// The width the transcript and its composer share, so the input lines up with what it answers.
@MainActor
enum Column {
    /// The reading width the reader chose (640–1600, 640 by default).
    static var width: CGFloat { CGFloat(DisplayPreferences.shared.contentWidth) }
    static let gutter: CGFloat = 28
}

/// An indeterminate spinner that animates on its own thread. SwiftUI's `ProgressView` spinner
/// re-lays out its host every frame, which keeps the whole window's display cycle (and the
/// pointer, when the system pointer is customised) busy for as long as it spins.
struct Spinner: NSViewRepresentable {
    var size: NSControl.ControlSize = .small

    func makeNSView(context: Context) -> NSProgressIndicator {
        let indicator = NSProgressIndicator()
        indicator.style = .spinning
        indicator.isIndeterminate = true
        indicator.usesThreadedAnimation = true
        indicator.controlSize = size
        indicator.startAnimation(nil)
        return indicator
    }

    func updateNSView(_ indicator: NSProgressIndicator, context: Context) {
        indicator.controlSize = size
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSProgressIndicator, context: Context) -> CGSize? {
        switch size {
        case .mini: CGSize(width: 10, height: 10)
        case .small: CGSize(width: 16, height: 16)
        default: CGSize(width: 32, height: 32)
        }
    }
}

/// A button drawn by its own label that opens an AppKit menu of [options] under itself. A SwiftUI
/// `Menu` styled `.borderlessButton` ignores the label's styling on macOS 26 (an accent-coloured
/// title with the chevron in front), so the look of selects is ours this way.
struct ChoiceMenu<Label: View>: View {
    let options: [ChoiceOption]
    @ViewBuilder let label: Label
    @State private var anchor = MenuAnchor()

    var body: some View {
        Button { anchor.popUp(options) } label: { label.contentShape(Rectangle()) }
            .buttonStyle(.plain)
            .background(MenuAnchorView(anchor: anchor))
    }
}

struct ChoiceOption {
    let title: String
    let selected: Bool
    let action: () -> Void
}

extension NSMenu {
    /// [options] as a menu, the chosen ones checked.
    @MainActor static func choices(_ options: [ChoiceOption]) -> NSMenu {
        let menu = NSMenu()
        for option in options {
            let item = MenuAction.item(option.title, option.action)
            item.state = option.selected ? .on : .off
            menu.addItem(item)
        }
        return menu
    }
}

/// Where a `ChoiceMenu` opens its menu.
final class MenuAnchor {
    let slot = ViewSlot()
    @MainActor var view: NSView? { slot.view }

    @MainActor
    func popUp(_ options: [ChoiceOption]) {
        let menu = NSMenu()
        menu.autoenablesItems = false
        var selected: (() -> Void)?
        for option in options {
            let item = MenuAction.item(option.title) { selected = option.action }
            item.state = option.selected ? .on : .off
            menu.addItem(item)
        }
        if popUp(menu) { selected?() }
    }

    @MainActor
    @discardableResult
    func popUp(_ menu: NSMenu, aboveAnchor: Bool = false) -> Bool {
        guard let view, let window = view.window else { return false }
        let selected = menu.popUpStyled(at: NSPoint(x: 0, y: view.isFlipped ? view.bounds.height + 4 : -4), in: view, aboveAnchor: aboveAnchor)
        // A page or terminal can change while the menu's nested event loop is running.
        return selected && view.window === window
    }
}

struct MenuAnchorView: NSViewRepresentable {
    let anchor: MenuAnchor

    func makeNSView(context: Context) -> NSView {
        let view = AnchorOnlyView()
        anchor.slot.attach(view)
        return view
    }

    func updateNSView(_ view: NSView, context: Context) { anchor.slot.attach(view) }
}

/// A view that only marks a place and never takes a click: behind a chip's rounded corners it would
/// otherwise swallow the press.
final class AnchorOnlyView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// A quiet control: neutral text, a background only on hover or press. The composer's model, mode
/// and approval pickers and the inspector's toolbars use it; accent colour is kept for the one
/// primary action on screen.
struct ChipButtonStyle: ButtonStyle {
    var active = false
    var height: CGFloat = 26
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        ChipBody(configuration: configuration, active: active, height: height, palette: palette, enabled: enabled, reduceMotion: reduceMotion)
    }

    private struct ChipBody: View {
        let configuration: Configuration
        let active: Bool
        let height: CGFloat
        let palette: Palette
        let enabled: Bool
        let reduceMotion: Bool
        @State private var hovering = false

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
            configuration.label
                .font(RiffetFont.caption)
                .foregroundStyle(enabled ? (active ? palette.fg : palette.fg2) : palette.fg4)
                .padding(.horizontal, Space.sm)
                .frame(height: height)
                .background(
                    shape.fill(enabled && configuration.isPressed ? palette.bgActive : (active || (enabled && hovering)) ? palette.bgHover : .clear)
                )
                .scaleEffect(reduceMotion ? 1 : (configuration.isPressed ? 0.975 : 1))
                .contentShape(shape)
                .onHover { hovering = $0 }
                .animation(reduceMotion ? nil : Motion.fast, value: hovering)
                .animation(reduceMotion ? nil : Motion.fast, value: configuration.isPressed)
        }
    }
}

/// A square icon button that shows its target only on hover.
struct IconButtonStyle: ButtonStyle {
    var size: CGFloat = 28
    /// The place this button leads to is the one on screen.
    var active = false
    /// A round wash, for a label that is itself round (an avatar).
    var round = false
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.appearsActive) private var appearsActive

    func makeBody(configuration: Configuration) -> some View {
        IconBody(
            configuration: configuration,
            size: size,
            active: active,
            round: round,
            palette: palette,
            enabled: enabled,
            reduceMotion: reduceMotion,
            appearsActive: appearsActive
        )
    }

    private struct IconBody: View {
        let configuration: Configuration
        let size: CGFloat
        let active: Bool
        let round: Bool
        let palette: Palette
        let enabled: Bool
        let reduceMotion: Bool
        let appearsActive: Bool
        @State private var hovering = false

        private var foreground: Color {
            guard enabled else { return palette.fg4 }
            if !appearsActive {
                return (hovering || active) ? palette.fg3 : palette.fg4
            }
            return (hovering || active) ? palette.fg : palette.fg3
        }

        private var background: Color {
            if active || (enabled && configuration.isPressed) {
                return appearsActive ? palette.bgActive : palette.bgHover
            }
            return enabled && hovering ? palette.bgHover : .clear
        }

        var body: some View {
            configuration.label
                .font(RiffetFont.label)
                .foregroundStyle(foreground)
                .frame(width: size, height: size)
                .background(
                    RoundedRectangle(cornerRadius: round ? size / 2 : Radius.control, style: .continuous)
                        .fill(background)
                )
                .scaleEffect(reduceMotion ? 1 : (configuration.isPressed ? 0.96 : 1))
                // A small glyph and hover wash still get a distinct, non-overlapping target.
                .frame(minWidth: Space.xl, minHeight: Space.xl)
                .contentShape(Rectangle())
                .onHover { hovering = $0 }
                .animation(reduceMotion ? nil : Motion.fast, value: hovering)
                .animation(reduceMotion ? nil : Motion.fast, value: configuration.isPressed)
                .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
        }
    }
}

/// A row that tints on hover, for list rows that are buttons (tool calls, files, palette entries).
struct HoverRowStyle: ButtonStyle {
    /// The style's control radius unless the row asks for its own.
    var radius: CGFloat?
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        HoverRowBody(configuration: configuration, radius: radius ?? Radius.control, palette: palette, reduceMotion: reduceMotion)
    }

    private struct HoverRowBody: View {
        let configuration: Configuration
        let radius: CGFloat
        let palette: Palette
        let reduceMotion: Bool
        @Environment(\.isEnabled) private var enabled
        @State private var hovering = false

        var body: some View {
            configuration.label
                .background(
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .fill(!enabled ? .clear : configuration.isPressed ? palette.bgActive : hovering ? palette.bgHover : .clear)
                )
                .contentShape(Rectangle())
                .onHover { hovering = $0 }
                .animation(reduceMotion ? nil : Motion.fast, value: hovering)
        }
    }
}

/// A picker chip label: icon, text and a small chevron, truncating the text before anything else.
struct ChipLabel: View {
    let text: String
    var symbol: String?
    /// Kept as text even in a narrow composer (the model name is the one choice worth reading).
    var essential = false
    /// A menu shows its chevron; a switch does not.
    var chevron = true
    @Environment(\.palette) private var palette
    @Environment(\.compactControls) private var compact

    var body: some View {
        HStack(spacing: Space.xs) {
            if let symbol { Image(icon: symbol).font(RiffetFont.caption) }
            if !compact || essential || symbol == nil {
                Text(text).lineLimit(1).truncationMode(.tail)
                    .frame(maxWidth: compact ? 130 : 260, alignment: .leading)
                    .fixedSize(horizontal: !compact, vertical: false)
            }
            if chevron {
                Image(icon: "chevron.down").font(.riffet(size: S(8), weight: .medium)).foregroundStyle(palette.fg4)
            }
        }
        .tip(text)
    }
}

private struct CompactControlsKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// The composer is narrow: pickers show their icon and keep the model name short.
    var compactControls: Bool {
        get { self[CompactControlsKey.self] }
        set { self[CompactControlsKey.self] = newValue }
    }
}

extension View {
    /// Hairline card: elevated surface and soft border. The hairline carries the edge; the one faint
    /// shadow only lifts it a little, so cards do not read as panels floating over the page.
    @MainActor
    func card(radius: CGFloat? = nil, palette: Palette) -> some View {
        let radius = radius ?? Radius.floating
        return background(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(palette.bgElevated)
                .elevation(.raised)
        )
        .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(palette.line, lineWidth: 1))
    }

    /// Liquid Glass on macOS 26; before it, the material and hairline of the composer's menus.
    /// The only caller of `.glassEffect` (perf-lint C1), so every surface falls back the same way.
    @ViewBuilder
    func riffetGlass(in shape: some InsettableShape) -> some View {
        if #available(macOS 26, *) {
            glassEffect(.regular, in: shape) // perf-lint: allow the one pre-26 fallback
        } else {
            background(.regularMaterial, in: shape)
                .overlay(shape.strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5))
        }
    }
}

extension View {
    /// A scroll view under a bar with no rule between them: once its content has scrolled, the top
    /// edge fades out over `Space.md`, so rows pass under the bar instead of being cut at it.
    /// Apply to the `ScrollView` itself.
    func scrollTopFade() -> some View { modifier(ScrollTopFade()) }
}

private struct ScrollTopFade: ViewModifier {
    @State private var scrolled = false

    func body(content: Content) -> some View {
        content
            .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 1 } action: { _, now in
                scrolled = now
            }
            .mask {
                VStack(spacing: 0) {
                    LinearGradient(colors: [scrolled ? .clear : .black, .black], startPoint: .top, endPoint: .bottom)
                        .frame(height: Space.md)
                    Color.black
                }
            }
    }
}

extension ToolbarContent {
    /// Drops the glass capsule macOS 26 puts behind a toolbar item; earlier systems draw none.
    /// The only caller of `.sharedBackgroundVisibility` (perf-lint C1).
    @ToolbarContentBuilder
    func hideSharedToolbarBackground() -> some ToolbarContent {
        if #available(macOS 26, *) {
            sharedBackgroundVisibility(.hidden) // perf-lint: allow the one pre-26 fallback
        } else {
            self
        }
    }
}

/// What shows behind a workbench window: nothing but the palette, the desktop through a blur, or
/// macOS 26 glass. The palette's sidebar and content colours lie over it at the reader's tint.
enum WindowMaterial: String, CaseIterable, Identifiable {
    case solid, frosted, glass

    var id: String { rawValue }

    var title: String {
        switch self {
        case .solid: String(localized: "不透明")
        case .frosted: String(localized: "磨砂")
        case .glass: String(localized: "玻璃")
        }
    }

    static var defaultValue: WindowMaterial {
        if #available(macOS 26, *) { .glass } else { .solid }
    }

    static var available: [WindowMaterial] {
        if #available(macOS 26, *) { allCases } else { [.solid, .frosted] }
    }
}

/// The window's backdrop. A solid window stays opaque; the others clear the window so the
/// material can blend with what is behind it.
struct WindowBackdrop: NSViewRepresentable {
    let material: WindowMaterial

    final class Backdrop: NSView {
        var material: WindowMaterial? {
            didSet { if material != oldValue { rebuild() } }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            applyToWindow()
        }

        private func rebuild() {
            subviews.forEach { $0.removeFromSuperview() }
            if let effect = effectView() {
                effect.frame = bounds
                effect.autoresizingMask = [.width, .height]
                addSubview(effect)
            }
            applyToWindow()
        }

        private func effectView() -> NSView? {
            switch material {
            case .frosted:
                let view = NSVisualEffectView()
                view.material = .underWindowBackground
                view.blendingMode = .behindWindow
                view.state = .followsWindowActiveState
                return view
            case .glass:
                if #available(macOS 26, *) {
                    let view = NSGlassEffectView()
                    view.style = .regular
                    return view
                }
                return nil
            case .solid, nil:
                return nil
            }
        }

        private func applyToWindow() {
            guard let window, let material else { return }
            let clear = material != .solid
            window.isOpaque = !clear
            window.backgroundColor = clear ? .clear : .windowBackgroundColor
        }
    }

    func makeNSView(context: Context) -> Backdrop { Backdrop() }

    func updateNSView(_ view: Backdrop, context: Context) { view.material = material }
}

/// A labelled button for dialogs and cards: primary is solid ink, secondary is a 7% ink wash
/// with a hairline border, danger is a soft red wash, and quiet is transparent until hovered.
struct SolidButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, danger, quiet }
    var kind: Kind = .secondary
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.controlSize) private var controlSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.appearsActive) private var appearsActive

    func makeBody(configuration: Configuration) -> some View {
        SolidBody(
            configuration: configuration,
            kind: kind,
            palette: palette,
            enabled: enabled,
            controlSize: controlSize,
            reduceMotion: reduceMotion,
            appearsActive: appearsActive
        )
    }

    private struct SolidBody: View {
        let configuration: Configuration
        let kind: Kind
        let palette: Palette
        let enabled: Bool
        let controlSize: ControlSize
        let reduceMotion: Bool
        let appearsActive: Bool
        @State private var pointerInside = false
        private var hovering: Bool { enabled && pointerInside }

        private var compact: Bool { controlSize == .small || controlSize == .mini }

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
            configuration.label
                .font(RiffetFont.text(compact ? RiffetTextSize.xs : RiffetTextSize.sm, weight: .medium))
                .foregroundStyle(foreground)
                .padding(.horizontal, compact ? Space.sm : Space.md)
                .padding(.vertical, compact ? Space.xxs : Space.xs)
                .frame(minHeight: compact ? 24 : 28)
                // No edge on any kind: the fill alone, as the web's `Button` (DECISIONS 2026-12-12).
                .background(shape.fill(background))
                .scaleEffect(reduceMotion ? 1 : (configuration.isPressed ? 0.975 : 1))
                .opacity(enabled ? (configuration.isPressed ? 0.85 : 1) : 0.5)
                .contentShape(shape)
                .onHover { pointerInside = $0 }
                .animation(reduceMotion ? nil : Motion.fast, value: hovering)
                .animation(reduceMotion ? nil : Motion.fast, value: configuration.isPressed)
                .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
        }

        private var foreground: Color {
            switch kind {
            case .primary: appearsActive ? palette.primaryFg : palette.fg2
            case .secondary: palette.fg
            case .danger: palette.danger
            case .quiet: hovering ? palette.fg : palette.fg2
            }
        }

        private var background: Color {
            switch kind {
            case .primary: appearsActive ? (hovering ? palette.primaryHover : palette.primary) : palette.fg.opacity(hovering ? 0.14 : 0.10)
            case .secondary: palette.fg.opacity(hovering ? 0.11 : 0.07)
            case .danger: palette.danger.opacity(hovering ? 0.18 : 0.12)
            case .quiet: configuration.isPressed ? palette.bgActive : hovering ? palette.bgHover : .clear
            }
        }
    }
}

/// A disclosure row in a turn's process (`Timeline.tsx`'s `Disclosure`): quiet text that brightens
/// on hover, no fill, and a chevron that only appears under the pointer.
struct DisclosureRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        DisclosureBody(configuration: configuration)
    }

    private struct DisclosureBody: View {
        let configuration: Configuration
        @State private var hovering = false

        var body: some View {
            configuration.label
                .environment(\.disclosureHovered, hovering)
                .contentShape(Rectangle())
                .onHover { hovering = $0 }
        }
    }
}

private struct DisclosureHoveredKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var disclosureHovered: Bool {
        get { self[DisclosureHoveredKey.self] }
        set { self[DisclosureHoveredKey.self] = newValue }
    }
}

/// The chevron of a disclosure row: turned when open, shown on hover or while open ([always]: at all times).
struct DisclosureChevron: View {
    let open: Bool
    var symbol = "chevron.right"
    var always = false
    @Environment(\.palette) private var palette
    @Environment(\.disclosureHovered) private var hovering
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Image(icon: symbol)
            .font(.riffet(size: S(9), weight: .semibold))
            .foregroundStyle(palette.fg4)
            .rotationEffect(.degrees(open && symbol == "chevron.right" ? 90 : 0))
            .opacity(always || hovering || open ? 1 : 0)
            .animation(reduceMotion ? nil : Motion.fast, value: open)
            .animation(reduceMotion ? nil : Motion.fast, value: hovering)
    }
}

/// Every `DisclosureGroup`: its label as quiet text that brightens under the pointer, the chevron after
/// it turning a quarter when open (the transcript's disclosure rows, `DisclosureView`), the content below.
/// Set once per scene and in `riffetForm()`, so call sites keep writing `DisclosureGroup`.
struct RiffetDisclosureStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            Button { configuration.isExpanded.toggle() } label: {
                HStack(spacing: Space.xs) {
                    configuration.label.modifier(DisclosureText())
                    DisclosureChevron(open: configuration.isExpanded, always: true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(DisclosureRowStyle())
            .accessibilityValue(Text(configuration.isExpanded ? "已展开" : "已收起"))
            if configuration.isExpanded {
                configuration.content
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension DisclosureGroupStyle where Self == RiffetDisclosureStyle {
    static var riffet: RiffetDisclosureStyle { RiffetDisclosureStyle() }
}

/// Text of a disclosure row: `fg-3`, `fg-2` under the pointer.
struct DisclosureText: ViewModifier {
    var danger = false
    @Environment(\.palette) private var palette
    @Environment(\.disclosureHovered) private var hovering

    func body(content: Content) -> some View {
        content.foregroundStyle(danger ? palette.danger : hovering ? palette.fg2 : palette.fg3)
    }
}

/// A text link that runs an action (Web: `Button variant="link"`): accent text, underlined under the pointer, no padding.
struct LinkButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        LinkBody(configuration: configuration)
    }

    private struct LinkBody: View {
        let configuration: Configuration
        @State private var hovering = false
        @Environment(\.palette) private var palette
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            configuration.label
                .foregroundStyle(palette.accent)
                .underline(hovering && enabled)
                .opacity(enabled ? 1 : 0.5)
                .contentShape(Rectangle())
                .onHover { hovering = $0 }
                .pointerStyle(enabled ? .link : nil)
        }
    }
}

extension ButtonStyle where Self == LinkButtonStyle {
    static var riffetLink: LinkButtonStyle { LinkButtonStyle() }
}

/// A boolean that takes effect with the form's confirm, or one of several selections (Web: `Checkbox`):
/// a 16 square on `bgElevated` with a `lineStrong` edge, filled with `primary` and a check when on;
/// the label after it. A setting that applies at once is a switch (`.riffetSwitch`) instead.
struct RiffetCheckboxStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        CheckboxBody(configuration: configuration)
    }

    private struct CheckboxBody: View {
        let configuration: Configuration
        @State private var hovering = false
        @Environment(\.palette) private var palette
        @Environment(\.isEnabled) private var enabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion

        var body: some View {
            let on = configuration.isOn
            let shape = RoundedRectangle(cornerRadius: Space.xs, style: .continuous)
            Button { configuration.isOn.toggle() } label: {
                HStack(spacing: Space.sm) {
                    ZStack {
                        shape.fill(on ? palette.primary : palette.bgElevated)
                        shape.strokeBorder(on ? palette.primary : (enabled && hovering) ? palette.fg4 : palette.lineStrong, lineWidth: 1)
                        if on {
                            Image(icon: "checkmark").font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium)).foregroundStyle(palette.primaryFg)
                        }
                    }
                    .frame(width: Space.lg, height: Space.lg)
                    .animation(reduceMotion ? nil : Motion.fast, value: on)
                    configuration.label
                }
                .frame(minWidth: Space.xl, minHeight: Space.xl)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(enabled ? 1 : 0.5)
            .onHover { hovering = $0 }
            .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
        }
    }
}

extension ToggleStyle where Self == RiffetCheckboxStyle {
    static var riffetCheckbox: RiffetCheckboxStyle { RiffetCheckboxStyle() }
}

/// A determinate bar (Web: `Progress`): how much of something is done. 6 tall, a `bgMuted` track and a `primary` fill.
struct ProgressBar: View {
    let value: Double
    let label: Text
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let share = value.isFinite ? min(max(value, 0), 1) : 0
        Capsule()
            .fill(palette.bgMuted)
            .overlay(alignment: .leading) {
                GeometryReader { geometry in
                    Capsule().fill(palette.primary).frame(width: geometry.size.width * share)
                }
            }
            .frame(height: Space.xs + Space.xxs)
            .animation(reduceMotion ? nil : Motion.fast, value: share)
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityValue(Text("\(Int((share * 100).rounded()))%"))
    }
}

/// A row of controls or tags. Measure at the available width before deciding the line height,
/// and use the same line breaks for placement. Only gaps between items count towards the width.
struct FlowLayout: Layout {
    var spacing: CGFloat = Space.sm
    var lineSpacing: CGFloat?
    var fillsWidth = false

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width, subviews: subviews, origin: nil)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        _ = arrange(width: bounds.width, subviews: subviews, origin: bounds.origin)
    }

    private func arrange(width: CGFloat?, subviews: Subviews, origin: CGPoint?) -> CGSize {
        let limit = width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, height: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            var size = view.sizeThatFits(.unspecified)
            if size.width > limit {
                size = view.sizeThatFits(ProposedViewSize(width: limit, height: nil))
            }
            if x > 0, x + spacing + size.width > limit {
                y += height + (lineSpacing ?? spacing)
                x = 0
                height = 0
            }
            if x > 0 { x += spacing }
            if let origin {
                view.place(at: CGPoint(x: origin.x + x, y: origin.y + y), proposal: ProposedViewSize(size))
            }
            x += size.width
            height = max(height, size.height)
            widest = max(widest, x)
        }
        return CGSize(width: fillsWidth && limit.isFinite ? limit : min(widest, limit), height: y + height)
    }
}
