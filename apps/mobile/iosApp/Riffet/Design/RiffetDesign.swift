import SwiftUI
import UIKit

// The iPhone's design layer: the type scale, metrics, motion and the few drawn
// components every page shares. The generated regions come from the iPhone values in
// packages/contracts/src/mobile-styles.ts (`MOBILE_IPHONE_DIMENSIONS`, `pnpm gen:tokens`);
// materials are the system's.

/// Text roles. Sizes scale with Dynamic Type relative to the listed text style.
enum RiffetText {
    /// Prose, inputs, row titles that are not emphasised.
    case body
    /// Emphasised row titles.
    case headline
    /// Navigation titles.
    case barTitle
    /// Section headers, chips, segmented labels, buttons, tool and turn rows.
    case label
    /// A conversation row's title (mobile.md §3).
    case rowTitle
    /// A conversation row's second line.
    case rowDetail
    /// Subtitles, timestamps, captions.
    case caption
    /// Code in prose and code blocks.
    case mono
    /// Commands in tool rows, tool output and code blocks.
    case monoSmall
    /// The transcript's small type: a code block's language.
    case meta
    /// A tool row's counts (`+3 −1`, `×3`).
    case monoMeta

    // BEGIN GENERATED text (scripts/gen-design-tokens.ts)
    fileprivate var size: CGFloat {
        switch self {
        case .body: 16
        case .headline: 16
        case .barTitle: 17
        case .label: 15
        case .rowTitle: 16
        case .rowDetail: 14
        case .caption: 13
        case .mono: 14
        case .monoSmall: 13
        case .meta: 12
        case .monoMeta: 12
        }
    }
    fileprivate var weight: Font.Weight {
        switch self {
        case .body: .regular
        case .headline: .medium
        case .barTitle: .semibold
        case .label: .medium
        case .rowTitle: .regular
        case .rowDetail: .regular
        case .caption: .regular
        case .mono: .regular
        case .monoSmall: .regular
        case .meta: .regular
        case .monoMeta: .regular
        }
    }
    // END GENERATED text
    fileprivate var design: Font.Design { self == .mono || self == .monoSmall || self == .monoMeta ? .monospaced : .default }
    fileprivate var style: Font.TextStyle {
        switch self {
        case .body, .headline, .mono, .rowTitle: .body
        case .rowDetail: .subheadline
        case .barTitle: .headline
        case .label: .subheadline
        case .caption, .monoSmall: .footnote
        case .meta, .monoMeta: .caption
        }
    }
}

extension RiffetText {
    /// The role's size at the default text size, for a view that scales it itself (`@ScaledMetric`).
    var baseSize: CGFloat { size }
    /// The role as a UIKit font, scaled with Dynamic Type for `traits` the way `riffetFont` scales it.
    /// For UIKit drawing the transcript does off the main thread (`TranscriptProse`); safe on any thread.
    func uiFont(weight: Font.Weight? = nil, monospacedDigits: Bool = false, compatibleWith traits: UITraitCollection? = nil) -> UIFont {
        let resolved = (weight ?? self.weight).uiWeight
        let base: UIFont = design == .monospaced
            ? RiffetMono.uiFont(size: size, weight: resolved)
            : RiffetSans.uiFont(size: size, weight: resolved, monospacedDigits: monospacedDigits)
        return UIFontMetrics(forTextStyle: uiTextStyle).scaledFont(for: base, compatibleWith: traits)
    }

    /// System font for SF Symbols sized to this role, keeping Apple's symbol weight curve and optical metrics.
    func symbolUIFont(weight: Font.Weight? = nil, compatibleWith traits: UITraitCollection? = nil) -> UIFont {
        let resolved = (weight ?? self.weight).uiWeight
        let base = UIFont.systemFont(ofSize: size, weight: resolved)
        return UIFontMetrics(forTextStyle: uiTextStyle).scaledFont(for: base, compatibleWith: traits)
    }

    private var uiTextStyle: UIFont.TextStyle {
        switch style {
        case .headline: .headline
        case .subheadline: .subheadline
        case .footnote: .footnote
        case .caption: .caption1
        default: .body
        }
    }
}

struct RiffetFont: ViewModifier {
    let role: RiffetText
    let weight: Font.Weight?
    @ScaledMetric private var size: CGFloat
    init(_ role: RiffetText, weight: Font.Weight?) {
        self.role = role
        self.weight = weight
        _size = ScaledMetric(wrappedValue: role.size, relativeTo: role.style)
    }
    func body(content: Content) -> some View {
        let requested = weight ?? role.weight
        content.font(role.design == .monospaced ? RiffetMono.font(size: size, weight: requested) : RiffetSans.font(size: size, weight: requested))
    }
}

struct RiffetSymbolFont: ViewModifier {
    let role: RiffetText
    let weight: Font.Weight?
    @ScaledMetric private var size: CGFloat
    init(_ role: RiffetText, weight: Font.Weight?) {
        self.role = role
        self.weight = weight
        _size = ScaledMetric(wrappedValue: role.size, relativeTo: role.style)
    }
    func body(content: Content) -> some View {
        content.font(.system(size: size, weight: weight ?? role.weight))
    }
}

extension View {
    /// Applies a text role from the shared scale; `weight` overrides the role's own.
    /// Returns the concrete type, not `some View`, like every modifier the design layer applies widely: each
    /// opaque layer makes the runtime resolve the type again when SwiftUI instantiates a view's metadata, and
    /// deep pages overflowed the main thread's stack on iOS 27 (ios.md §2, 2026-11-15).
    func riffetFont(_ role: RiffetText, weight: Font.Weight? = nil) -> ModifiedContent<Self, RiffetFont> {
        modifier(RiffetFont(role, weight: weight))
    }
}

extension Image {
    /// Keeps SF Symbols on the system font so symbol weights and optical sizing stay exact.
    func riffetFont(_ role: RiffetText, weight: Font.Weight? = nil) -> ModifiedContent<Self, RiffetSymbolFont> {
        modifier(RiffetSymbolFont(role, weight: weight))
    }
}

/// Layout metrics shared by every page.
enum RiffetMetrics {
    // BEGIN GENERATED metrics (scripts/gen-design-tokens.ts)
    static let pageInset: CGFloat = 16
    static let groupRadius: CGFloat = 16
    static let settingsRowHeight: CGFloat = 52
    /// A conversation row (mobile.md §3): its least height; the mark starts the title 56 from the screen's edge.
    static let sessionRowHeight: CGFloat = 64
    static let composerRadius: CGFloat = 24
    static let sendButton: CGFloat = 36
    static let groupInset: CGFloat = 16
    static let controlRadius: CGFloat = 10
    static let rowRadius: CGFloat = 8
    static let selectionRadius: CGFloat = 6
    static let menuRadius: CGFloat = 10
    /// A row's symbol tile: its square and corner.
    static let iconSlot: CGFloat = 30
    static let iconTileRadius: CGFloat = 8
    /// The floating shadow before Liquid Glass: SwiftUI's radius is half the Compose blur.
    static let floatingShadowRadius: CGFloat = 7
    static let floatingShadowY: CGFloat = 4
    static let floatingShadowOpacity: Double = 0.12
    static let tabletMinWidth: CGFloat = 600
    static let dockedSidebarMinWidth: CGFloat = 880
    static let smallWindowHeightThreshold: CGFloat = 480
    static let sidebarWidth: CGFloat = 320
    static let detailsWidth: CGFloat = 360
    static let conversationMinWidth: CGFloat = 560
    static let readingWidth: CGFloat = 760
    static let switcherWidth: CGFloat = 360
    static let pickerWidth: CGFloat = 400
    static let settingsSheetInset: CGFloat = 40
    static let settingsSheetMaxWidth: CGFloat = 960
    static let settingsCategoryWidth: CGFloat = 280
    static let smallWindowApprovalButtonHeight: CGFloat = 44
    static let smallWindowApprovalButtonMinWidth: CGFloat = 64
    // END GENERATED metrics
    // The iPhone's own: not part of the shared style.
    /// Tablet settings cover and tablet member switcher.
    static let settingsCoverTitleSize: CGFloat = 20
    static let settingsCoverAvatar: CGFloat = 64
    static let memberPickerRowHeight: CGFloat = 64
    static let tabletPickerMaxHeight: CGFloat = 448
    /// The header a long-pressed row shows above its context menu.
    static let contextPreviewWidth: CGFloat = 320
    static let windowControlsInset: CGFloat = 68 // design-rules: allow clearance for native iPad window controls
    static let rowMinHeight: CGFloat = 68
    static let avatar: CGFloat = 44
    static let chipHeight: CGFloat = 34
    /// A chip's label inset from its capsule ends.
    static let chipInset: CGFloat = 14
    /// Between something floating (a toast) and the edge or control it clears.
    static let floatingGap: CGFloat = 8
    static let hitTarget: CGFloat = 44
    static let homeTabHitHeight: CGFloat = 52
    static let homeTabInset: CGFloat = 6
    static let homeTabHeight = homeTabHitHeight + 2 * homeTabInset
    static let homeTabMaxWidth: CGFloat = 372
    static let homeTabSelectionWidth: CGFloat = 82
    static let homeTabSymbolSize: CGFloat = 23
    static let sideTabDiameter: CGFloat = 48
    /// The terminal grid's distance from the screen's sides (Android's terminal uses the same).
    static let terminalInset: CGFloat = 6
    /// How far a viewed pane wider than the screen is scaled down: 8pt text from 12.5pt, as on Android.
    static let terminalMinScale: CGFloat = 8 / 12.5
    /// Added to the terminal's size so its own column count never rounds down.
    static let terminalSlack: CGFloat = 0.5
    /// Between group cards laid out outside a list (a fitted sheet), and from a card to its footnote.
    static let groupGap: CGFloat = 12
    static let footnoteGap: CGFloat = 8
    /// A code block's body in a reply, and a tool's command or output: capped, and scrolled inside the
    /// block both ways (lines do not wrap). Android draws the same caps; a block never takes over 65% of
    /// the visible height either.
    static let codeBlockMaxHeight: CGFloat = 448
    static let codeOutputMaxHeight: CGFloat = 288
}

/// Motion shared by every page, generated from the iPhone tokens: a spring's response is one
/// period of the Compose stiffness, its damping the same ratio.
enum RiffetMotion {
    // BEGIN GENERATED motion (scripts/gen-design-tokens.ts)
    static let spatialSpring = Spring(response: 0.27, dampingRatio: 0.86)
    static let spatial = Animation.spring(spatialSpring)
    static let effects = Animation.spring(response: 0.16, dampingFraction: 1)
    static let release = Animation.timingCurve(0.25, 0.1, 0.25, 1, duration: 0.28)
    static let chevron = Animation.timingCurve(0.25, 0.1, 0.25, 1, duration: 0.18)
    // END GENERATED motion
    /// How long a size holds still before it counts as settled (`onSettledSize`).
    static let settle = Duration.milliseconds(120)
}

extension RiffetTranscript {
    /// Opening and closing a row: the list's heights (UIKit) and the chevron's turn (SwiftUI) on one spring that
    /// does not bounce, so the motion eases into place instead of crawling through a long tail and stopping.
    static var disclosure: Animation { .spring(duration: motion, bounce: 0) }
    static var disclosureTiming: UISpringTimingParameters { UISpringTimingParameters(duration: motion, bounce: 0) }
    /// The detail coming in alongside the height, and rows a fold closes going out; with Reduce Motion, a plain fade.
    static let detailInTiming = UICubicTimingParameters(animationCurve: .easeOut)
    static let detailOutTiming = UICubicTimingParameters(animationCurve: .easeIn)
    static var detailIn: Animation { .easeOut(duration: fadeIn) }
    static var reducedDetail: Animation { .linear(duration: reducedFade) }
}

// BEGIN GENERATED scenes (scripts/gen-design-tokens.ts)
/// The new-session page: the mark, the place under it, and how far the keyboard rises before the page has folded.
enum RiffetNewSession {
    static let markSize: CGFloat = 64
    static let markFoldedSize: CGFloat = 48
    static let markGap: CGFloat = 22
    static let placeGap: CGFloat = 6
    static let foldDistance: CGFloat = 160
}
/// One light of the 雾面 field (`MistGlowLayer` in mobile-styles.ts): position as fractions of the page, sizes in points.
struct MistGlowLayer {
    let x, y, radius, blur, scaleX, scaleY, rotation, lightness, chroma, hueShift, opacity, driftX, driftY, driftPeriodX, driftPeriodY, breathPeriod: Double
}
/// 雾面: four ambient lights round the page (DECISIONS 2026-12-08); colours are resolved by `mistGlow` in Theme/Oklch.swift.
enum RiffetMistGlow {
    static let breath: Double = 0.18
    static let foldedScale: Double = 0.8
    static let greyFloor: Double = 0.3
    static let clearance: CGFloat = 16
    static let warmHueFrom: Double = 15
    static let warmHueTo: Double = 100
    static let warmOpacity: Double = 0.75
    static let warmChroma: Double = 1.25
    static let warmHueShifts: [Double] = [-18, -30, 8, -12]
    static let light: [MistGlowLayer] = [
        MistGlowLayer(x: 0.08, y: 0.13, radius: 150, blur: 105, scaleX: 1.25, scaleY: 0.9, rotation: 20, lightness: 0.895, chroma: 0.05, hueShift: 0, opacity: 0.8, driftX: 22, driftY: 16, driftPeriodX: 34, driftPeriodY: 27, breathPeriod: 10),
        MistGlowLayer(x: 0.94, y: 0.72, radius: 165, blur: 110, scaleX: 1.2, scaleY: 0.85, rotation: -15, lightness: 0.905, chroma: 0.05, hueShift: -32, opacity: 0.7, driftX: 20, driftY: 18, driftPeriodX: 38, driftPeriodY: 30, breathPeriod: 11),
        MistGlowLayer(x: 1, y: 0.34, radius: 100, blur: 80, scaleX: 0.9, scaleY: 1.1, rotation: 0, lightness: 0.91, chroma: 0.05, hueShift: 28, opacity: 0.66, driftX: 14, driftY: 24, driftPeriodX: 29, driftPeriodY: 36, breathPeriod: 8.5),
        MistGlowLayer(x: 0.04, y: 0.6, radius: 90, blur: 75, scaleX: 1, scaleY: 1.15, rotation: 0, lightness: 0.915, chroma: 0.045, hueShift: 12, opacity: 0.46, driftX: 12, driftY: 20, driftPeriodX: 31, driftPeriodY: 40, breathPeriod: 9.5),
    ]
    static let dark: [MistGlowLayer] = [
        MistGlowLayer(x: 0.08, y: 0.13, radius: 150, blur: 105, scaleX: 1.25, scaleY: 0.9, rotation: 20, lightness: 0.4, chroma: 0.1, hueShift: 0, opacity: 0.62, driftX: 22, driftY: 16, driftPeriodX: 34, driftPeriodY: 27, breathPeriod: 10),
        MistGlowLayer(x: 0.94, y: 0.72, radius: 165, blur: 110, scaleX: 1.2, scaleY: 0.85, rotation: -15, lightness: 0.4, chroma: 0.095, hueShift: -32, opacity: 0.55, driftX: 20, driftY: 18, driftPeriodX: 38, driftPeriodY: 30, breathPeriod: 11),
        MistGlowLayer(x: 1, y: 0.34, radius: 100, blur: 80, scaleX: 0.9, scaleY: 1.1, rotation: 0, lightness: 0.42, chroma: 0.1, hueShift: 28, opacity: 0.5, driftX: 14, driftY: 24, driftPeriodX: 29, driftPeriodY: 36, breathPeriod: 8.5),
        MistGlowLayer(x: 0.04, y: 0.6, radius: 90, blur: 75, scaleX: 1, scaleY: 1.15, rotation: 0, lightness: 0.4, chroma: 0.09, hueShift: 12, opacity: 0.4, driftX: 12, driftY: 20, driftPeriodX: 31, driftPeriodY: 40, breathPeriod: 9.5),
    ]
}
/// The settings home's cover; `paperLight` / `paperDark` are OKLCH [lightness, chroma] (`coverPaper` in Theme/Oklch.swift).
enum RiffetSettingsCover {
    static let avatar: CGFloat = 92
    static let tabletAvatar: CGFloat = 64
    static let avatarFolded: CGFloat = 32
    static let avatarCenter: CGFloat = 54
    static let nameTop: CGFloat = 114
    static let serverTop: CGFloat = 154
    static let listTop: CGFloat = 208
    static let solid: CGFloat = 58
    static let height: CGFloat = 308
    static let fade: CGFloat = 110
    static let collapse: CGFloat = 200
    static let parallax: CGFloat = 0.5
    static let serverOut: CGFloat = 0.3
    static let nameOut: CGFloat = 0.45
    static let nameShrink: CGFloat = 0.08
    static let coverOut: CGFloat = 0.35
    static let titleIn: CGFloat = 0.65
    static let titleRise: CGFloat = 8
    static let barIn: CGFloat = 0.5
    static let paperLight: [CGFloat] = [0.91, 0.026]
    static let paperDark: [CGFloat] = [0.245, 0.026]
}
/// The side panels (mobile.md §2.7): where the server line and the cards sit.
enum RiffetSidePanes {
    static let serverTop: CGFloat = 4
    static let serverHeight: CGFloat = 56
    static let serverDot: CGFloat = 6
    static let footTop: CGFloat = 8
    static let fadeTop: CGFloat = 16
    static let fadeBottom: CGFloat = 28
    static let recentProjects: CGFloat = 7
    static let headTop: CGFloat = 16
    static let mark: CGFloat = 40
    static let avatar: CGFloat = 56
    static let titleTop: CGFloat = 12
    static let titleInset: CGFloat = 40
    static let roleInset: CGFloat = 32
    static let subtitleGap: CGFloat = 4
    static let tintSolid: CGFloat = 120
    static let tintEnd: CGFloat = 300
    static let tintLight: [CGFloat] = [0.955, 0.018]
    static let tintDark: [CGFloat] = [0.23, 0.02]
    static let tilesTop: CGFloat = 16
    static let tileHeight: CGFloat = 62
    static let tileGap: CGFloat = 8
    static let tileLabelGap: CGFloat = 5
    static let barMark: CGFloat = 22
    static let barGap: CGFloat = 10
    static let barFade: CGFloat = 16
    static let footnoteTop: CGFloat = 12
    static let sheetTop: CGFloat = 24
    static let sheetMark: CGFloat = 28
}
/// The transcript (`MOBILE_IOS_TRANSCRIPT` in mobile-styles.ts): measures in points, durations in seconds.
enum RiffetTranscript {
    static let inset: CGFloat = 18
    static let proseSize: CGFloat = 17
    static let proseLine: CGFloat = 30
    static let headingSize: CGFloat = 19
    static let headingTop: CGFloat = 24
    static let headingBottom: CGFloat = 6
    static let inlineCodeSize: CGFloat = 17
    static let paragraphGap: CGFloat = 16
    static let blockGap: CGFloat = 16
    static let turnGap: CGFloat = 32
    static let listIndent: CGFloat = 20
    static let listItemGap: CGFloat = 6
    static let listDot: CGFloat = 5
    static let quoteBar: CGFloat = 2
    static let quoteIndent: CGFloat = 12
    static let codeSize: CGFloat = 14
    static let codeLine: CGFloat = 22
    static let codePadding: CGFloat = 12
    static let codeRadius: CGFloat = 10
    static let codeLabel: CGFloat = 32
    static let codeFade: CGFloat = 36
    static let rowPitch: CGFloat = 32
    static let rowText: CGFloat = 15
    static let rowLine: CGFloat = 20
    static let rowIcon: CGFloat = 13
    static let rowIconSlot: CGFloat = 24
    static let metaGap: CGFloat = 8
    static let chevron: CGFloat = 12
    static let chevronGap: CGFloat = 4
    static let detailCode: CGFloat = 13
    static let detailLine: CGFloat = 20
    static let detailRadius: CGFloat = 10
    static let detailTop: CGFloat = 10
    static let detailSide: CGFloat = 12
    static let detailBottom: CGFloat = 12
    static let detailAbove: CGFloat = 4
    static let detailBelow: CGFloat = 8
    static let outputLines: CGFloat = 10
    static let outputFade: CGFloat = 48
    static let motion: Double = 0.35
    static let fadeIn: Double = 0.15
    static let fadeOut: Double = 0.165
    static let reducedFade: Double = 0.12
}
// END GENERATED scenes

extension View {
    /// Runs `action` once the view's size has held still: after a sheet that grows into place has finished
    /// growing, since a scroll position set on the way is measured against a size the view no longer has.
    func onSettledSize(_ action: @escaping () -> Void) -> ModifiedContent<Self, SettledSize> {
        modifier(SettledSize(action: action))
    }
}

struct SettledSize: ViewModifier {
    let action: () -> Void
    @State private var size: CGSize?
    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
            .task(id: size) {
                guard size != nil else { return }
                try? await Task.sleep(for: RiffetMotion.settle)
                if !Task.isCancelled { action() }
            }
    }
}

// MARK: - Glass

extension View {
    /// The floating material: Liquid Glass on iOS 26, a thin material with a soft lift before it.
    @ViewBuilder func riffetGlass<S: InsettableShape>(in shape: S, interactive: Bool = false, tint: Color? = nil) -> some View {
        if #available(iOS 26.0, *) {
            let glass = Glass.regular.tint(tint)
            glassEffect(interactive ? glass.interactive() : glass, in: shape)
        } else {
            background {
                shape.fill(.regularMaterial)
                if let tint { shape.fill(tint) }
            }
            .overlay(shape.strokeBorder(Color.primary.opacity(0.06), lineWidth: 0.5))
            .riffetFloatingShadow()
        }
    }

    /// The persistent home dock sits closer to the page than transient controls.
    func riffetFloatingShadow(visible: Bool = true, compact: Bool = false) -> some View {
        let scale = compact ? 0.5 : 1.0
        return shadow(color: .black.opacity(visible ? RiffetMetrics.floatingShadowOpacity * scale : 0),
                      radius: RiffetMetrics.floatingShadowRadius * scale, y: RiffetMetrics.floatingShadowY * scale)
    }

    /// Lists that sit under no bar (a sidebar below fixed rows, a popover): there is nothing for an edge effect to
    /// separate them from.
    @ViewBuilder func riffetHideTopScrollEdge() -> some View {
        if #available(iOS 26.0, *) {
            scrollEdgeEffectHidden(true, for: .top)
        } else {
            self
        }
    }

    /// A top bar the page draws itself, where a system navigation bar cannot go (ios.md §2.3). iOS 26 hands it to
    /// `safeAreaBar`, so the system puts its scroll edge effect under it as it does under a navigation bar; before,
    /// the system bar material shows while `material` is true.
    func riffetTopBar<Bar: View>(material: Bool = true, @ViewBuilder _ bar: () -> Bar) -> ModifiedContent<Self, RiffetTopBar<Bar>> {
        modifier(RiffetTopBar(material: material, bar: bar()))
    }
}

// MARK: - Edges of a reading page

struct RiffetTopBar<Bar: View>: ViewModifier {
    let material: Bool
    let bar: Bar
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.safeAreaBar(edge: .top, spacing: 0) { bar }
        } else {
            content.safeAreaInset(edge: .top, spacing: 0) {
                bar.background {
                    if material { Rectangle().fill(.bar).ignoresSafeArea(edges: .top).allowsHitTesting(false).accessibilityHidden(true) }
                }
            }
        }
    }
}

// MARK: - Press feedback

/// Rows and plain tappable areas: the press fill lands at once and fades out on release.
struct RiffetRowPressStyle: ButtonStyle {
    let radius: CGFloat
    var inset: CGFloat = 0
    @Environment(\.palette) private var palette

    static var rounded: Self { Self(radius: RiffetMetrics.rowRadius) }
    static var sidebar: Self { Self(radius: RiffetMetrics.rowRadius, inset: RiffetMetrics.floatingGap) }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(palette.press)
                    .padding(.horizontal, inset)
                    .opacity(configuration.isPressed ? 1 : 0)
                    .allowsHitTesting(false)
                    .animation(configuration.isPressed ? nil : RiffetMotion.release, value: configuration.isPressed)
            )
    }
}

/// Icon buttons, chips and inline controls: the label dims while pressed.
struct RiffetDimPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.55 : 1)
            .animation(configuration.isPressed ? nil : RiffetMotion.effects, value: configuration.isPressed)
    }
}

// MARK: - Section header

/// A list section title: label weight, the third text colour, aligned with the content column.
struct RiffetSectionHeader: View {
    let title: String
    var leading: CGFloat = RiffetMetrics.pageInset
    @Environment(\.palette) private var palette
    var body: some View {
        Text(title)
            .riffetFont(.caption, weight: .medium)
            .foregroundStyle(palette.fg3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, leading)
            .padding(.top, RiffetMetrics.groupGap + RiffetMetrics.terminalInset)
            .padding(.bottom, RiffetMetrics.terminalInset)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Chips

/// A row of filter chips; the selected fill slides between chips and takes each one's width.
struct RiffetChipBar<Value: Hashable>: View {
    struct Item: Identifiable {
        let value: Value
        let title: String
        /// An agent's mark before the title (the agents of a new task); nil for plain chips.
        var mark: String? = nil
        var id: Value { value }
    }
    let items: [Item]
    /// From the bar's ends to the first and last chip: the page's inset, or a panel's.
    var inset: CGFloat = RiffetMetrics.pageInset
    @Binding var selection: Value
    @Namespace private var indicator
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The person has scrolled the bar; it no longer re-centres on the selection when its width changes.
    @State private var scrolled = false
    var body: some View {
        ScrollViewReader { proxy in
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(items) { item in
                    let selected = item.value == selection
                    Button { selection = item.value } label: {
                        HStack(spacing: 6) {
                            if let mark = item.mark { AgentGlyph(agent: mark, size: 14, color: agentMarkColor(mark, palette)) }
                            Text(item.title)
                        }
                            .riffetFont(.label)
                            .foregroundStyle(selected ? palette.fg : palette.fg2)
                            .padding(.horizontal, RiffetMetrics.chipInset)
                            .frame(minHeight: RiffetMetrics.chipHeight)
                            .background {
                                Capsule().fill(palette.press)
                                if selected {
                                    Capsule().fill(palette.accentSoft).matchedGeometryEffect(id: "chip", in: indicator)
                                }
                            }
                            .frame(minHeight: RiffetMetrics.hitTarget)
                    }
                    .buttonStyle(RiffetDimPressStyle())
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .id(item.value)
                }
            }
            .padding(.horizontal, inset)
            .riffetAnimation(RiffetMotion.spatial, value: selection)
        }
        .scrollClipDisabled()
        // The selected chip is always in view: where the bar appears, again once it has its size (a sheet
        // grows into place), and when the selection changes. Until the person scrolls the bar themselves.
        // In place, not animated: a bar that slides after it appears reads as the panel moving.
        .onAppear { proxy.scrollTo(selection, anchor: .center) }
        .onSettledSize { if !scrolled { proxy.scrollTo(selection, anchor: .center) } }
        .onScrollPhaseChange { _, phase in if phase == .interacting { scrolled = true } }
        // A tapped chip is already where the finger is: the bar moves only as far as it takes to show a
        // chip that is cut off at an edge, instead of sliding the tapped one to the middle.
        .onChange(of: selection) { _, value in
            withAnimation(RiffetMotion.unlessReduced(RiffetMotion.spatial, reduceMotion)) { proxy.scrollTo(value) }
        }
        // Other chips are another bar: it starts from the beginning instead of keeping the last one's offset.
        .id(items.map(\.value))
        .onChange(of: items.map(\.value)) { _, _ in scrolled = false }
        }
    }
}

/// A chip that opens a menu: the task list's project filter, a settings page's scope.
/// Same capsule, height and press as `RiffetChipBar`; `leading` is an optional mark before the title.
struct RiffetMenuChip<Leading: View, Items: View>: View {
    let title: String
    var highlighted = false
    @ViewBuilder var leading: () -> Leading
    @ViewBuilder var items: () -> Items
    @Environment(\.palette) private var palette

    var body: some View {
        Menu { items() } label: {
            HStack(spacing: 6) {
                leading()
                Text(title).lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(palette.fg3)
            }
            .riffetFont(.label).foregroundStyle(highlighted ? palette.fg : palette.fg2)
            .padding(.horizontal, RiffetMetrics.chipInset).frame(minHeight: RiffetMetrics.chipHeight)
            .background(Capsule().fill(highlighted ? palette.accentSoft : palette.press))
            .frame(minHeight: RiffetMetrics.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
    }
}

/// The same chip opening a picker sheet instead of a menu (a scope with many values: projects).
struct RiffetChipButton<Leading: View>: View {
    let title: String
    var highlighted = false
    @ViewBuilder var leading: () -> Leading
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                leading()
                Text(title).lineLimit(1)
                Image(systemName: "chevron.down").riffetFont(.caption, weight: .semibold).imageScale(.small).foregroundStyle(palette.fg3)
            }
            .riffetFont(.label).foregroundStyle(highlighted ? palette.fg : palette.fg2)
            .padding(.horizontal, RiffetMetrics.chipInset).frame(minHeight: RiffetMetrics.chipHeight)
            .background(Capsule().fill(highlighted ? palette.accentSoft : palette.press))
            .frame(minHeight: RiffetMetrics.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
    }
}

/// Compact icon-only chip sharing `RiffetChipButton`'s pill and highlight state.
struct RiffetIconChipButton: View {
    let systemImage: String
    var highlighted = false
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .riffetFont(.label, weight: .medium)
                .foregroundStyle(highlighted ? palette.fg : palette.fg2)
                .frame(minWidth: RiffetMetrics.chipHeight + RiffetMetrics.floatingGap, minHeight: RiffetMetrics.chipHeight)
                .background(Capsule().fill(highlighted ? palette.accentSoft : palette.press))
                .frame(minHeight: RiffetMetrics.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
    }
}

extension RiffetChipButton where Leading == EmptyView {
    init(title: String, highlighted: Bool = false, action: @escaping () -> Void) {
        self.init(title: title, highlighted: highlighted, leading: { EmptyView() }, action: action)
    }
}

extension RiffetMenuChip where Leading == EmptyView {
    init(title: String, highlighted: Bool = false, @ViewBuilder items: @escaping () -> Items) {
        self.init(title: title, highlighted: highlighted, leading: { EmptyView() }, items: items)
    }
}

// MARK: - Agent avatar

/// A session's agent: its mark on a tinted disc.
struct AgentAvatar: View {
    let backend: String
    var size: CGFloat = RiffetMetrics.avatar
    @Environment(\.palette) private var palette

    var body: some View {
        let tint = agentMarkColor(backend, palette) ?? palette.fg2
        ZStack {
            Circle().fill(tint.opacity(0.12))
            AgentGlyph(agent: backend, size: size * 0.48, color: agentMarkColor(backend, palette))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// MARK: - Session mark

/// A conversation's leading mark in a list (mobile.md §3「会话行」, Android `SessionMark`): the bare Agent mark,
/// a ring turning round the whole mark while it runs, and on its lower right corner its task's status, cut out of
/// `cutout`. Waiting and failure are words on the row's second line, not marks.
struct SessionMark: View {
    let agent: String
    /// The status of the task the conversation works on (`WorkItemSummary.status`).
    var taskStatus: String?
    var running = false
    /// What the corner badge is cut out of: the surface the row sits on.
    var cutout: Color
    @Environment(\.palette) private var palette

    static let size: CGFloat = 28

    var body: some View {
        AgentGlyph(agent: agent, size: Self.size, color: agentMarkColor(agent, palette) ?? (agent == "droid" ? palette.fg : palette.fg2))
            .frame(width: Self.size, height: Self.size)
            // While running, a ring turns round the whole mark (4 outside it on each side), drawn outside the
            // mark's frame so the row keeps its geometry.
            .background {
                if running {
                    TurningArc(color: palette.fg3, lineWidth: 2, breathing: true)
                        .frame(width: Self.size + 8, height: Self.size + 8)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if let taskStatus {
                    ZStack {
                        Circle().fill(cutout)
                        TaskStatusIcon(status: taskStatus, background: cutout).frame(width: 14, height: 14)
                    }
                    .frame(width: 18, height: 18)
                    .offset(x: 5, y: 5)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(running ? String(localized: "运行中", bundle: .riffet) : "")
    }
}

/// A task's status (the web's `StatusIcon`, Android `TaskStatusIcon`, on the same 14-unit grid): a ring that
/// fills as the work advances, each status in its own colour. 待办 is a dashed grey ring, 进行中 half filled in
/// the accent, 暂缓 a centre dot, 待验收 three quarters in amber, 完成 a green disc with the check cut out of it in
/// `background`, 已取消 a grey slash. While a conversation of the task runs the ring is an open arc that turns.
struct TaskStatusIcon: View {
    let status: String
    var running = false
    /// What the 完成 check is cut out of: the surface the icon sits on.
    var background: Color
    @Environment(\.palette) private var palette

    var body: some View {
        let tone = self.tone
        ZStack {
            // The web's dash 24 / 10.6 on r 5.5: an open arc of about 250 degrees, round at both ends.
            if running { TurningArc(color: tone, sweep: 24 / 34.6) }
            Canvas { context, size in
                let unit = min(size.width, size.height) / 14
                let center = CGPoint(x: size.width / 2, y: size.height / 2)
                func circle(_ radius: CGFloat) -> Path {
                    Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
                }
                func wedge(_ sweep: Double) -> Path {
                    var path = Path()
                    path.move(to: center)
                    path.addArc(center: center, radius: 3.4 * unit, startAngle: .degrees(-90), endAngle: .degrees(-90 + sweep), clockwise: false)
                    path.closeSubpath()
                    return path
                }
                let ring = StrokeStyle(lineWidth: 1.25 * unit)
                if !running && status != "done" {
                    if Self.solidRings.contains(status) { context.stroke(circle(5.5 * unit), with: .color(tone), style: ring) }
                    else { context.stroke(circle(5.5 * unit), with: .color(tone), style: StrokeStyle(lineWidth: 1.25 * unit, dash: [1.4 * unit, 2 * unit])) }
                }
                switch status {
                case "doing": context.fill(wedge(180), with: .color(tone))
                case "watching": context.fill(circle(2 * unit), with: .color(tone))
                case "review": context.fill(wedge(270), with: .color(tone))
                case "done":
                    if !running { context.fill(circle(6.1 * unit), with: .color(tone)) }
                    var check = Path()
                    check.move(to: CGPoint(x: 4.5 * unit, y: 7.2 * unit))
                    check.addLine(to: CGPoint(x: 6.2 * unit, y: 8.9 * unit))
                    check.addLine(to: CGPoint(x: 9.6 * unit, y: 5.4 * unit))
                    context.stroke(check, with: .color(running ? tone : background), style: StrokeStyle(lineWidth: 1.3 * unit, lineCap: .round, lineJoin: .round))
                case "cancelled":
                    var slash = Path()
                    slash.move(to: CGPoint(x: 4.6 * unit, y: 9.4 * unit))
                    slash.addLine(to: CGPoint(x: 9.4 * unit, y: 4.6 * unit))
                    context.stroke(slash, with: .color(tone), style: StrokeStyle(lineWidth: 1.25 * unit, lineCap: .round))
                default: break
                }
            }
        }
        .accessibilityElement()
        .accessibilityLabel(running ? "\(Self.label(status)) · \(String(localized: "运行中", bundle: .riffet))" : Self.label(status))
    }

    private var tone: Color {
        switch status {
        case "doing": palette.accent
        case "watching": palette.fg3
        case "review": palette.warning
        case "done": palette.success
        default: palette.fg4
        }
    }

    /// The statuses with a solid ring; 待办 (and an unknown status) has the dashed one, 完成 none.
    private static let solidRings: Set<String> = ["doing", "watching", "review", "cancelled"]

    /// A task's status word (the web's `useStatusLabel`); an unknown value reads as 待办.
    static func label(_ status: String) -> String {
        switch status {
        case "doing": String(localized: "进行中", bundle: .riffet)
        case "watching": String(localized: "暂缓", bundle: .riffet)
        case "review": String(localized: "待验收", bundle: .riffet)
        case "done": String(localized: "完成", bundle: .riffet)
        case "cancelled": String(localized: "已取消", bundle: .riffet)
        default: String(localized: "待办", bundle: .riffet)
        }
    }
}

// MARK: - Composer parts

/// The composer's send-settings label: an optional icon or the context ring before the model name, plain
/// text with no fill or arrow, since the composer has little room. The icon is the agent's mark where
/// the agent is still being chosen, a plain symbol for a quick chat; inside a conversation the context
/// ring leads instead, once the agent has reported how full its window is. While the catalog loads the
/// icon turns into a spinner, and into a warning when the catalog could not be read; without an icon
/// those follow the model name. Either way the name never shifts.
struct RiffetModelLabel: View {
    enum Icon { case none, agent(String), symbol(String) }
    let title: String
    var icon: Icon = .none
    /// How full the context window is (0…1), shown as a ring before the model name; nil draws no ring.
    var context: Double? = nil
    var loading = false
    var failed = false
    let action: () -> Void
    @Environment(\.palette) private var palette

    private var leading: Bool { if case .none = icon { false } else { true } }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if leading {
                    if failed || loading { status }
                    else {
                        switch icon {
                        case .none: EmptyView()
                        case let .agent(backend): AgentGlyph(agent: backend, size: 14, color: agentMarkColor(backend, palette)).frame(width: 16, height: 16)
                        case let .symbol(name): Image(systemName: name).font(.system(size: 13, weight: .medium)).frame(width: 16, height: 16)
                        }
                    }
                }
                if let context { RiffetContextRing(ratio: context) }
                Text(title).riffetFont(.label).lineLimit(1).truncationMode(.middle)
                if !leading, failed || loading { status }
            }
            .foregroundStyle(palette.fg2)
            .padding(.horizontal, 6)
            .frame(minHeight: RiffetMetrics.hitTarget)
        }
        .buttonStyle(RiffetDimPressStyle())
    }

    @ViewBuilder private var status: some View {
        if failed { Image(systemName: "exclamationmark.triangle").foregroundStyle(palette.warning).font(.system(size: 13, weight: .medium)).frame(width: 16, height: 16) }
        else { ProgressView().controlSize(.mini).frame(width: 16, height: 16) }
    }
}

/// How full the agent's context window is: a ring that fills clockwise from the top, neutral until 75%,
/// `warning` from 75%, `danger` from 90% (Android's `ContextRing`). Drawn only from a reported value.
struct RiffetContextRing: View {
    let ratio: Double
    /// The square it sits in; the ring keeps a point clear on each side, like the label's other icons.
    var size: CGFloat = 16
    @Environment(\.palette) private var palette
    private var tone: Color { ratio >= 0.9 ? palette.danger : ratio >= 0.75 ? palette.warning : palette.fg2 }
    var body: some View {
        let line = (size - 2) * 2.5 / 16
        ZStack {
            Circle().stroke(palette.lineStrong, lineWidth: line)
            Circle().trim(from: 0, to: min(max(ratio, 0), 1))
                .stroke(tone, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .padding(1 + line / 2)
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The composer's round send button: primary when there is something to send, a quiet disc when not.
/// `stop` turns it into the stop control of a running turn; `symbol` and `busy` make it voice input's done.
struct RiffetSendButton: View {
    var enabled: Bool
    var stop = false
    var symbol = "arrow.up"
    var busy = false
    let action: () -> Void
    @Environment(\.palette) private var palette
    var body: some View {
        Button(action: action) {
            ZStack {
                if stop {
                    Circle().stroke(palette.danger, lineWidth: 1.5)
                    RoundedRectangle(cornerRadius: 2.5, style: .continuous).fill(palette.danger).frame(width: 11, height: 11)
                } else {
                    Circle().fill(enabled || busy ? palette.primary : palette.press)
                    if busy { ProgressView().controlSize(.small).tint(palette.primaryFg) }
                    else {
                        Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(enabled ? palette.primaryFg : palette.fg4)
                    }
                }
            }
            .frame(width: RiffetMetrics.sendButton, height: RiffetMetrics.sendButton)
            .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
            .animation(RiffetMotion.effects, value: enabled)
        }
        .buttonStyle(RiffetDimPressStyle())
        .disabled(!enabled && !stop)
    }
}

extension View {
    /// The team composer shares its surface with the tabs. A standalone composer draws its own.
    func riffetComposerSurface(plain: Bool = false) -> some View {
        modifier(RiffetComposerSurface(plain: plain))
    }
}

private struct RiffetComposerSurface: ViewModifier {
    let plain: Bool
    @Environment(\.padLayout) private var padLayout
    @Environment(\.colorScheme) private var scheme
    @Environment(\.palette) private var palette

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.composerRadius, style: .continuous)
        if plain {
            content
        } else if !padLayout.isTablet {
            content.clipShape(shape).background { shape.riffetDockSurface(palette) }
        } else if #available(iOS 26.0, *) {
            content.clipShape(shape)
                .riffetGlass(in: shape, tint: scheme == .dark ? palette.bgElevated.opacity(0.55) : nil)
        } else {
            content.riffetGlass(in: shape)
        }
    }
}
