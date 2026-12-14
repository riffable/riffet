import SwiftUI
import RiffetKit

/// The 团队 tab's root on the phone (mobile.md §9.12): the conversation of the member it rests on, under the team's bar.
/// That is the member last opened on this device for this server, else the default one. A continuous member shows its
/// main conversation; a fresh one its picked topic, else its newest. Without a conversation the member's composer
/// stands in its place and its first message becomes the conversation here, without a push. The tablet keeps the list
/// of members and their pages (`TeamRootView`).
struct TeamTab: View {
    let workbench: Workbench
    /// A member's conversation the app was asked to open (HomeView's `consumeNavigation`).
    let request: TeamRootRequest
    @State private var memberID: String?
    @State private var topic = TeamTopicState()
    /// The conversation opened for what waits in it, its question brought into view.
    @State private var attention: String?
    @State private var membersOpen = false
    /// What a choice in the members sheet does once the sheet has gone.
    @State private var afterMembers: (() -> Void)?
    @State private var topicsOpen = false
    @State private var detailsOpen = false
    @State private var creating = false
    @State private var setups = TeamSetups()
    @State private var derived = TeamDerived()
    @State private var bar = TeamBarSlot()
    /// The stack's navigator for the root, where leaving a member that is gone means resting on the default one.
    @State private var rootNavigator = TeamNavigator()
    @Environment(\.teamNavigator) private var navigator
    @Environment(\.padLayout) private var padLayout
    @Environment(\.palette) private var palette

    init(workbench: Workbench, request: TeamRootRequest) {
        self.workbench = workbench
        self.request = request
        _memberID = State(initialValue: AppStateDefaults.string(forKey: Self.key(workbench)))
    }

    /// Where the member the tab rests on is remembered: per server, on this device.
    private static func key(_ workbench: Workbench) -> String { "riffet.ios.team-member." + workbench.baseURL.absoluteString }

    var body: some View {
        Group {
            if padLayout.isTablet {
                TeamRootView(workbench: workbench, onOpen: { request.openMember($0) })
            } else {
                phone
            }
        }
        .onChange(of: request.target, initial: true) { _, target in
            guard let target else { return }
            request.target = nil
            guard !padLayout.isTablet else { request.push(target.sessionID); return }
            switchTo(target.memberID)
            topic = TeamTopicState(owner: target.memberID, picked: target.sessionID)
            attention = target.sessionID
        }
    }

    @ViewBuilder private var phone: some View {
        let _ = derived.update(workbench)
        let members = derived.members
        let resolved = resolve(members)
        Group {
            if let member = resolved {
                page(member, members: members)
            } else {
                palette.bg.ignoresSafeArea().overlay { if !workbench.list.loaded { ProgressView() } }
                    .navigationTitle(String(localized: "团队", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
            }
        }
        .background(TabBarVisibility(hidden: false))
        .environment(\.teamNavigator, refreshedRootNavigator)
        // A topic is its member's: another member's never shows here.
        .onChange(of: resolved?.id) { _, id in if topic.owner != id { topic = TeamTopicState() } }
        .sheet(isPresented: $creating) { NewMemberView(workbench: workbench) { switchTo($0) } }
    }

    private func resolve(_ members: [AgentMember]) -> AgentMember? {
        members.first(where: { $0.id == memberID }) ?? members.first(where: \.isDefault) ?? members.first
    }

    private var refreshedRootNavigator: TeamNavigator {
        rootNavigator.open = { navigator.open($0) }
        rootNavigator.popToRoot = { switchTo(nil) }
        rootNavigator.switchMember = { switchTo($0) }
        return rootNavigator
    }

    private func page(_ member: AgentMember, members: [AgentMember]) -> some View {
        let setup = setups.of(member)
        let topics = member.continuous ? [] : derived.topics(member)
        let shown = rootID(member, topics: topics)
        let topicLine: TeamTopicLine? = member.continuous ? nil : TeamTopicLine(
            label: shown.flatMap { workbench.listedSession($0)?.shownTitle }.flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "新话题", bundle: .riffet),
            pickable: !topics.isEmpty || shown != nil)
        let barState = TeamBarState(current: member, members: members, waiting: derived.othersWaiting(member.id), topic: topicLine)
        let title = bar.view(workbench)
        return Group {
            if let shown {
                // A member of a project works in code like any conversation there; the others have the assistant's restrictions.
                ConversationView(workbench: workbench, sessionID: shown, focusApproval: attention == shown,
                                 assistant: member.scope.kind == "project" ? nil : setup, member: member, teamTitle: title)
                    .id(shown)
            } else {
                NewTaskView(workbench: workbench, onStart: { [owner = member.id] session in begin(session.id, owner: owner) }, onOpenSession: { navigator.open($0) },
                            assistant: setup, member: member,
                            pageContent: member.continuous ? nil : AnyView(TeamFreshIntro(workbench: workbench, member: member)))
                    .id("compose." + member.id)
                    .toolbar { composeToolbar(title) }
                    .sheet(isPresented: $detailsOpen) {
                        MemberPanel(workbench: workbench, member: member, setup: setup, open: { navigator.open($0) }, onDeleted: { switchTo(nil) })
                    }
            }
        }
        // The bar's title is one view for the tab's life, so a pass here is not a change to the conversation; it reads this.
        .onChange(of: barState, initial: true) { _, state in
            bar.model.state = state
            bar.model.openMembers = { membersOpen = true }
            bar.model.openTopics = { topicsOpen = true }
        }
        .task(id: member.id + "\n" + (member.projectId ?? "")) {
            setup.projectID = member.projectId
            await setup.refresh(workbench.api)
        }
        .sheet(isPresented: $membersOpen, onDismiss: {
            let action = afterMembers
            afterMembers = nil
            action?()
        }) {
            TeamMembersSheet(workbench: workbench, members: members, sessions: derived.sessions, currentID: member.id, actions: TeamPanelActions(
                switchTo: { [current = member.id] next in afterMembers = { if next.id != current { switchTo(next.id) } } },
                openSession: { [shown] id in afterMembers = { if id != shown { show(id) } } },
                newMember: { afterMembers = { creating = true } }))
        }
        .sheet(isPresented: $topicsOpen) {
            TeamTopicSheet(member: member, topics: topics, shownID: shown, pick: { [owner = member.id] id in
                topic = TeamTopicState(owner: owner, picked: id)
            }, newTopic: { [owner = member.id] in
                topic = TeamTopicState(owner: owner, newTopic: true)
            })
        }
    }

    /// The conversation the tab shows for [member]: a continuous member's main one; a fresh member's picked topic, else
    /// its newest, none while a new topic is being started. A conversation started here counts before the list has it.
    private func rootID(_ member: AgentMember, topics: [Session]) -> String? {
        let topic = self.topic.owner == member.id ? self.topic : TeamTopicState()
        let picked = topic.picked.flatMap { id -> String? in
            if let session = workbench.listedSession(id) { return session.archivedAt == nil ? id : nil }
            return id == topic.started ? id : nil
        }
        if member.continuous { return derived.main(member)?.id ?? picked }
        if topic.newTopic { return nil }
        return picked ?? topics.first?.id
    }

    @ToolbarContentBuilder private func composeToolbar(_ title: AnyView) -> some ToolbarContent {
        ToolbarItem(placement: .principal) { title }
            .teamTitleBackgroundHidden()
        ToolbarItem(placement: .topBarTrailing) {
            Button { detailsOpen = true } label: { Image(systemName: "info.circle") }
                .accessibilityLabel(String(localized: "会话信息", bundle: .riffet))
        }
    }

    /// The conversation [owner]'s composer just started; dropped when the tab has moved on to another member since.
    private func begin(_ id: String, owner: String) {
        guard resolve(derived.members)?.id == owner else { return }
        topic = TeamTopicState(owner: owner, picked: id, started: id)
    }

    /// A conversation waiting in the members sheet: shown here when it is its member's root, else a page of the stack.
    private func show(_ id: String) {
        if let session = workbench.listedSession(id), let target = TeamTab.root(of: session, in: workbench) {
            switchTo(target.memberID)
            topic = TeamTopicState(owner: target.memberID, picked: id)
            attention = id
        } else {
            navigator.open(id)
        }
    }

    /// Rests the tab on another member; nil goes back to the default one (the current one was deleted).
    private func switchTo(_ id: String?) {
        memberID = id
        if let id { AppStateDefaults.store.set(id, forKey: Self.key(workbench)) } else { AppStateDefaults.remove(Self.key(workbench)) }
        topic = TeamTopicState()
        attention = nil
    }

    /// Where [session] shows on the phone's tab when it is a member's root there: a continuous member's main
    /// conversation, or any open topic of a fresh one, on this server. Nil for the rest, which open as a page.
    @MainActor static func root(of session: Session, in workbench: Workbench) -> TeamRootTarget? {
        let list = workbench.list
        guard list.objectServers[session.id] == nil, let member = workbench.member(of: session) else { return nil }
        if member.continuous {
            let sessions = list.objectServers.isEmpty ? list.sessions : list.sessions.filter { list.objectServers[$0.id] == nil }
            guard memberMain(member: member, projects: list.projects, sessions: sessions)?.id == session.id else { return nil }
        } else {
            guard !memberSessions(member: member, sessions: [session]).isEmpty else { return nil }
        }
        return TeamRootTarget(memberID: member.id, sessionID: session.id)
    }
}

/// A fresh member's topic on the tab, for the member it was chosen on: the one picked in the sheet, the conversation
/// started here (shown before the list has it), or a new topic whose composer shows until the first message.
private struct TeamTopicState: Equatable {
    var owner: String?
    var picked: String?
    var started: String?
    var newTopic = false
}

/// A member's conversation to show at the 团队 tab's root, asked for from outside the tab.
struct TeamRootTarget: Equatable {
    let memberID: String
    let sessionID: String
}

/// What the tab asks of the stack it is the root of, and a member's conversation the app hands it to open: the tab
/// rests on it on the phone, and `push`es it as a page on the tablet. One object for the tab's life; the actions are
/// refreshed on each pass of the stack's owner, so a closure change is not a change to the tab.
@Observable @MainActor final class TeamRootRequest {
    var target: TeamRootTarget?
    /// A conversation as a page, its question in view.
    @ObservationIgnored var push: (String) -> Void = { _ in }
    /// The tablet's member page.
    @ObservationIgnored var openMember: (String) -> Void = { _ in }
}

/// The team as the tab reads it, worked out once per list and saved order rather than on every pass
/// (ios-performance.md §2.1): the members in order and this server's conversations, then per member as asked.
@MainActor private final class TeamDerived {
    private struct Key: Equatable {
        let list: HeldIdentity
        let order: [String]?
    }
    private var key: Key?
    private var projects: [Project] = []
    private var servers: [String: String] = [:]
    private(set) var members: [AgentMember] = []
    /// This server's conversations: a linked server's are under its own members, whose ids can be the same.
    private(set) var sessions: [Session] = []
    private var topicsByMember: [String: [Session]] = [:]
    private var mainByMember: [String: Session] = [:]
    private var withoutMain: Set<String> = []
    private var waiting: Set<String>?

    func update(_ workbench: Workbench) {
        let list = workbench.list
        let key = Key(list: HeldIdentity(list), order: workbench.settings?.teamMemberOrder)
        guard key != self.key else { return }
        self.key = key
        projects = list.projects
        members = sortTeamMembers(members: list.teamMembers ?? [], order: key.order)
        servers = list.objectServers
        sessions = servers.isEmpty ? list.sessions : list.sessions.filter { servers[$0.id] == nil }
        topicsByMember = [:]
        mainByMember = [:]
        withoutMain = []
        waiting = nil
    }

    func topics(_ member: AgentMember) -> [Session] {
        if let topics = topicsByMember[member.id] { return topics }
        let topics = memberSessions(member: member, sessions: sessions)
        topicsByMember[member.id] = topics
        return topics
    }

    func main(_ member: AgentMember) -> Session? {
        if let main = mainByMember[member.id] { return main }
        if withoutMain.contains(member.id) { return nil }
        let main = memberMain(member: member, projects: projects, sessions: sessions)
        if let main { mainByMember[member.id] = main } else { withoutMain.insert(member.id) }
        return main
    }

    /// A member other than the current one has a conversation waiting on the reader (the stack's dot).
    func othersWaiting(_ currentID: String) -> Bool {
        let waiting = self.waiting ?? Set(members.filter {
            memberRowState(member: $0, projects: projects, sessions: sessions, members: members, objectServers: servers).mark == .waiting
        }.map(\.id))
        self.waiting = waiting
        return waiting.contains { $0 != currentID }
    }
}

/// What the bar's title shows, compared so that only a change reaches it.
struct TeamBarState: Equatable {
    let current: AgentMember
    let members: [AgentMember]
    let waiting: Bool
    let topic: TeamTopicLine?
}

@Observable @MainActor private final class TeamBarModel {
    var state: TeamBarState?
    @ObservationIgnored var openMembers: () -> Void = {}
    @ObservationIgnored var openTopics: () -> Void = {}
}

/// The bar's title as one view for the tab's life, reading its model: handed to the conversation, a new view on each
/// pass would count as a change to it and run its body again (ios-performance.md §2.3).
@MainActor private final class TeamBarSlot {
    let model = TeamBarModel()
    private var built: AnyView?
    func view(_ workbench: Workbench) -> AnyView {
        if let built { return built }
        let view = AnyView(TeamBarHost(workbench: workbench, model: model))
        built = view
        return view
    }
}

private struct TeamBarHost: View {
    let workbench: Workbench
    let model: TeamBarModel

    var body: some View {
        if let state = model.state {
            TeamBarTitle(workbench: workbench, current: state.current, members: state.members, waiting: state.waiting, topic: state.topic,
                         openMembers: { model.openMembers() }, openTopics: { model.openTopics() })
        }
    }
}

/// Each member's memory, rules and delegations as its panel reads them, made once per member the tab has rested on.
@MainActor private final class TeamSetups {
    private var byID: [String: AssistantSetup] = [:]
    func of(_ member: AgentMember) -> AssistantSetup {
        if let setup = byID[member.id] { return setup }
        let setup = AssistantSetup()
        setup.memberID = member.id
        setup.projectID = member.projectId
        byID[member.id] = setup
        return setup
    }
}

/// What a fresh member is for and how it runs, where the conversation will be while no topic is shown (mobile.md
/// §9.12): a new topic not yet sent, or a member with none.
private struct TeamFreshIntro: View {
    let workbench: Workbench
    let member: AgentMember
    @Environment(\.palette) private var palette

    var body: some View {
        let mode = [String(localized: "每次新建", bundle: .riffet), member.target?.backendId.map { workbench.agentLabel($0) }]
            .compactMap { $0 }.joined(separator: " · ")
        VStack(spacing: RiffetPanelMetrics.gap) {
            if let description = member.description_, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(description).riffetFont(.caption).foregroundStyle(palette.fg2).multilineTextAlignment(.center).lineLimit(2)
            }
            Text(mode).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
        }
        .padding(.horizontal, RiffetMetrics.pageInset * 2)
        .padding(.top, RiffetMetrics.groupGap * 2)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .contentShape(Rectangle())
    }
}

private extension ToolbarContent {
    /// The title is text on the bar, not a control: no glass capsule behind it.
    @ToolbarContentBuilder func teamTitleBackgroundHidden() -> some ToolbarContent {
        if #available(iOS 26.0, *) { sharedBackgroundVisibility(.hidden) } else { self }
    }
}
