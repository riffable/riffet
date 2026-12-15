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

/// An icon and a title in the main actions: new conversation, search, pages, menus.
struct CustomNavRow: View {
    let symbol: String
    let title: String
    var trailing: String?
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
                if let trailing {
                    Text(trailing).font(.riffet(size: S(style.text.label))).foregroundStyle(palette.fg4)
                }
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

/// The label over a list or a time band: small, quiet, with optional trailing buttons.
struct CustomSectionTitle<Trailing: View>: View {
    let title: String
    let style: StyleSpec
    /// When true, trailing buttons reveal only while the pointer is on the row.
    var buttonsOnHover = false
    var topPadding: CGFloat = Space.md
    @ViewBuilder let trailing: Trailing
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    var body: some View {
        let isHovered = hovering
        HStack(spacing: Space.sm) {
            Text(title)
                .font(.riffet(size: S(style.text.label), weight: .medium))
                .tracking(0.25)
                .foregroundStyle(palette.fg4)
            Spacer(minLength: 0)
            trailing
                .opacity(!buttonsOnHover || isHovered ? 1 : 0)
                .animation(reduceMotion ? nil : Motion.fast, value: isHovered)
        }
        .padding(.leading, rowInset)
        .padding(.trailing, Space.xs)
        .padding(.top, topPadding)
        .frame(height: style.layout.sidebarRow)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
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

/// One conversation. Rows compare by what they show, so re-rendering the list re-draws only the
/// rows that changed.
struct CustomSessionRow: View, Equatable {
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
    /// The relative time at the trailing edge; 待确认 takes its place while the agent waits.
    let activity: String?
    let style: StyleSpec
    let menu: SessionRowMenu
    let hover: (Bool) -> Void
    let open: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var anchorBox = HoverAnchorBox()
    @State private var hovering = false

    static func == (lhs: CustomSessionRow, rhs: CustomSessionRow) -> Bool {
        lhs.session == rhs.session && lhs.title == rhs.title && lhs.quiet == rhs.quiet && lhs.selected == rhs.selected && lhs.taskStatus == rhs.taskStatus
            && lhs.projectName == rhs.projectName && lhs.serverBadge == rhs.serverBadge && lhs.activity == rhs.activity && lhs.style == rhs.style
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
                Text(title ?? (session.shownTitle.isEmpty ? String(localized: "新会话") : session.shownTitle))
                    .font(.riffet(size: S(style.text.sidebar), weight: activeSelection ? .medium : .regular))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .foregroundStyle(session.archivedAt != nil || (quiet && !selected && !isHovered) ? palette.fg3 : activeSelection || isHovered ? palette.fg : palette.fg2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .mask {
                        // The title fades out under the project name; a hidden copy of the name sizes the gap, so nothing is measured.
                        ZStack {
                            HStack(spacing: 0) {
                                Rectangle()
                                if let place {
                                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: Space.lg)
                                    placeLabel(place).hidden()
                                }
                            }
                            Rectangle().opacity(isHovered ? 0 : 1)
                        }
                    }
                    .overlay(alignment: .trailing) {
                        if let place { placeLabel(place).opacity(isHovered ? 1 : 0) }
                    }
                if let serverBadge {
                    serverBadgeView(serverBadge)
                }
                trailing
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
        .contextMenu { SessionRowMenuItems(session: session, menu: menu) }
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

    /// Quiet link icon when 1 peer exists, or short alias pill when 2+ peers exist (`docs/SERVER-LINKS.md §10`).
    /// Full server name and offline status live in `SessionHoverCard`, so the row never pops two overlays.
    @ViewBuilder private func serverBadgeView(_ badge: ServerBadgeInfo) -> some View {
        let tint = badge.offline ? palette.warning : palette.fg4
        if badge.multiPeer {
            MaxWidth(limit: Space.xxl * 2) {
                Text(badge.alias)
                    .font(.riffet(size: S(style.text.label), design: .monospaced))
                    .foregroundStyle(tint)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.horizontal, Space.xs)
            .padding(.vertical, Space.xxs)
            .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
            .accessibilityLabel(badge.label)
        } else {
            Image(icon: "link")
                .font(.riffet(size: S(style.text.label)))
                .foregroundStyle(tint)
                .accessibilityLabel(badge.label)
        }
    }

    /// The time, or 待确认 while the agent waits for the reader.
    @ViewBuilder private var trailing: some View {
        if session.state == .waiting {
            Text("待确认")
                .font(.riffet(size: S(style.text.label)))
                .foregroundStyle(appearsActive ? palette.warning : palette.fg3)
                .lineLimit(1)
                .fixedSize()
        } else if let activity {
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

/// A project of the tree: folder, name, pin mark, collapsed status summary, and a plus for a new
/// conversation. The row folds its conversations; the folder gives way to a chevron under the pointer.
struct CustomProjectRow: View {
    let workbench: Workbench
    let project: Project
    let favorites: FolderFavoritesModel
    let expanded: Bool
    var summary = ProjectRowSummary()
    let style: StyleSpec
    let toggle: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    var body: some View {
        let isHovered = hovering
        HStack(spacing: 0) {
            Button(action: toggle) {
                HStack(spacing: Space.sm) {
                    Image(icon: isHovered ? (expanded ? "chevron.down" : "chevron.right") : "folder")
                        .font(.riffet(size: S(style.text.body - 3), weight: isHovered ? .medium : .regular))
                        .foregroundStyle(appearsActive ? palette.fg2 : palette.fg3)
                        .frame(width: iconColumn)
                    Text(project.name)
                        .font(.riffet(size: S(style.text.sidebar)))
                        .foregroundStyle(appearsActive ? palette.fg : palette.fg2)
                        .lineLimit(1)
                    if project.pinnedAt != nil {
                        Image(icon: "pin")
                            .font(.riffet(size: S(style.text.label - 1)))
                            .foregroundStyle(palette.fg4)
                            .accessibilityLabel("已置顶")
                    }
                    if let serverBadge = workbench.sidebar.serverBadges[project.id] {
                        MaxWidth(limit: style.layout.sidebarWidth * 0.4) {
                            Text(serverBadge.label)
                                .font(.riffet(size: S(style.text.label)))
                                .foregroundStyle(serverBadge.offline ? palette.warning : palette.fg4)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    if let worktree = project.worktree {
                        Text(worktree.branch).font(.riffet(size: S(style.text.label), design: .monospaced)).foregroundStyle(palette.fg4).lineLimit(1)
                    }
                    ForEach((project.tags ?? []).prefix(2), id: \.self) { tag in
                        Text(tag).font(.riffet(size: S(style.text.label - 1))).foregroundStyle(palette.fg4)
                            .padding(.horizontal, Space.xs)
                            .background(palette.bgMuted, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            ZStack(alignment: .trailing) {
                if !expanded, !isHovered, summary.hasActivity {
                    collapsedStatus
                        .allowsHitTesting(false)
                }
                Button {
                    if project.isTaskWorkspace { workbench.selectHomeProject(nil); workbench.showHome() }
                    else { workbench.showHome(projectId: project.id) }
                } label: { Image(icon: "plus").font(.riffet(size: S(style.text.label), weight: .medium)) }
                    .buttonStyle(IconButtonStyle(size: 24))
                    .opacity(isHovered ? 1 : 0)
                    .tip("在 \(project.name) 中新建会话")
                    .accessibilityLabel("在 \(project.name) 中新建会话")
            }
        }
        .padding(.leading, rowInset)
        .padding(.trailing, Space.xs)
        .frame(maxWidth: .infinity, minHeight: style.layout.sidebarRow, maxHeight: style.layout.sidebarRow, alignment: .leading)
        .opacity(project.archivedAt == nil ? 1 : 0.6)
        .animation(reduceMotion ? nil : Motion.fast, value: isHovered)
        .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .projectActions(workbench: workbench, project: project, favorites: favorites)
    }

    @ViewBuilder private var collapsedStatus: some View {
        if summary.waitingCount > 0 {
            HStack(spacing: Space.xs) {
                Circle()
                    .fill(appearsActive ? palette.warning : palette.fg3)
                    .frame(width: 7, height: 7)
                if summary.waitingCount > 1 {
                    Text("\(summary.waitingCount)")
                        .font(.riffet(size: S(style.text.label)))
                        .monospacedDigit()
                        .foregroundStyle(appearsActive ? palette.warning : palette.fg3)
                }
            }
            .padding(.trailing, Space.xs)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(String(localized: "\(summary.waitingCount) 个会话等待处理"))
        } else if summary.runningCount > 0 {
            HStack(spacing: Space.xs) {
                Spinner(size: .mini)
                if summary.runningCount > 1 {
                    Text("\(summary.runningCount)")
                        .font(.riffet(size: S(style.text.label)))
                        .monospacedDigit()
                        .foregroundStyle(palette.fg3)
                }
            }
            .padding(.trailing, Space.xs)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(String(localized: "\(summary.runningCount) 个会话运行中"))
        } else if summary.unreadCount > 0 {
            HStack(spacing: Space.xs) {
                Circle()
                    .fill(appearsActive ? palette.accent : palette.fg3)
                    .frame(width: 7, height: 7)
                if summary.unreadCount > 1 {
                    Text("\(summary.unreadCount)")
                        .font(.riffet(size: S(style.text.label)))
                        .monospacedDigit()
                        .foregroundStyle(appearsActive ? palette.accent : palette.fg3)
                }
            }
            .padding(.trailing, Space.xs)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(String(localized: "\(summary.unreadCount) 个未读会话"))
        }
    }
}
