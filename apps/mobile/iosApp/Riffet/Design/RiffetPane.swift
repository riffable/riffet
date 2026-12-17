import SwiftUI

// The right panel's own parts (mobile.md §2.7, Android `ui/app/PaneParts.kt`): the list it stands on, the centred
// identity head that folds into the bar, the destination tiles, the status mark of a listed item,
// its row, and the footnote. Everything else in the panel is the page's grouped list (`Section`, `RiffetSectionTitle`,
// `RiffetValueRow`). Where things sit comes from `RiffetSidePanes` (`MOBILE_SIDE_PANES`).

/// Whether the panel's title has gone under the bar. A reference, so the positions written on every frame of a scroll
/// redraw nothing; only a change of `folded` redraws the bar.
@Observable final class RiffetPaneScroll {
    var folded = false
    /// The bar's lower edge and the title's, in the list's own space; written while scrolling, not observed.
    @ObservationIgnored var barBottom: CGFloat = 0
    @ObservationIgnored var titleBottom: CGFloat = .greatestFiniteMagnitude

    /// The list's coordinate space, which the head's title measures itself in.
    static let space = "riffetPane"

    func refold() {
        let next = titleBottom < barBottom
        if next != folded { folded = next }
    }
}

/// The panel's list: the page's grouped list on the sheet's own material (iOS has no theme paper on a panel, ios.md §2.3).
/// `sidebar` is the iPad's column, on the sidebar's floor with its rows.
struct RiffetPaneList: View {
    private let content: AnyView
    let scroll: RiffetPaneScroll
    var sidebar = false
    @Environment(\.palette) private var palette

    init<Content: View>(scroll: RiffetPaneScroll, sidebar: Bool = false, @ViewBuilder content: () -> Content) {
        self.scroll = scroll; self.sidebar = sidebar; self.content = AnyView(content())
    }

    var body: some View {
        List {
            Group { content }
                .listRowBackground(sidebar ? palette.groupedRow : palette.paneCard)
                .listRowSeparator(.hidden)
        }
        .listStyle(.insetGrouped)
        .riffetCardCorners()
        .listSectionSpacing(.compact)
        .contentMargins(.top, 0, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .coordinateSpace(.named(RiffetPaneScroll.space))
        .onGeometryChange(for: CGFloat.self) { proxy in proxy.safeAreaInsets.top } action: { bar in
            scroll.barBottom = bar
            scroll.refold()
        }
        .background { if sidebar { palette.bgSidebar.ignoresSafeArea() } }
        .environment(\.defaultMinListRowHeight, RiffetMetrics.settingsRowHeight)
    }
}

/// The panel's head: [mark] centred, the whole title under it (wrapping, centred), then one line of state · model or a
/// member's 职责. The first row of a `RiffetPaneList`; its title's lower edge folds the bar.
struct RiffetPaneIdentity<Mark: View>: View {
    let title: String
    let subtitle: String?
    let scroll: RiffetPaneScroll
    @ViewBuilder let mark: () -> Mark
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            mark().accessibilityHidden(true)
            Text(title).riffetFont(.barTitle).foregroundStyle(palette.fg).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, RiffetSidePanes.titleInset - RiffetMetrics.groupInset)
                .padding(.top, RiffetSidePanes.titleTop)
                .onGeometryChange(for: CGFloat.self) { proxy in proxy.frame(in: .named(RiffetPaneScroll.space)).maxY } action: { bottom in
                    scroll.titleBottom = bottom
                    scroll.refold()
                }
            if let subtitle, !subtitle.isEmpty {
                Text(subtitle).riffetFont(.caption).foregroundStyle(palette.fg2).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, RiffetSidePanes.roleInset - RiffetMetrics.groupInset)
                    .padding(.top, RiffetSidePanes.subtitleGap)
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
    }
}

/// The head folded into the bar: the small mark and the title on one line, in once the title has gone under the bar.
struct RiffetPaneBarTitle<Mark: View>: View {
    let title: String
    let scroll: RiffetPaneScroll
    @ViewBuilder let mark: () -> Mark
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        HStack(spacing: RiffetSidePanes.barGap) {
            mark().frame(width: RiffetSidePanes.barMark, height: RiffetSidePanes.barMark)
            Text(title).riffetFont(.barTitle).foregroundStyle(palette.fg).lineLimit(1)
        }
        .opacity(scroll.folded ? 1 : 0)
        .animation(RiffetMotion.unlessReduced(RiffetMotion.effects, reduceMotion), value: scroll.folded)
        .accessibilityHidden(!scroll.folded)
    }
}

/// The right panel's destinations: up to four separate rounded tiles of equal width, a symbol over a word. The only
/// tiles in the panel; everything rarer is in the bar's ⋯.
struct RiffetPaneTiles: View {
    let actions: [RiffetPaneAction]
    /// On iPad's column: the column's rows, not a sheet's cards.
    var sidebar = false
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: RiffetSidePanes.tileGap) {
            ForEach(actions.prefix(4)) { item in
                Button(action: item.action) {
                    VStack(spacing: RiffetSidePanes.tileLabelGap) {
                        Image(systemName: item.symbol).riffetFont(.barTitle, weight: .regular)
                        Text(item.title).riffetFont(.caption).lineLimit(1)
                    }
                    .foregroundStyle(palette.fg)
                    .frame(maxWidth: .infinity, minHeight: RiffetSidePanes.tileHeight)
                    .background(sidebar ? palette.groupedRow : palette.paneCard,
                                in: RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous))
                    .contentShape(RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous))
                }
                .buttonStyle(RiffetRowPressStyle(radius: RiffetMetrics.groupRadius))
                .disabled(!item.enabled)
                .opacity(item.enabled ? 1 : 0.4)
                .accessibilityLabel(item.title)
            }
        }
        .padding(.top, RiffetSidePanes.tilesTop)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
    }
}

/// What a listed item is doing, in the row's leading slot: the session list's turning accent arc, a quiet check, or a failure.
struct RiffetPaneStatusMark: View {
    enum Status { case running, done, failed }
    let status: Status
    @Environment(\.palette) private var palette
    var body: some View {
        Group {
            switch status {
            case .running: RunningArc(color: palette.accent).padding(RiffetMetrics.terminalInset / 2)
            case .done: Image(systemName: "checkmark").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg3)
            case .failed: Image(systemName: "exclamationmark.circle").riffetFont(.label, weight: .regular).foregroundStyle(palette.danger)
            }
        }
        .frame(width: RiffetSidePanes.barMark, height: RiffetSidePanes.barMark)
        .accessibilityHidden(true)
    }
}

/// A subagent, task or member conversation in the panel: the status mark, a title of up to two lines (a sentence, which
/// one line would cut to a few words), and its time at the end.
struct RiffetPaneItemLabel: View {
    let status: RiffetPaneStatusMark.Status
    let title: String
    var subtitle: String? = nil
    var value: String? = nil
    @Environment(\.palette) private var palette
    var body: some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            RiffetPaneStatusMark(status: status)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            Spacer(minLength: RiffetMetrics.floatingGap)
            if let value { Text(value).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit().lineLimit(1) }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// Uniform symbol in a panel row's 22pt leading slot (Android `PaneIcon`).
struct RiffetPaneIcon: View {
    let symbol: String
    var color: Color? = nil
    @Environment(\.palette) private var palette
    var body: some View {
        Image(systemName: symbol)
            .riffetFont(.label, weight: .regular)
            .foregroundStyle(color ?? palette.fg3)
            .frame(width: RiffetSidePanes.barMark, height: RiffetSidePanes.barMark)
            .accessibilityHidden(true)
    }
}

/// Standard trailing disclosure chevron for panel rows (small, right-aligned, `fg4`).
struct RiffetPaneChevron: View {
    @Environment(\.palette) private var palette
    var body: some View {
        Image(systemName: "chevron.right")
            .riffetFont(.caption, weight: .semibold)
            .foregroundStyle(palette.fg4)
            .accessibilityHidden(true)
    }
}

/// Unified row inside `RiffetPaneList` (iOS counterpart of Android `PaneRow`): locks every card's
/// leading mark into one 22pt (`RiffetSidePanes.barMark`) column, enforces 16pt horizontal insets and
/// 52pt minimum height on both tappable and static rows, spaces two-line rows consistently, and always
/// places disclosure chevrons on the trailing edge.
struct RiffetPaneRow<Leading: View, Trailing: View>: View {
    let title: String
    var titleColor: Color? = nil
    var titleLines: Int = 1
    var subtitle: String? = nil
    var subtitleLines: Int = 1
    var subtitleTruncation: Text.TruncationMode = .tail
    var value: String? = nil
    var valueColor: Color? = nil
    var chevron: Bool = false
    var first: Bool = false
    var last: Bool = false
    var enabled: Bool = true
    var dimWhenDisabled: Bool = false
    var action: (() -> Void)? = nil
    @ViewBuilder let leading: () -> Leading
    @ViewBuilder let trailing: () -> Trailing
    @Environment(\.palette) private var palette

    private var hasSubtitle: Bool { subtitle?.isEmpty == false }

    var body: some View {
        if let action {
            Button(action: action) { rowContent }
                .riffetGroupedPress(first: first, last: last)
                .disabled(!enabled)
                .opacity(!enabled && dimWhenDisabled ? 0.5 : 1)
        } else {
            rowContent
                .frame(maxWidth: .infinity, minHeight: RiffetMetrics.settingsRowHeight, alignment: .leading)
                .listRowInsets(EdgeInsets(top: 0, leading: RiffetMetrics.groupInset, bottom: 0, trailing: RiffetMetrics.groupInset))
                .accessibilityElement(children: .combine)
        }
    }

    private var rowContent: some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            leading()
                .frame(width: RiffetSidePanes.barMark, height: RiffetSidePanes.barMark)
            VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap / 2) {
                Text(title)
                    .riffetFont(.body)
                    .foregroundStyle(titleColor ?? palette.fg)
                    .monospacedDigit()
                    .lineLimit(titleLines)
                    .fixedSize(horizontal: false, vertical: titleLines > 1)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(subtitleLines)
                        .truncationMode(subtitleTruncation)
                        .fixedSize(horizontal: false, vertical: subtitleLines > 1)
                }
            }
            .layoutPriority(hasSubtitle ? 0 : 1)
            Spacer(minLength: RiffetMetrics.floatingGap)
            trailing()
            if let value, !value.isEmpty {
                Text(value)
                    .riffetFont(.caption)
                    .foregroundStyle(valueColor ?? palette.fg3)
                    .monospacedDigit()
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            if chevron { RiffetPaneChevron() }
        }
        .padding(.vertical, hasSubtitle ? RiffetMetrics.floatingGap : 0)
        .contentShape(Rectangle())
    }
}

extension RiffetPaneRow where Trailing == EmptyView {
    init(
        title: String,
        titleColor: Color? = nil,
        titleLines: Int = 1,
        subtitle: String? = nil,
        subtitleLines: Int = 1,
        subtitleTruncation: Text.TruncationMode = .tail,
        value: String? = nil,
        valueColor: Color? = nil,
        chevron: Bool = false,
        first: Bool = false,
        last: Bool = false,
        enabled: Bool = true,
        dimWhenDisabled: Bool = false,
        action: (() -> Void)? = nil,
        @ViewBuilder leading: @escaping () -> Leading
    ) {
        self.init(
            title: title, titleColor: titleColor, titleLines: titleLines,
            subtitle: subtitle, subtitleLines: subtitleLines, subtitleTruncation: subtitleTruncation,
            value: value, valueColor: valueColor, chevron: chevron,
            first: first, last: last, enabled: enabled, dimWhenDisabled: dimWhenDisabled,
            action: action, leading: leading, trailing: { EmptyView() }
        )
    }
}

/// "全部 N 个" / "查看全部 N 个" disclosure row at the bottom of a truncated panel section.
struct RiffetPaneMoreRow: View {
    let title: String
    var first: Bool = false
    var last: Bool = true
    let action: () -> Void
    @Environment(\.palette) private var palette
    var body: some View {
        Button(action: action) {
            HStack(spacing: RiffetMetrics.floatingGap) {
                Text(title).riffetFont(.body).foregroundStyle(palette.fg)
                Spacer(minLength: RiffetMetrics.floatingGap)
                RiffetPaneChevron()
            }
            .contentShape(Rectangle())
        }
        .riffetGroupedPress(first: first, last: last)
    }
}

/// The line under the panel's last card: when the object was made and last moved.
struct RiffetPaneFootnote: View {
    let text: String
    @Environment(\.palette) private var palette
    var body: some View {
        Text(text).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, RiffetMetrics.groupInset)
            .padding(.top, RiffetSidePanes.footnoteTop - RiffetMetrics.groupGap)
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
    }
}

extension Palette {
    /// A card on a sheet's material: the page's card grey in light, which reads on both the light glass and the opaque
    /// full-height sheet; in dark a lift of the text colour, since every solid surface disappears into the dark glass.
    var paneCard: Color {
        let values = values
        return Color(uiColor: UIColor { traits in
            let rgba = traits.userInterfaceStyle == .dark ? values.dark.fg.withAlpha(0.08) : values.light.bgSubtle
            return UIColor(red: CGFloat(rgba.red), green: CGFloat(rgba.green), blue: CGFloat(rgba.blue), alpha: CGFloat(rgba.alpha))
        })
    }
}
