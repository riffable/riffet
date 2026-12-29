import AppKit
import SwiftUI
import RiffetKit

/// The fill of a row of the drawn sidebar: a block when picked, a lighter one under the pointer.
/// An inactive window softens the picked wash to the hover tone, as AppKit's source lists do.
@MainActor
func rowFill(_ palette: Palette, selected: Bool, hovering: Bool, appearsActive: Bool) -> Color {
    if selected { return appearsActive ? palette.bgActive : palette.bgHover }
    return hovering ? palette.bgHover : .clear
}

/// The icon column every row shares, and the row's inset: navigation, project and conversation titles
/// all start 32 in (patterns.md 「侧栏导航」).
let iconColumn: CGFloat = 16
let rowInset: CGFloat = Space.sm
let sidebarHorizontalInset: CGFloat = Space.sm

/// An icon and a title in the main actions: new conversation, pages, menus.
struct CustomNavRow: View {
    let symbol: String
    let title: String
    var selected = false
    var anchor: MenuAnchor?
    /// A status at the end of the row, such as the assistant's conversation running.
    var mark: AnyView?
    let style: StyleSpec
    let action: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    var body: some View {
        let activeSelection = selected && appearsActive
        Button(action: action) {
            HStack(spacing: Space.sm) {
                // A symbol's box is 1.26× its font: 12pt draws the web's 15px nav glyph.
                Image(icon: symbol)
                    .font(.riffet(size: S(style.text.body - 1), weight: activeSelection ? .medium : .regular))
                    .environment(\.locale, .iconGlyphs)
                    .frame(width: iconColumn)
                // Unselected, the actions recede a step as the conversations do (web `sidebarNavRow`).
                Text(title)
                    .font(.riffet(size: S(style.text.sidebar), weight: activeSelection ? .medium : .regular))
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let mark { mark }
            }
            .foregroundStyle(activeSelection || hovering ? palette.fg : palette.fg2)
            .padding(.horizontal, rowInset)
            .frame(maxWidth: .infinity, minHeight: style.layout.sidebarRow, maxHeight: style.layout.sidebarRow, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .fill(rowFill(palette, selected: selected, hovering: hovering, appearsActive: appearsActive))
            )
            .animation(reduceMotion ? nil : Motion.fast, value: hovering)
            .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background { if let anchor { MenuAnchorView(anchor: anchor) } }
        .onHover { hovering = $0 }
    }
}

/// A quiet row under a list: 展开其余 N 个会话, 显示更多.
struct CustomLinkRow: View {
    let symbol: String?
    let title: String
    let style: StyleSpec
    let action: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    var body: some View {
        let isHovered = hovering
        Button(action: action) {
            HStack(spacing: Space.sm) {
                if let symbol {
                    Image(icon: symbol)
                        .font(.riffet(size: S(style.text.label), weight: .medium))
                        .foregroundStyle(palette.fg4)
                        .frame(width: iconColumn)
                }
                Text(title)
                    .font(.riffet(size: S(style.text.secondary)))
                    .foregroundStyle(isHovered ? palette.fg2 : palette.fg3)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, rowInset)
            .frame(maxWidth: .infinity, minHeight: style.layout.sidebarRow, maxHeight: style.layout.sidebarRow, alignment: .leading)
            .animation(reduceMotion ? nil : Motion.fast, value: isHovered)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

/// Top-level headings share one text style and row geometry, including the collapsible team.
struct CustomSectionTitle<Trailing: View>: View {
    let title: String
    let style: StyleSpec
    var collapsed: Binding<Bool>? = nil
    @ViewBuilder let trailing: Trailing
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: Space.sm) {
            if let collapsed {
                Button { collapsed.wrappedValue.toggle() } label: { heading }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(.isHeader)
            } else {
                heading.accessibilityAddTraits(.isHeader)
            }
            trailing
        }
        .padding(.trailing, Space.xs)
        .frame(height: style.layout.sidebarRow)
        .contentShape(Rectangle())
    }

    private var heading: some View {
        HStack(spacing: Space.xs) {
            Text(title)
                .font(.riffet(size: S(style.text.sidebar), weight: .medium))
                .tracking(0.25)
            if let collapsed {
                Image(icon: "chevron.right")
                    .font(.riffet(size: S(style.text.label - 2), weight: .medium))
                    .rotationEffect(.degrees(collapsed.wrappedValue ? 0 : 90))
                    .animation(reduceMotion ? nil : Motion.fast, value: collapsed.wrappedValue)
                    .accessibilityHidden(true)
            }
            Spacer(minLength: 0)
        }
        .foregroundStyle(palette.fg3)
        .padding(.leading, rowInset)
        .frame(maxHeight: .infinity)
        .contentShape(Rectangle())
    }
}

/// Caps a child's width without stretching it past its ideal width (CSS `max-width`).
private struct MaxWidth: Layout {
    let limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let cap = proposal.width.map { min($0, limit) } ?? limit
        return child.sizeThatFits(ProposedViewSize(width: cap, height: proposal.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

/// Thin per-row wrapper so `CustomSidebar.body` does not read selection state (`selected`, `picked`),
/// `minute` (30s clock), or per-row lookups for all rows when only one row's selection changes.
struct SidebarSessionRow: View {
    let workbench: Workbench
    let session: Session
    let showProject: Bool
    let style: StyleSpec
    var title: String? = nil
    var quiet = false
    let onRename: () -> Void
    let onEditTags: () -> Void

    var body: some View {
        let projectId = nativeString(session.projectId)
        let sessionId = nativeString(session.id)
        let projectName: String? = showProject ? workbench.sidebar.originProjectNames[projectId] : nil
        let rawProjectName: String? = workbench.sidebar.originRawProjectNames[projectId]
        let serverBadge = workbench.sidebar.serverBadges[sessionId]
        let rowServerBadge: ServerBadgeInfo? = serverBadge?.id != workbench.sidebar.serverFilter ? serverBadge : nil
        let taskStatus = session.workItemId.flatMap { workbench.sidebar.taskStatuses[nativeString($0)] }
        CustomSessionRow(
            workbench: workbench,
            session: session,
            title: title,
            quiet: quiet,
            info: {
                let now = Int64(workbench.minute.timeIntervalSince1970 * 1000)
                return sessionHoverInfo(session: session, project: rawProjectName, server: serverBadge, models: workbench.catalogs.cached(for: session)?.models ?? [], now: now)
            },
            selected: workbench.sidebarRowSelected(session),
            taskStatus: taskStatus,
            projectName: projectName,
            serverBadge: rowServerBadge,
            style: style,
            menu: { workbench.sidebarRowMenu(for: session, rename: onRename, editTags: onEditTags) },
            hover: { hovering in workbench.hover(sessionId: session.id, entered: hovering) },
            open: { workbench.sidebar.pick(session.id) }
        )
        .equatable()
    }
}

/// One conversation. Rows compare by what they show, so re-rendering the list re-draws only the
/// rows that changed.
struct CustomSessionRow: View, Equatable {
    let workbench: Workbench
    let session: Session
    /// What the row says instead of the conversation's title, such as 主对话 under a team member.
    var title: String? = nil
    /// One step quieter at rest: the rows listed under a team member.
    var quiet = false
    /// The hover card's text, composed only as the card is about to show.
    let info: () -> SessionHoverInfo
    let selected: Bool
    /// The status of the task the conversation belongs to, drawn in the leading slot.
    let taskStatus: String?
    /// The project name in the time layout, where projects share one list. It comes up over the
    /// title's end under the pointer, so the title keeps the whole row at rest and never reflows.
    var projectName: String? = nil
    /// Linked server badge for remote conversations; nil for the entry server.
    var serverBadge: ServerBadgeInfo? = nil
    let style: StyleSpec
    let menu: () -> SessionRowMenu
    let hover: (Bool) -> Void
    let open: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var anchorBox = HoverAnchorBox()
    @State private var hovering = false

    static func == (lhs: CustomSessionRow, rhs: CustomSessionRow) -> Bool {
        lhs.workbench === rhs.workbench && lhs.session == rhs.session && lhs.title == rhs.title && lhs.quiet == rhs.quiet && lhs.selected == rhs.selected && lhs.taskStatus == rhs.taskStatus
            && lhs.projectName == rhs.projectName && lhs.serverBadge == rhs.serverBadge && lhs.style == rhs.style
    }

    var body: some View {
        let activeSelection = selected && appearsActive
        let isHovered = hovering
        let place = projectName.flatMap { $0.isEmpty ? nil : $0 }
        Button(action: open) {
            HStack(spacing: Space.sm) {
                SessionLeadingMark(session: session, unread: !selected && UnreadStore.shared.isUnread(session), taskStatus: taskStatus)
                    .frame(width: iconColumn)
                // The title takes every point the project name and time leave; a spacer beside it would add its own gap.
                // Only apply the trailing fade mask on the single hovered row showing a project name;
                // keeping `.mask` on every idle row forces hundreds of offscreen compositing passes.
                titleText(activeSelection: activeSelection, isHovered: isHovered, place: place)
                if let serverBadge {
                    HStack(spacing: Space.xs) {
                        serverBadgeView(serverBadge)
                        trailing
                    }
                } else {
                    trailing
                }
            }
            .padding(.horizontal, rowInset)
            .frame(maxWidth: .infinity, minHeight: style.layout.sidebarRow, maxHeight: style.layout.sidebarRow, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .fill(rowFill(palette, selected: selected, hovering: isHovered, appearsActive: appearsActive))
            )
            .animation(reduceMotion ? nil : Motion.fast, value: isHovered)
            .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .sessionRowHover(box: anchorBox, info: info) { entered in
            hovering = entered
            hover(entered)
        }
        .contextMenu { SessionRowMenuItems(session: session, menu: menu()) }
    }

    @ViewBuilder
    private func titleText(activeSelection: Bool, isHovered: Bool, place: String?) -> some View {
        let label = Text(title ?? (session.shownTitle.isEmpty ? String(localized: "新会话") : session.shownTitle))
            .font(.riffet(size: S(style.text.sidebar), weight: activeSelection ? .medium : .regular))
            .lineLimit(1)
            .truncationMode(.tail)
            .foregroundStyle(session.archivedAt != nil || (quiet && !selected && !isHovered) ? palette.fg3 : activeSelection || isHovered ? palette.fg : palette.fg2)
            .frame(maxWidth: .infinity, alignment: .leading)
        if isHovered, let place {
            label
                .mask {
                    HStack(spacing: 0) {
                        Rectangle()
                        LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: Space.lg)
                        placeLabel(place).hidden()
                    }
                }
                .overlay(alignment: .trailing) { placeLabel(place) }
        } else {
            label
        }
    }

    private func placeLabel(_ place: String) -> some View {
        MaxWidth(limit: style.layout.sidebarWidth * 0.3) {
            Text(place)
                .font(.riffet(size: S(style.text.label)))
                .foregroundStyle(palette.fg4)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.leading, Space.xs)
    }

    /// Quiet link mark for remote conversations in mixed lists (`docs/SERVER-LINKS.md §10`).
    /// Full server name and offline status live in `SessionHoverCard`, keeping narrow sidebars readable.
    private func serverBadgeView(_ badge: ServerBadgeInfo) -> some View {
        let tint = badge.offline ? palette.warning : palette.fg4
        return Image(icon: "link")
            .font(.riffet(size: S(style.text.label)))
            .foregroundStyle(tint)
            .accessibilityLabel(badge.label)
    }

    /// The time, or 待确认 while the agent waits for the reader.
    @ViewBuilder private var trailing: some View {
        if session.state == .waiting {
            Text("待确认")
                .font(.riffet(size: S(style.text.label)))
                .foregroundStyle(appearsActive ? palette.warning : palette.fg3)
                .lineLimit(1)
                .fixedSize()
        } else {
            SessionActivityLabel(workbench: workbench, session: session, style: style)
        }
    }
}

/// Leaf view that observes `workbench.minute` on its own, so the 30-second relative-time tick
/// updates only the trailing text without re-evaluating every sidebar row.
private struct SessionActivityLabel: View {
    let workbench: Workbench
    let session: Session
    let style: StyleSpec
    @Environment(\.palette) private var palette

    var body: some View {
        let now = Int64(workbench.minute.timeIntervalSince1970 * 1000)
        if let activity = relativeLabel(value: activityAt(session: session), now: now) {
            Text(activity)
                .font(.riffet(size: S(style.text.label)))
                .monospacedDigit()
                .foregroundStyle(palette.fg4)
                .lineLimit(1)
                .fixedSize()
        }
    }
}

/// Attention counts aggregated across a project's visible conversations, shown when the project row is collapsed.
struct ProjectRowSummary: Equatable {
    var waitingCount = 0
    var runningCount = 0
    var unreadCount = 0

    var hasActivity: Bool { waitingCount > 0 || runningCount > 0 || unreadCount > 0 }
}
