import SwiftUI
import RiffetKit

// The members sheet of the 团队 tab (mobile.md §9.12, 成员面板): what waits on the reader, every member, 新建成员.
// Android drops the same list from under its bar (`ui/team/TeamPanel.kt`); the phone here uses a system sheet on its
// own material (ios.md §2.3), which the platform's people expect from a tap in the bar.

/// What the sheet does with a choice: switch in place, open a waiting conversation, make a member. Each is handed
/// over as the sheet closes and runs once it has gone (the presenter's `onDismiss`), so a sheet it opens is not stacked on this one.
struct TeamPanelActions {
    let switchTo: (AgentMember) -> Void
    let openSession: (String) -> Void
    let newMember: () -> Void
}

struct TeamMembersSheet: View {
    let workbench: Workbench
    /// The team in its order.
    let members: [AgentMember]
    /// This server's conversations: a linked server's members are its own, and their ids can be the same.
    let sessions: [Session]
    let currentID: String
    let actions: TeamPanelActions
    @State private var scroll = RiffetPaneScroll()
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let list = workbench.list
        let pending = teamPending(sessions: sessions, list: list, members: members)
        NavigationStack {
            RiffetPaneList(scroll: scroll) {
                if !pending.isEmpty {
                    Section {
                        ForEach(Array(pending.enumerated()), id: \.element.session.id) { index, item in
                            TeamPendingRow(workbench: workbench, session: item.session, member: item.member,
                                           edges: (index == 0, index == pending.count - 1)) { close { actions.openSession(item.session.id) } }
                        }
                    } header: { RiffetSectionTitle(String(localized: "待确认", bundle: .riffet), figure: "\(pending.count)") }
                }
                Section {
                    ForEach(Array(members.enumerated()), id: \.element.id) { index, member in
                        TeamMemberSheetRow(workbench: workbench, member: member, members: members, sessions: sessions, current: member.id == currentID,
                                           first: index == 0) { close { actions.switchTo(member) } }
                    }
                    TeamNewMemberRow { close { actions.newMember() } }
                } header: { RiffetSectionTitle(String(localized: "成员", bundle: .riffet), figure: "\(members.count)") }
            }
            .navigationTitle(String(localized: "团队", bundle: .riffet))
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "关闭", bundle: .riffet), systemImage: "xmark") { dismiss() }
                        .labelStyle(.iconOnly)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func close(_ choice: () -> Void) {
        choice()
        dismiss()
    }
}

/// Conversations of the team that wait on the reader, a member's own or one an Agent of theirs called, newest first.
@MainActor func teamPending(sessions: [Session], list: SessionListState, members: [AgentMember]) -> [(session: Session, member: AgentMember)] {
    let projects = list.projects
    return sessions
        .filter { $0.state == .waiting && $0.archivedAt == nil && list.serverOf(objectId: $0.id).isEmpty }
        .compactMap { session in
            (memberOf(session: session, projects: projects, members: members)
                ?? callerMember(session: session, sessions: sessions, projects: projects, members: members)).map { (session, $0) }
        }
        .sorted { SidebarModelKt.activityAt(session: $0.session) > SidebarModelKt.activityAt(session: $1.session) }
}

/// The two lines of an avatar row: the title with the time at its end, and under it the line with the mark at its end.
private struct TeamAvatarRowText<Mark: View>: View {
    let title: String
    let time: String?
    let line: String?
    let lineColor: Color
    @ViewBuilder let mark: () -> Mark
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: RiffetMetrics.floatingGap) {
                Text(title).riffetFont(.label).foregroundStyle(palette.fg).lineLimit(1)
                Spacer(minLength: 0)
                if let time { Text(time).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit().lineLimit(1) }
            }
            if let line {
                HStack(spacing: RiffetMetrics.floatingGap) {
                    Text(line).riffetFont(.caption).foregroundStyle(lineColor).lineLimit(1)
                    Spacer(minLength: 0)
                    mark()
                }
            }
        }
    }
}

/// One member (mobile.md §9.12): avatar 40, name and time; the conversation it is busy with (`fg2`) or what it is for
/// (`fg3`), running or unread at the end. The current member's row has the neutral selected fill.
private struct TeamMemberSheetRow: View {
    let workbench: Workbench
    let member: AgentMember
    let members: [AgentMember]
    let sessions: [Session]
    let current: Bool
    let first: Bool
    let action: () -> Void
    @Environment(\.palette) private var palette

    /// A conversation this recent still says what the member is doing; older, the row says what it is for.
    private static let recent: TimeInterval = 3 * 24 * 60 * 60

    var body: some View {
        let card = self.card
        Button(action: action) {
            HStack(spacing: RiffetMetrics.groupGap) {
                MemberAvatarView(workbench: workbench, member: member, size: TeamSheetMetrics.avatar)
                TeamAvatarRowText(title: member.name, time: current ? nil : card.time, line: card.line ?? String(localized: "还没有会话", bundle: .riffet),
                                  lineColor: card.active ? palette.fg2 : palette.fg3) {
                    switch card.mark {
                    case .running: TurningArc(color: palette.fg3).frame(width: TeamSheetMetrics.mark, height: TeamSheetMetrics.mark)
                    case .unread: RiffetStatusDot(state: .unread)
                    default: EmptyView()
                    }
                }
                if current {
                    Image(systemName: "checkmark")
                        .riffetFont(.label, weight: .semibold)
                        .foregroundStyle(palette.accent)
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: RiffetMetrics.memberPickerRowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .riffetGroupedPress(first: first, last: false)
        .listRowBackground(current ? palette.press : palette.paneCard)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(current ? .isSelected : [])
    }

    private struct Card { let line: String?; let active: Bool; let time: String?; let mark: MemberRowMark }

    /// A member running or busy in the last three days speaks for that conversation; otherwise its row says what it is
    /// for. One waiting on the reader is already at the top of the sheet: its row speaks for its latest other one.
    private var card: Card {
        let list = workbench.list
        let state = workbench.listPresentation.teamMemberRowStateOf(memberId: member.id)
            ?? memberRowState(member: member, list: list)
        let waiting = state.mark == .waiting
        let mark: MemberRowMark = waiting ? .none : state.mark
        let owned = memberSessions(member: member, sessions: sessions)
        let session = waiting ? owned.first { $0.id != state.session?.id }
            : state.session ?? owned.first
        let activity = session.flatMap { ServerTime.date(SidebarModelKt.activityAt(session: $0)) }
        let recent = session != nil && (mark == .running || activity.map { Date.now.timeIntervalSince($0) < Self.recent } == true)
        let description = member.description_.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        let title = session.map { $0.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : $0.shownTitle }
        let time: String? = session.map { session in
            mark == .running ? teamRunningFor(session) : sessionRowTime(SidebarModelKt.activityAt(session: session))
        }
        return Card(line: recent ? title : description ?? title, active: recent, time: time, mark: mark)
    }
}

/// 「运行 12 分钟」 from when the conversation went active, as the session list writes it.
@MainActor func teamRunningFor(_ session: Session, now: Date = .now) -> String {
    guard let since = ServerTime.date(session.activeSince) else { return session.state.label }
    let minutes = max(0, Int(now.timeIntervalSince(since) / 60))
    if minutes < 1 { return String(localized: "刚开始", bundle: .riffet) }
    if minutes < 60 { return String(localized: "运行 \(minutes) 分钟", bundle: .riffet) }
    if minutes < 1_440 { return String(localized: "运行 \(minutes / 60) 小时", bundle: .riffet) }
    return String(localized: "运行 \(minutes / 1_440) 天", bundle: .riffet)
}

/// 新建成员: a + where the avatar would be, the label at the row's size.
private struct TeamNewMemberRow: View {
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            HStack(spacing: RiffetMetrics.groupGap) {
                Image(systemName: "plus").riffetFont(.label, weight: .semibold)
                    .frame(width: TeamSheetMetrics.avatar)
                    .accessibilityHidden(true)
                Text(String(localized: "新建成员", bundle: .riffet)).riffetFont(.label)
            }
            .foregroundStyle(palette.accent)
            .frame(maxWidth: .infinity, minHeight: RiffetMetrics.settingsRowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .riffetGroupedPress(first: false, last: true)
    }
}

/// One conversation waiting on the reader under 待确认: who asked and what about, then since when. A dialog two
/// buttons can answer honestly is answered here; anything else opens the conversation.
private struct TeamPendingRow: View {
    let workbench: Workbench
    let session: Session
    let member: AgentMember
    let edges: (first: Bool, last: Bool)
    let open: () -> Void
    @State private var interaction: NativeInteraction?
    @State private var answering = false
    @Environment(\.palette) private var palette

    private static let accept: Set<String> = ["approve", "allow", "allow-once", "accept", "yes"]
    private static let refuse: Set<String> = ["deny", "decline", "reject", "cancel", "no"]

    var body: some View {
        let choices = interaction.map { SessionActivityKt.interactionChoices(interaction: $0, limit: 2) }.flatMap { $0.count == 2 ? $0 : nil } ?? []
        let time = sessionRowTime(SidebarModelKt.activityAt(session: session))
        let title = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        Button(action: open) {
            HStack(spacing: RiffetMetrics.groupGap) {
                MemberAvatarView(workbench: workbench, member: member, size: TeamSheetMetrics.avatar)
                TeamAvatarRowText(title: title, time: choices.isEmpty ? time : nil,
                                  line: choices.isEmpty || time.isEmpty ? member.name : "\(member.name) · \(time)", lineColor: palette.fg3) { EmptyView() }
                if !choices.isEmpty {
                    let (no, yes) = Self.order(choices)
                    Button(label(no, accept: false)) { answer(no) }
                        .buttonStyle(.bordered).tint(palette.fg).controlSize(.small).disabled(answering)
                    Button(label(yes, accept: true)) { answer(yes) }
                        .buttonStyle(.borderedProminent).tint(palette.primary).foregroundStyle(palette.primaryFg).controlSize(.small).disabled(answering)
                }
            }
            .frame(maxWidth: .infinity, minHeight: RiffetMetrics.memberPickerRowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .riffetGroupedPress(first: edges.first, last: edges.last)
        .task(id: session.id + "|" + session.updatedAt) {
            interaction = try? await workbench.store.currentInteraction(sessionId: session.id)
        }
    }

    /// The refusal first and the acceptance last, as the buttons stand; the server's order when neither is known.
    private static func order(_ choices: [InteractionChoice]) -> (InteractionChoice, InteractionChoice) {
        let yes = choices.first { accept.contains($0.action) && $0.selectedIds == nil }
        let no = choices.first { refuse.contains($0.action) && $0.selectedIds == nil }
        if let yes, let no { return (no, yes) }
        return (choices[0], choices[1])
    }

    /// 批准 / 拒绝 for the dialog's plain yes and no; any other choice keeps the CLI's own words.
    private func label(_ choice: InteractionChoice, accept: Bool) -> String {
        let plain = choice.selectedIds == nil
        if accept && plain && Self.accept.contains(choice.action) { return String(localized: "批准", bundle: .riffet) }
        if !accept && plain && Self.refuse.contains(choice.action) { return String(localized: "拒绝", bundle: .riffet) }
        return choice.label
    }

    private func answer(_ choice: InteractionChoice) {
        guard let asked = interaction else { return }
        answering = true
        Task {
            do {
                _ = try await workbench.store.respondFor(sessionId: session.id, interactionId: asked.id, revision: asked.revision,
                                                         action: choice.action, selectedIds: choice.selectedIds)
            } catch is CancellationError {} catch { RiffetToastCenter.shared.error(error.riffetMessage) }
            answering = false
        }
    }
}

enum TeamSheetMetrics {
    /// An avatar row's avatar (mobile.md §3).
    static let avatar: CGFloat = 40
    /// The running arc at the end of a member's second line.
    static let mark: CGFloat = 14
}
