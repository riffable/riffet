import SwiftUI
import RiffetKit

/// The 团队 tab's root on the phone (mobile.md §9.12): the conversation of the member it rests on, under the team's bar.
/// That is the member last opened on this device for this server, else the default one. The picked topic or the
/// newest conversation appears at the root. Without a conversation the member's composer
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
    /// A member or topic choice is applied after its sheet has gone.
    @State private var afterPicker: (() -> Void)?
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
        .task(id: "\(workbench.teamMembers?.first?.id ?? "")|\(AppLocalization.shared.language)|\(workbench.settings?.assistant?.timeZone ?? "")|\(workbench.settings?.assistant?.locale ?? "")") {
            let zone = TimeZone.current.identifier
            let locale = AppLocalization.shared.language
            let nextZone = workbench.settings?.assistant?.timeZone != zone ? zone : nil
            let nextLocale = workbench.settings?.assistant?.locale != locale ? locale : nil
            guard !(workbench.teamMembers ?? []).isEmpty, let api = workbench.api, nextZone != nil || nextLocale != nil else { return }
            if let saved = try? await api.reportAssistantContext(timeZone: nextZone, locale: nextLocale) {
                workbench.store.applySavedSettings(settings: saved)
            }
        }
    }

    @ViewBuilder private var phone: some View {
        let _ = derived.update(workbench)
        let members = workbench.listPresentation.sortedTeamMembers
        let resolved = resolve(members)
        Group {
            if let member = resolved {
                page(member, members: members)
            } else {
                palette.bg.ignoresSafeArea().overlay {
                    if !workbench.list.loaded {
                        ProgressView()
                    } else {
                        ContentUnavailableView {
                            Label(String(localized: "还没有成员", bundle: .riffet), systemImage: "person.2")
                        } actions: {
                            Button(String(localized: "新建成员", bundle: .riffet)) { creating = true }
                                .buttonStyle(.borderedProminent)
                        }
                    }
                }
                .navigationTitle(String(localized: "团队", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
            }
        }
        .modifier(RiffetTabRoot(showsNavigation: resolved == nil))
        .environment(\.teamNavigator, refreshedRootNavigator)
        // A topic is its member's: another member's never shows here.
        .onChange(of: resolved?.id) { _, id in if topic.owner != id { topic = TeamTopicState() } }
        .sheet(isPresented: $creating) { NewMemberView(workbench: workbench) { switchTo($0) } }
    }

    private func resolve(_ members: [AgentMember]) -> AgentMember? {
        members.first(where: { $0.id == memberID }) ?? members.first
    }

    private var refreshedRootNavigator: TeamNavigator {
        rootNavigator.open = { navigator.open($0) }
        rootNavigator.popToRoot = { switchTo(nil) }
        rootNavigator.switchMember = { switchTo($0) }
        return rootNavigator
    }

    private func page(_ member: AgentMember, members: [AgentMember]) -> some View {
        let setup = setups.of(member)
        let topics = derived.topics(member)
        let shown = rootID(member, topics: topics)
        let topicLine = (!topics.isEmpty || shown != nil)
            ? shown.flatMap { workbench.listedSession($0)?.shownTitle }.flatMap { $0.isEmpty ? nil : $0 }
                ?? String(localized: "新话题", bundle: .riffet)
            : nil
        let othersWaiting = workbench.listPresentation.hasOtherWaitingMember(memberId: member.id)
        let behind = Array(members.filter { $0.id != member.id }.prefix(1))
        let barState = TeamBarState(current: member, behind: behind, waiting: othersWaiting, topic: topicLine)
        let avatars = bar.avatarsView(workbench)
        let title = bar.titleView()
        return Group {
            if let shown {
                // A member of a project works in code like any conversation there; the others have the assistant's restrictions.
                ConversationView(workbench: workbench, sessionID: shown, focusApproval: attention == shown,
                                 assistant: member.scope.kind == "project" ? nil : setup, member: member,
                                 teamAvatars: avatars, teamTitle: title)
                    .id(shown)
            } else {
                NewTaskView(workbench: workbench, onStart: { [owner = member.id] session in begin(session.id, owner: owner) }, onOpenSession: { navigator.open($0) },
                            assistant: setup, member: member,
                            pageContent: AnyView(TeamMemberIntro(workbench: workbench, member: member)))
                    .id("compose." + member.id)
                    .toolbar { composeToolbar(avatars: avatars, title: title) }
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
        .task(id: member.id + "\n" + member.projectId) {
            setup.projectID = member.projectId
            await setup.refresh(workbench.api)
        }
        .sheet(isPresented: $membersOpen, onDismiss: applyPickerChoice) {
            TeamMembersSheet(workbench: workbench, members: members, sessions: derived.sessions, currentID: member.id, actions: TeamPanelActions(
                switchTo: { [current = member.id] next in afterPicker = { if next.id != current { switchTo(next.id) } } },
                openSession: { [shown] id in afterPicker = { if id != shown { show(id) } } },
                newMember: { afterPicker = { creating = true } }))
        }
        .sheet(isPresented: $topicsOpen, onDismiss: applyPickerChoice) {
            TeamTopicSheet(member: member, topics: topics, shownID: shown, pick: { [owner = member.id] id in
                afterPicker = { chooseTopic(TeamTopicState(owner: owner, picked: id)) }
            }, newTopic: { [owner = member.id] in
                afterPicker = { chooseTopic(TeamTopicState(owner: owner, newTopic: true)) }
            })
        }
    }

    private func applyPickerChoice() {
        let choice = afterPicker
        afterPicker = nil
        choice?()
    }

    private func chooseTopic(_ next: TeamTopicState) {
        guard resolve(workbench.listPresentation.sortedTeamMembers)?.id == next.owner else { return }
        topic = next
        attention = nil
    }

    /// The conversation the tab shows for [member]: its picked conversation else its newest, none while a new
    /// conversation is being started. A conversation started here counts before the list has it.
    private func rootID(_ member: AgentMember, topics: [Session]) -> String? {
        let topic = self.topic.owner == member.id ? self.topic : TeamTopicState()
        let picked = topic.picked.flatMap { id -> String? in
            if let session = workbench.listedSession(id) { return session.archivedAt == nil ? id : nil }
            return id == topic.started ? id : nil
        }
        if topic.newTopic { return nil }
        return picked ?? topics.first?.id
    }

    @ToolbarContentBuilder private func composeToolbar(avatars: AnyView, title: AnyView) -> some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { avatars }
            .teamTitleBackgroundHidden()
        ToolbarItem(placement: .principal) { title }
            .teamTitleBackgroundHidden()
        ToolbarItem(placement: .topBarTrailing) {
            Button { detailsOpen = true } label: { Image(systemName: "info.circle") }
                .accessibilityLabel(String(localized: "会话信息", bundle: .riffet))
        }
    }

    /// The conversation [owner]'s composer just started; dropped when the tab has moved on to another member since.
    private func begin(_ id: String, owner: String) {
        guard resolve(workbench.listPresentation.sortedTeamMembers)?.id == owner else { return }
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

    /// Where [session] shows on the phone's tab when it is a member's root there: any open conversation of a member on
    /// this server. Nil for the rest, which open as a page.
    @MainActor static func root(of session: Session, in workbench: Workbench) -> TeamRootTarget? {
        let list = workbench.list
        guard list.serverOf(objectId: session.id).isEmpty, let member = workbench.member(of: session) else { return nil }
        guard !memberSessions(member: member, sessions: [session]).isEmpty else { return nil }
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

/// The tab's conversation cache, updated once per list and read for the open member.
@MainActor private final class TeamDerived {
    private var key: HeldIdentity?
    /// This server's conversations: a linked server's are under its own members, whose ids can be the same.
    private(set) var sessions: [Session] = []
    private var topicsByMember: [String: [Session]] = [:]

    func update(_ workbench: Workbench) {
        let list = workbench.list
        let key = HeldIdentity(list)
        guard key != self.key else { return }
        self.key = key
        sessions = !list.hasObjectServers() ? list.sessions : list.sessions.filter { list.serverOf(objectId: $0.id).isEmpty }
        topicsByMember = [:]
    }

    func topics(_ member: AgentMember) -> [Session] {
        if let topics = topicsByMember[member.id] { return topics }
        let topics = memberSessions(member: member, sessions: sessions)
        topicsByMember[member.id] = topics
        return topics
    }
}

/// What the bar's title shows, compared so that only a change reaches it.
struct TeamBarState: Equatable {
    let current: AgentMember
    let behind: [AgentMember]
    let waiting: Bool
    let topic: String?
}

@Observable @MainActor private final class TeamBarModel {
    var state: TeamBarState?
    @ObservationIgnored var openMembers: () -> Void = {}
    @ObservationIgnored var openTopics: () -> Void = {}
}

/// The bar's leading avatars and principal title as stable views for the tab's life, reading its model: handed to
/// the conversation, new views on each pass would count as a change to it and run its body again (ios-performance.md §2.3).
@MainActor private final class TeamBarSlot {
    let model = TeamBarModel()
    private var builtAvatars: AnyView?
    private var builtTitle: AnyView?
    func avatarsView(_ workbench: Workbench) -> AnyView {
        if let builtAvatars { return builtAvatars }
        let view = AnyView(TeamBarAvatarsHost(workbench: workbench, model: model))
        builtAvatars = view
        return view
    }
    func titleView() -> AnyView {
        if let builtTitle { return builtTitle }
        let view = AnyView(TeamBarTitleHost(model: model))
        builtTitle = view
        return view
    }
}

private struct TeamBarAvatarsHost: View {
    let workbench: Workbench
    let model: TeamBarModel

    var body: some View {
        if let state = model.state {
            TeamBarAvatars(workbench: workbench, current: state.current, behind: state.behind, waiting: state.waiting,
                           openMembers: { model.openMembers() })
        }
    }
}

private struct TeamBarTitleHost: View {
    let model: TeamBarModel

    var body: some View {
        if let state = model.state {
            TeamBarTitle(current: state.current, topic: state.topic,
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

/// What a member is for and how it runs, where the conversation will be while composing a new conversation (mobile.md
/// §9.12): a new topic not yet sent, or a member with none.
private struct TeamMemberIntro: View {
    let workbench: Workbench
    let member: AgentMember
    @Environment(\.palette) private var palette

    var body: some View {
        let agent = member.target?.backendId.map { workbench.agentLabel($0) }
        VStack(spacing: RiffetPanelMetrics.gap) {
            if let description = member.description_, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(description).riffetFont(.caption).foregroundStyle(palette.fg2).multilineTextAlignment(.center).lineLimit(2)
            }
            if let agent {
                Text(agent).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
            }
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
