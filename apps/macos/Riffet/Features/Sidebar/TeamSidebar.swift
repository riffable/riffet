import AppKit
import SwiftUI
import UniformTypeIdentifiers
import RiffetKit

/// Only the sidebar that started a drag accepts it. No member data leaves the process.
private struct MemberDrag: Codable, Transferable {
    let source: UUID
    let id: String
    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: UTType(exportedAs: "io.github.riffable.mac.team-member"))
            .visibility(.ownProcess)
    }
}

/// The 团队 group of the sidebar, between the destinations and the conversation list (docs/TEAM.md §5.1,
/// DECISIONS 2026-12-02): one row per member, each unfolding in place to its conversations the way a
/// project does. [row] draws a listed conversation, so it shares the list's menu, hover card and open path.
struct TeamSidebarGroup<Row: View>: View {
    let workbench: Workbench
    let style: StyleSpec
    @ViewBuilder let row: (_ session: Session) -> Row
    @AppStorage("riffet.team-collapsed") private var collapsed = false
    @AppStorage("riffet.expanded-members") private var expandedRaw = ""
    /// Members whose whole history the reader unfolded; not remembered.
    @State private var showingAll: Set<String> = []
    @State private var headerHovering = false
    @FocusState private var createFocused: Bool
    @State private var setup = AssistantSetup()
    @State private var dragSource = UUID()
    @State private var targetId: String?
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let members = workbench.orderedTeamMembers
        VStack(alignment: .leading, spacing: 0) {
            header
            if !collapsed {
                if members.isEmpty {
                    emptyRow
                } else {
                    let expandedIds = Set(expandedRaw.split(separator: ",").map(String.init))
                    ForEach(members, id: \.id) { member in
                        block(of: member, expanded: expandedIds.contains(member.id), members: members)
                    }
                }
            }
        }
        .padding(.horizontal, Space.sm)
        .padding(.bottom, Space.xs)
        .assistantSetupSheets(setup, workbench: workbench)
    }

    /// Creating a member is Web's (M 类, docs/TEAM.md §8.4): open Web when a server is connected.
    @ViewBuilder private var emptyRow: some View {
        if WebHandoff.isAvailable(workbench) {
            TeamEmptyCreateRow(style: style) {
                WebHandoff.open(.createMember, in: workbench)
            }
        } else {
            Text("暂无成员")
                .font(.riffet(size: S(style.text.secondary)))
                .foregroundStyle(palette.fg4)
                .padding(.leading, rowInset + iconColumn + Space.sm)
                .frame(height: style.layout.sidebarRow)
        }
    }

    private var header: some View {
        Button { collapsed.toggle() } label: {
            HStack(spacing: Space.xs) {
                Text("团队")
                    .font(.riffet(size: S(style.text.label), weight: .medium))
                    .tracking(0.25)
                Image(icon: "chevron.right")
                    .font(.riffet(size: S(style.text.label - 2), weight: .medium))
                    .rotationEffect(.degrees(collapsed ? 0 : 90))
                    .animation(reduceMotion ? nil : Motion.fast, value: collapsed)
                Spacer(minLength: 0)
            }
            .foregroundStyle(headerHovering ? palette.fg3 : palette.fg4)
            .padding(.leading, rowInset)
            .padding(.top, Space.xs)
            .frame(height: style.layout.sidebarRow)
            .contentShape(Rectangle())
            .animation(reduceMotion ? nil : Motion.fast, value: headerHovering)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isHeader)
        .overlay(alignment: .trailing) {
            if WebHandoff.isAvailable(workbench) && (collapsed || !workbench.orderedTeamMembers.isEmpty) {
                Button { WebHandoff.open(.createMember, in: workbench) } label: { Image(icon: "plus") }
                    .buttonStyle(IconButtonStyle(size: Space.xl))
                    .focused($createFocused)
                    .opacity(headerHovering || createFocused ? 1 : 0)
                    .allowsHitTesting(headerHovering || createFocused)
                    .accessibilityLabel("新建成员")
                    .tip("新建成员")
            }
        }
        .onHover { headerHovering = $0 }
    }

    @ViewBuilder private func block(of member: AgentMember, expanded wanted: Bool, members: [AgentMember]) -> some View {
        let listed = workbench.listedSessions(of: member)
        let open = wanted && !listed.isEmpty
        let (shown, hidden, canCollapse) = slice(listed, member: member)
        let state = workbench.listPresentation.teamMemberRowStateOf(memberId: member.id)
        let openId = workbench.sidebarSelectedSessionId
        // A listed conversation carries its own mark; the member keeps only what the list does not show.
        let mark = state?.mark ?? .none
        let markShown = mark != .none && !(open && shown.contains { $0.id == state?.session?.id })
        let selected = workbench.isCurrent(member) && !(open && shown.contains { $0.id == openId })
        TeamMemberRow(
            workbench: workbench, member: member, style: style, expanded: open, canExpand: !listed.isEmpty,
            mark: markShown ? mark : .none, selected: selected,
            open: { workbench.sidebar.pick("member:" + member.id) },
            newConversation: { workbench.openNewConversationPage(of: member) },
            toggle: { expandedRaw = toggleCollapsed(raw: expandedRaw, id: member.id) },
            configure: { setup.settingsMember = member },
            moveToTop: members.first?.id == member.id ? nil : {
                workbench.moveMember(member.id, to: 0)
            }
        )
        .draggable(MemberDrag(source: dragSource, id: member.id))
        .dropDestination(for: MemberDrag.self) { items, point in
            guard let item = items.first, item.source == dragSource, item.id != member.id,
                  let index = workbench.orderedTeamMembers.firstIndex(where: { $0.id == member.id }) else { return false }
            workbench.moveMember(item.id, to: index)
            return true
        } isTargeted: { targeted in
            if targeted { targetId = member.id } else if targetId == member.id { targetId = nil }
        }
        .background(targetId == member.id ? palette.bgActive : .clear, in: RoundedRectangle(cornerRadius: Radius.control))
        if open {
            ForEach(shown, id: \.id) { session in row(session) }
            if hidden > 0 {
                CustomLinkRow(symbol: "ellipsis", title: String(localized: "展开其余 \(hidden) 个会话"), style: style) {
                    showingAll.insert(member.id)
                }
            } else if canCollapse {
                CustomLinkRow(symbol: "chevron.up", title: String(localized: "收起历史会话"), style: style) {
                    showingAll.remove(member.id)
                }
            }
        }
    }

    /// The conversations to draw: pinned and active ones and the first few others, all of them once unfolded, and the
    /// open one wherever it is.
    private func slice(_ all: [Session], member: AgentMember) -> (sessions: [Session], hidden: Int, canCollapse: Bool) {
        let limit = max(WorkbenchSidebar.projectLimit, all.filter { $0.pinnedAt != nil || $0.state.isActive }.count)
        guard all.count > limit else { return (all, 0, false) }
        if showingAll.contains(member.id) { return (all, 0, true) }
        var visible = Array(all.prefix(limit))
        if let openId = workbench.sidebarSelectedSessionId, let open = all.first(where: { $0.id == openId }),
           !visible.contains(where: { $0.id == open.id }) {
            visible.append(open)
        }
        return (visible, all.count - visible.count, false)
    }
}

/// One member: avatar and name; the status of what it is doing at the end, giving way under the pointer to
/// the new conversation, member menu and disclosure controls. Each has a fixed position.
struct TeamMemberRow: View {
    let workbench: Workbench
    let member: AgentMember
    let style: StyleSpec
    let expanded: Bool
    let canExpand: Bool
    let mark: MemberRowMark
    let selected: Bool
    let open: () -> Void
    let newConversation: () -> Void
    let toggle: () -> Void
    let configure: () -> Void
    let moveToTop: (() -> Void)?
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    private var toolWidth: CGFloat { Space.lg + Space.xs }

    var body: some View {
        let isHovered = hovering
        let activeSelection = selected && appearsActive
        HStack(spacing: 0) {
            Button(action: open) {
                HStack(spacing: Space.sm) {
                    MemberAvatar(workbench: workbench, member: member, size: iconColumn)
                    Text(member.name)
                        .font(.riffet(size: S(style.text.sidebar), weight: activeSelection ? .medium : .regular))
                        .foregroundStyle(appearsActive ? palette.fg : palette.fg2)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            trailing(isHovered: isHovered)
        }
        .padding(.leading, rowInset)
        .padding(.trailing, Space.xs)
        .frame(maxWidth: .infinity, minHeight: style.layout.sidebarRow, maxHeight: style.layout.sidebarRow, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                .fill(rowFill(palette, selected: selected, hovering: isHovered, appearsActive: appearsActive))
        )
        .animation(reduceMotion ? nil : Motion.fast, value: isHovered)
        .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .contextMenu { memberActions }
    }

    @ViewBuilder private var memberActions: some View {
        Button("新对话", action: newConversation)
        Button("成员设置", action: configure)
        if let moveToTop {
            Button("移到顶部", action: moveToTop)
                .disabled(!workbench.canOrderMembers)
        }
    }

    private func trailing(isHovered: Bool) -> some View {
        ZStack(alignment: .trailing) {
            if mark != .none {
                statusMark
                    // An unfolded row keeps its chevron at rest; the status stands clear of it.
                    .padding(.trailing, expanded ? toolWidth : Space.xs)
                    .opacity(isHovered ? 0 : 1)
                    .allowsHitTesting(false)
            }
            HStack(spacing: 0) {
                Button(action: newConversation) { Image(icon: "plus") }
                    .buttonStyle(QuietRowToolStyle(width: toolWidth, style: style))
                    .opacity(isHovered ? 1 : 0)
                    .allowsHitTesting(isHovered)
                    .tip("新对话")
                    .accessibilityLabel("新对话")
                Menu { memberActions } label: { Image(icon: "ellipsis") }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .frame(width: toolWidth, height: Space.xl)
                    .foregroundStyle(palette.fg3)
                    .opacity(isHovered ? 1 : 0)
                    .allowsHitTesting(isHovered)
                    .accessibilityLabel("成员操作")
                    .tip("成员操作")
                let chevronVisible = canExpand && (isHovered || expanded)
                Button(action: toggle) {
                    Image(icon: "chevron.right")
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .animation(reduceMotion ? nil : Motion.fast, value: expanded)
                }
                .buttonStyle(QuietRowToolStyle(width: toolWidth, style: style))
                .opacity(chevronVisible ? 1 : 0)
                .allowsHitTesting(chevronVisible)
                .tip(expanded ? "收起会话" : "展开会话")
                .accessibilityLabel(expanded ? LocalizedStringKey("收起会话") : LocalizedStringKey("展开会话"))
            }
        }
    }

    /// What `SessionLeadingMark` draws for a conversation: waiting is a dot with a halo, running a spinner, unread a dot.
    @ViewBuilder private var statusMark: some View {
        switch mark {
        case .waiting:
            ZStack {
                if appearsActive { Circle().fill(palette.warning.opacity(0.22)).frame(width: 11, height: 11) }
                Circle().fill(palette.warning).frame(width: 7, height: 7)
            }
            .opacity(appearsActive ? 1 : 0.55)
            .accessibilityLabel("待确认")
        case .running:
            Spinner(size: .mini).accessibilityLabel("运行中")
        case .unread:
            Circle().fill(appearsActive ? palette.accent : palette.fg3).frame(width: 7, height: 7)
                .opacity(appearsActive ? 1 : 0.55)
                .accessibilityLabel("未读")
        default:
            EmptyView()
        }
    }
}

/// A row's quiet tool: the glyph alone, faint at rest and darker under the pointer, with no fill, as the
/// conversation list's header tools read.
private struct QuietRowToolStyle: ButtonStyle {
    let width: CGFloat
    let style: StyleSpec
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        let foreground: Color = !appearsActive
            ? (hovering ? palette.fg3 : palette.fg4)
            : (hovering ? palette.fg : palette.fg3)
        configuration.label
            .font(.riffet(size: S(style.text.label), weight: .medium))
            .foregroundStyle(foreground)
            .frame(width: width, height: Space.xl)
            .opacity(configuration.isPressed ? 0.7 : 1)
            .contentShape(Rectangle())
            .onHover { hovering = $0 }
            .animation(reduceMotion ? nil : Motion.fast, value: hovering)
    }
}

/// Compact empty-state row under 团队 that hands off member creation to the Web.
private struct TeamEmptyCreateRow: View {
    let style: StyleSpec
    let action: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Image(icon: "plus")
                    .font(.riffet(size: S(style.text.label), weight: .medium))
                    .foregroundStyle(hovering ? palette.fg2 : palette.fg4)
                    .frame(width: iconColumn)
                Text("新建成员")
                    .font(.riffet(size: S(style.text.secondary)))
                    .foregroundStyle(hovering ? palette.fg2 : palette.fg3)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Image(icon: "arrow.up.right.square")
                    .font(.riffet(size: S(style.text.label)))
                    .foregroundStyle(palette.fg4)
            }
            .padding(.horizontal, rowInset)
            .frame(maxWidth: .infinity, minHeight: style.layout.sidebarRow, maxHeight: style.layout.sidebarRow, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .fill(hovering ? palette.bgHover : .clear)
            )
            .animation(reduceMotion ? nil : Motion.fast, value: hovering)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}
