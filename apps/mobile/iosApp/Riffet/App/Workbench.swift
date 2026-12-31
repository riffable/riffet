import Foundation
import Observation
import RiffetKit

/// UI state mirrors the shared client; ordering, projection, retries and command IDs stay in Kotlin.
@MainActor @Observable
final class Workbench {
    let store: SessionStore
    let host: IOSHost
    /// Retained with this workbench so a suspended operation cannot pick up another server's API.
    let api: RiffetApi?
    let baseURL: URL
    let drafts: DraftStore
    let resources: ResourceClient
    /// The entry server's plugins: Agent names and icons, approvals, plugin pages (docs/design/plugin-clients.md §5).
    let plugins: PluginState
    /// Unified inbox state (`ask_user` questions and notices), mirrored from the shared `InboxStore`.
    let inbox: InboxController
    var inboxBadgeCount: Int {
        Int(InboxStoreKt.buildInboxSnapshot(
            list: list,
            inbox: inbox.state,
            approvals: plugins.allApprovals,
            filter: .pending,
            query: "",
            nowMillis: Int64(Date().timeIntervalSince1970 * 1000)
        ).pendingCount)
    }
    private let subscriptions = FlowSubscriptions()
    var error: String?
    func speechFailed(_ message: String) { RiffetToastCenter.shared.show(message, kind: .error) }
    /// The deletion waiting for confirmation, the conversation whose preview is loading, and the last removal
    /// (here or on another device) for pages that show it to drop it.
    var deletion: SessionDeletion?
    private(set) var deletionLoading: String?
    private(set) var removal: SessionRemoval?
    private(set) var notificationError: String?
    var visibleSessionID: String? {
        didSet {
            guard visibleSessionID != oldValue else { return }
            transcriptScrollOwner = nil
            transcriptRefresh.finish()
            if let id = visibleSessionID {
                RiffetNotifications.shared.withdraw(sessionID: id)
                inbox.markSessionNoticesRead(sessionID: id)
            }
        }
    }
    /// The waiting conversations the last notification sweep saw; nil asks for a sweep at the next list.
    @ObservationIgnored private var sweptWaiting: Set<String>?
    private(set) var listPresentation: SessionListPresentation
    var list: SessionListState { listPresentation.list }
    /// The task list can hold its rendered snapshot during a gesture while commands use `list`.
    private(set) var homeList: SessionListState
    private(set) var homeListPresentation: SessionListPresentation
    /// Tab badges derived off the root `body` pass: updated only when the counts actually change.
    private(set) var hasTeamMembers = false
    private(set) var teamBadgeCount = 0
    private(set) var tasksBadgeCount = 0
    @ObservationIgnored private var forceNextHomeList = false
    @ObservationIgnored private let homeListRefresh = ScrollRefreshGate()
    @ObservationIgnored private var homeListScrollOwner: ObjectIdentifier?
    private(set) var selected: Session?
    private(set) var status: NativeStatus?
    /// The server's control snapshot. Nil until hello or a control frame; the composer then keeps its own rules.
    private(set) var control: SessionControlSnapshot?
    private(set) var blockageActionPending = false
    private(set) var runs: [Run] = []
    private(set) var queued: [Run] = []
    private(set) var uncertain: [Run] = []
    private(set) var working = false
    private(set) var interaction: NativeInteraction?
    private(set) var waitingSessionID: String?
    private(set) var canStopStartingRun = false
    private(set) var sendState = ComposerSendState(sending: false, interrupting: false, pendingRunIds: [], error: nil, notice: nil)
    private(set) var connection: RiffetConnectionState = RiffetConnectionStateIdle.shared
    /// What the open conversation shows about its connection (docs/MOBILE.md「连接状态」).
    private(set) var connectionView: ConnectionView = ConnectionViewCurrent.shared
    /// What the task list shows about the server's connection.
    private(set) var listConnection: ConnectionView = ConnectionViewSyncing.shared
    private(set) var context: NativeContext?
    private(set) var history: NativeHistoryState?
    private(set) var loadingHistory = false
    private(set) var historyError: String?
    private(set) var hasNewerHistory = false
    private(set) var loadingNewerHistory = false
    private(set) var newerHistoryError: String?
    private(set) var outline: SyncOutlineState?
    private(set) var outputs: SessionOutputsSummary?
    var marks: SessionMarks? { host.marks }
    private(set) var cachedAt: Int64?
    private(set) var subagents: [StoredSubagent] = []
    private(set) var loadingSubagent: String?
    private(set) var subagentError: String?
    private(set) var presentation: TimelinePresentation?
    @ObservationIgnored private let transcriptRefresh = ScrollRefreshGate()
    @ObservationIgnored private var transcriptScrollOwner: ObjectIdentifier?

    func setTranscriptScrolling(_ scrolling: Bool, sessionID: String, owner: ConversationTranscriptProbe) {
        let ownerID = ObjectIdentifier(owner)
        if scrolling {
            guard visibleSessionID == sessionID else { return }
            transcriptScrollOwner = ownerID
            transcriptRefresh.setScrolling(true)
        } else if transcriptScrollOwner == ownerID {
            transcriptScrollOwner = nil
            transcriptRefresh.finish()
        }
    }

    private func publishTranscript(_ value: TimelinePresentation?) {
        let immediate = presentation?.sessionId != value?.sessionId || presentation?.loaded != value?.loaded
            || presentation?.criticalRefreshRevision != value?.criticalRefreshRevision
        transcriptRefresh.submit(immediate: immediate, requestedRevision: value?.requestedRefreshRevision) { [weak self] in
            self?.presentation = value
        }
    }
    var todos: [TodoEntry] { presentation?.todos ?? [] }
    var goal: SessionGoal? { presentation?.goal }
    /// Subagents still running while the main agent is idle; the stop button and the transcript hint.
    var backgroundSubagents: Int { presentation?.sessionId == selected?.id ? Int(presentation?.backgroundSubagents ?? 0) : 0 }
    /// Subagents and workflows still running after the main agent's turn ended; zero while it works.
    var delegatedAgents: Int { presentation?.sessionId == selected?.id ? Int(presentation?.delegatedAgents ?? 0) : 0 }
    var delegatedWorkflows: Int { presentation?.sessionId == selected?.id ? Int(presentation?.delegatedWorkflows ?? 0) : 0 }
    /// Compaction and background tasks above the composer; empty when the server reports no activity.
    var dock: ActivityDock { presentation?.sessionId == selected?.id ? presentation?.dock ?? ActivityDock(compacting: false, background: 0, tasks: []) : ActivityDock(compacting: false, background: 0, tasks: []) }
    /// The subagents the session spawned, presented by the shared `subagentEntries`.
    var subagentEntries: [SubagentEntry] { presentation?.sessionId == selected?.id ? presentation?.subagents ?? [] : [] }
    func isStopping(activity id: String) -> Bool { presentation?.stoppingActivities.contains(id) ?? false }
    /// The optimistic "停止中" is the store's; the server's later state is what the row finally shows.
    func stop(activity id: String) async { await perform { _ = try await store.stopActivity(activityId: id) } }
    func text(of blobRef: String) async -> String? { try? await store.activityText(blobRef: blobRef) }
    private(set) var transcriptEpoch: Int32?

    /// SKIE cancels the Kotlin reader when SwiftUI retires the detail task.
    func holdExpandedRow(_ key: String, laneID: String?) async {
        if let laneID {
            try? await store.holdExpandedSubagentRow(toolCallId: laneID, key: key)
        } else {
            try? await store.holdExpandedRow(key: key)
        }
    }
    private(set) var backends: [NativeBackendCatalogEntry] = []
    private(set) var backendError: String?
    /// The first agent list has been read (or failed); until then "no agent" is not yet an answer.
    private(set) var backendsLoaded = false
    /// Prevents concurrent /api/backends reads from the cold-start retry loop and foreground/path callbacks.
    @ObservationIgnored private var backendsLoading = false
    /// The last backend read failed before any HTTP answer (local-network race, offline); worth a quiet retry.
    @ObservationIgnored private var backendErrorTransport = false
    /// Invalidates an in-flight auto-retry loop when this workbench is closed or replaced.
    @ObservationIgnored private var backendRetryGeneration = 0
    /// Per-linked-server agents, read-only settings and errors (`docs/SERVER-LINKS.md §5`).
    private(set) var remoteBackends: [String: [NativeBackendCatalogEntry]] = [:]
    private(set) var remoteSettings: [String: AppSettings] = [:]
    private(set) var remoteBackendErrors: [String: String] = [:]
    private(set) var remoteBackendsLoaded: Set<String> = []
    @ObservationIgnored private lazy var remoteHomeStore = RemoteHomeStore(preferences: createAppPreferences())
    /// Linked servers available for new sessions; cached per list snapshot so `body` never bridges `list.linkedStatus`.
    private(set) var homeServerOptions: [HomeServerOption] = []
    /// Active task-target projects; cached per list snapshot so `body` never bridges and filters `list.projects`.
    private(set) var projects: [Project] = []
    /// O(1) Kotlin lookup: never subscript `list.objectServers` from Swift (`Dictionary._unconditionallyBridgeFromObjectiveC`
    /// would copy and NFC-hash all thousands of entries on every single call).
    func serverOf(_ objectID: String?) -> String { objectID.map { list.serverOf(objectId: $0) } ?? "" }
    func serverBadge(for objectID: String?) -> ServerBadgeInfo? { HomeServersKt.serverBadgeFor(objectId: objectID, list: list) }
    func apiForServer(_ serverID: String) -> RiffetApi? { serverID.isEmpty ? api : api?.forServer(serverId: serverID) }
    func backends(for serverID: String) -> [NativeBackendCatalogEntry] { serverID.isEmpty ? backends : (remoteBackends[serverID] ?? []) }
    func backendError(for serverID: String) -> String? { serverID.isEmpty ? backendError : remoteBackendErrors[serverID] }
    func settings(for serverID: String) -> AppSettings? { serverID.isEmpty ? settings : remoteSettings[serverID] }
    func remoteHomeChoice(for serverID: String) -> RemoteHomeChoice? { serverID.isEmpty ? nil : remoteHomeStore.get(serverId: serverID) }
    func rememberRemoteHome(serverID: String, agent: String, profileID: String?) {
        guard !serverID.isEmpty, agent != AgentID.chat else { return }
        remoteHomeStore.set(serverId: serverID, agentId: agent, profileId: profileID)
    }
    /// The name of any Agent id: the server's label while it lists the Agent, else what its plugin declares.
    func agentLabel(_ id: String, serverID: String = "") -> String {
        if id != AgentID.chat, let entry = backends(for: serverID).first(where: { $0.agent == id }), !entry.label.isEmpty { return entry.label }
        return plugins.label(id, serverID: serverID)
    }
    /// The Agents a person picks for a new conversation, in the server's order: everything but quick chat.
    func pickableAgents(serverID: String = "") -> [NativeBackendCatalogEntry] { backends(for: serverID).filter { $0.agent != AgentID.chat } }
    /// The owner's personal info on this server (docs/OWNER.md); nil until first loaded.
    private(set) var owner: OwnerInfo?
    var ownerAvatarURL: URL? { owner.flatMap { api?.ownerAvatarUrl(owner: $0) }.flatMap(URL.init(string:)) }
    var settings: AppSettings? { list.settings }
    var grouping: TimelineGrouping? { presentation?.sessionId == selected?.id ? presentation?.grouping : nil }
    var selectedProject: Project? { project(selected?.projectId) }
    var isConnected: Bool { connection is RiffetConnectionStateLive }
    /// The server answered the latest list read: what "已连接" means outside a conversation.
    var serverReachable: Bool { list.error == nil && list.loaded && list.cachedAt == nil }
    private var catalogs: [String: NativeBackendCatalogEntry] = [:]
    private var catalogRevision: Int64 = -1

    init(store: SessionStore, host: IOSHost, baseURL: URL, signedOut: @escaping () -> Void) {
        self.store = store
        self.host = host
        self.api = host.api
        self.baseURL = baseURL
        let initial = store.listPresentation.value
        let initialList = initial.list
        self.listPresentation = initial
        self.homeListPresentation = initial
        self.homeList = initialList
        self.hasTeamMembers = initialList.teamMembers != nil
        self.teamBadgeCount = Int(initial.badges.team)
        self.tasksBadgeCount = Int(initial.badges.tasks)
        self.projects = initialList.projects.filter { $0.archivedAt == nil && $0.isTaskTarget }
        self.homeServerOptions = HomeServersKt.buildHomeServerOptions(list: initialList)
        self.projectRoots = Dictionary(initialList.projects.map { ($0.id, $0.cwd) }, uniquingKeysWith: { first, _ in first })
        self.drafts = DraftStore(server: baseURL.absoluteString)
        self.resources = ResourceClient(baseURL: baseURL, host: host)
        self.plugins = PluginState(host: host)
        self.inbox = InboxController(host: host)
        subscriptions.observe(store.listPresentation) { [weak self] _ in
            guard let self else { return }
            let latest = store.listPresentation.value
            acceptList(latest)
            sweepNotifications(latest)
        }
        subscriptions.observe(store.openSession) { [weak self] in self?.applyForeground($0) }
        subscriptions.observe(store.removedSessions) { [weak self] ids in self?.sessionsRemoved(ids) }
        subscriptions.observe(store.runs) { [weak self] in self?.runs = $0 }
        subscriptions.observe(store.queued) { [weak self] in self?.queued = $0 }
        subscriptions.observe(store.uncertain) { [weak self] in self?.uncertain = $0 }
        subscriptions.observe(store.connectionView) { [weak self] in self?.connectionView = $0 }
        subscriptions.observe(store.listConnection) { [weak self] in self?.listConnection = $0 }
        subscriptions.observe(store.interactionState) { [weak self] state in
            guard let self else { return }
            let waitingSessionID = state.waiting ? state.sessionId : nil
            if self.waitingSessionID != waitingSessionID { self.waitingSessionID = waitingSessionID }
            if self.interaction !== state.interaction { self.interaction = state.interaction }
        }
        subscriptions.observe(store.context) { [weak self] in self?.context = $0 }
        subscriptions.observe(store.history) { [weak self] in self?.history = $0 }
        subscriptions.observe(store.loadingHistory) { [weak self] in self?.loadingHistory = $0.boolValue }
        subscriptions.observe(store.historyError) { [weak self] in self?.historyError = $0 }
        subscriptions.observe(store.hasNewerHistory) { [weak self] in self?.hasNewerHistory = $0.boolValue }
        subscriptions.observe(store.loadingNewerHistory) { [weak self] in self?.loadingNewerHistory = $0.boolValue }
        subscriptions.observe(store.newerHistoryError) { [weak self] in self?.newerHistoryError = $0 }
        subscriptions.observe(store.outline) { [weak self] in self?.outline = $0 }
        subscriptions.observe(store.outputs) { [weak self] in self?.outputs = $0 }
        subscriptions.observe(store.cachedAt) { [weak self] in self?.cachedAt = $0?.int64Value }
        subscriptions.observe(store.subagents) { [weak self] in self?.subagents = $0 }
        subscriptions.observe(store.loadingSubagent) { [weak self] in self?.loadingSubagent = $0 }
        subscriptions.observe(store.subagentError) { [weak self] in self?.subagentError = $0 }
        subscriptions.observe(store.unauthenticated) { value in if value.boolValue { signedOut() } }
        if let presenter = host.presenter {
            subscriptions.observe(presenter.content) { [weak self] in self?.publishTranscript($0) }
        }
        subscriptions.observe(store.activity) { [weak self] activity in
            guard let self else { return }
            for alert in activity.alerts where alert.session.id != self.visibleSessionID {
                let body: String
                switch alert.kind {
                case .waiting: body = String(localized: "需要你处理", bundle: .riffet)
                case .failed: body = alert.session.error ?? String(localized: "任务失败", bundle: .riffet)
                case .interrupted: body = String(localized: "任务已停止", bundle: .riffet)
                default: body = String(localized: "本轮任务已完成", bundle: .riffet)
                }
                Task {
                    do { try await RiffetNotifications.shared.postSessionUpdate(sessionID: alert.session.id,
                        title: alert.session.shownTitle, body: body, eventID: alert.session.updatedAt, namespace: baseURL.absoluteString) }
                    catch { self.notificationError = String(localized: "通知发送失败：\(error.localizedDescription)", bundle: .riffet) }
                }
            }
        }
        Task { await loadBackendsWithAutoRetry() }
    }

    /// The initial backend read can race the iOS local-network permission/path on first launch
    /// (-1009 "Denied over Wi-Fi"); that settles within seconds, so retry transport failures a
    /// few times instead of leaving the setup card on a stale error until the user taps retry.
    private func loadBackendsWithAutoRetry() async {
        let generation = backendRetryGeneration
        let delays: [UInt64] = [1_500_000_000, 4_000_000_000]
        await loadBackends()
        for delay in delays {
            guard generation == backendRetryGeneration, backendError != nil, backendErrorTransport else { return }
            try? await Task.sleep(nanoseconds: delay)
            guard generation == backendRetryGeneration, !Task.isCancelled else { return }
            await loadBackends()
        }
    }

    /// Update control together with the conversation and connection it describes.
    private func applyForeground(_ state: OpenSessionState) {
        let visit = state.sessionId == nil ? nil : state.epoch
        if transcriptEpoch != visit { transcriptEpoch = visit }
        if let previous = selected?.id, previous != state.selected?.id {
            drafts.cancelUploads(for: "session.\(previous)")
        }
        if state.selected != selected { selected = state.selected }
        if state.status != status { status = state.status }
        if state.control != control { control = state.control }
        if state.blockageActionPending != blockageActionPending { blockageActionPending = state.blockageActionPending }
        if state.working != working { working = state.working }
        if state.interaction != interaction { interaction = state.interaction }
        if state.canStopStartingRun != canStopStartingRun { canStopStartingRun = state.canStopStartingRun }
        if state.sendState != sendState { sendState = state.sendState }
        if (state.connection as? NSObject)?.isEqual(connection) != true { connection = state.connection }
    }

    func close() {
        backendRetryGeneration += 1
        subscriptions.cancelAll()
        resources.invalidateTranscriptImages()
        plugins.close()
        inbox.close()
        transcriptScrollOwner = nil
        homeListScrollOwner = nil
        transcriptRefresh.cancel()
        homeListRefresh.cancel()
        drafts.close()
        store.flush()
    }

    func setHomeListScrolling(_ scrolling: Bool, owner: ObjectIdentifier) {
        if scrolling {
            homeListScrollOwner = owner
            homeListRefresh.setScrolling(true)
        } else if homeListScrollOwner == owner {
            homeListScrollOwner = nil
            homeListRefresh.finish()
        }
    }

    private func acceptList(_ next: SessionListPresentation, userInitiated: Bool = false) {
        let force = userInitiated || (forceNextHomeList && next.list === store.list.value)
        if force { forceNextHomeList = false }
        guard force || listPresentation !== next else { return }
        let wasReachable = serverReachable
        if list !== next.list {
            let nextProjects = next.list.projects
            projectRoots = Dictionary(nextProjects.map { ($0.id, $0.cwd) }, uniquingKeysWith: { first, _ in first })
            projects = nextProjects.filter { $0.archivedAt == nil && $0.isTaskTarget }
            // Approvals are read on every server the list shows: the entry server and each usable linked one.
            let linked = HomeServersKt.buildHomeServerOptions(list: next.list)
            homeServerOptions = linked
            plugins.syncApprovalServers([""] + linked.filter { !$0.isSelf && $0.usable }.map(\.id))
        }
        listPresentation = next
        if !wasReachable, serverReachable, backendError != nil, backendErrorTransport {
            Task { await retryBackendsIfNeeded() }
        }
        homeListRefresh.submit(immediate: force || homeListPresentation.mustPublish(next: next)) { [weak self] in
            guard let self else { return }
            homeListPresentation = next
            if homeList !== next.list {
                homeList = next.list
                let hasTeam = next.list.teamMembers != nil
                if hasTeamMembers != hasTeam { hasTeamMembers = hasTeam }
                let team = Int(next.badges.team)
                if teamBadgeCount != team { teamBadgeCount = team }
                let tasks = Int(next.badges.tasks)
                if tasksBadgeCount != tasks { tasksBadgeCount = tasks }
            }
        }
    }

    private func showLatestHomeList() {
        let latest = store.listPresentation.value
        guard latest.list === store.list.value else { forceNextHomeList = true; return }
        acceptList(latest, userInitiated: true)
    }
    /// Back in the foreground: pushes that arrived meanwhile are checked against the next list read,
    /// not the one from before, which may predate them.
    func withdrawSettledNotifications() { sweptWaiting = nil }
    private func sweepNotifications(_ snapshot: SessionListPresentation) {
        guard snapshot.list.loaded, snapshot.list.cachedAt == nil else { return }
        let waiting = snapshot.waitingSessionIds
        guard waiting != sweptWaiting else { return }
        sweptWaiting = waiting
        RiffetNotifications.shared.withdrawSettled(waiting: waiting) { snapshot.sessionById(sessionId: $0) != nil }
    }
    func project(_ id: String?) -> Project? { list.projects.first { $0.id == id } }
    /// A project's directory without observing the session list: transcript rows that show paths relative
    /// to it would otherwise all re-render on every list update.
    func projectRoot(_ id: String) -> String? { projectRoots[id] }
    func listedSession(_ id: String) -> Session? { listPresentation.sessionById(sessionId: id) }
    @ObservationIgnored private var projectRoots: [String: String] = [:]
    func refresh() { store.refresh() }
    func consumeNotificationError(_ displayed: String) {
        if notificationError == displayed { notificationError = nil }
    }
    func refreshAndWait() async {
        refresh()
        // Give the shared refresh coroutine a turn before observing its loading state.
        try? await Task.sleep(for: .milliseconds(120))
        let deadline = ContinuousClock.now + .seconds(15)
        while list.loading && ContinuousClock.now < deadline && !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(80))
        }
        if !Task.isCancelled { showLatestHomeList() }
    }
    func loadOlder() { store.loadOlder() }
    func loadNewer() { store.loadNewer() }
    func retryNewerHistory() { store.retryNewerHistory() }
    func setReaderAtEnd(_ atEnd: Bool) { store.setReaderAtEnd(atEnd: atEnd) }
    func jumpTo(pos: Int64) { store.jumpTo(pos: pos) }
    func jumpToLatest() { store.jumpToLatest() }
    func open(_ session: Session) { store.select(session: session) }
    @discardableResult
    func open(sessionID: String) async -> Bool {
        if let session = listedSession(sessionID) { open(session); return true }
        if let selected, selected.id == sessionID { open(selected); return true }
        do {
            let target = store.serverOf(objectId: sessionID) ?? ""
            guard let session = try await apiForServer(target)?.session(id: sessionID) else {
                throw ClientFailure(String(localized: "会话不存在或已移除", bundle: .riffet))
            }
            open(session)
            error = nil
            return true
        } catch is CancellationError {
            return false
        } catch {
            self.error = error.riffetMessage
            return false
        }
    }
    private var runtimeActionPendingSession: String?
    var runtimeActionPending: Bool { runtimeActionPendingSession != nil && runtimeActionPendingSession == selected?.id }
    var runtimeControl: NativeRuntimeControl? {
        guard isConnected, let session = selected, session.archivedAt == nil else { return nil }
        return status?.runtimeControl
    }
    func runRuntimeAction(_ action: NativeRuntimeAction, sessionID: String) async {
        guard selected?.id == sessionID, let control = runtimeControl, !runtimeActionPending, let api = api else { return }
        runtimeActionPendingSession = sessionID
        defer { if runtimeActionPendingSession == sessionID { runtimeActionPendingSession = nil } }
        do {
            _ = try await api.nativeRuntimeAction(id: sessionID, action: action.id, revision: control.revision)
            if selected?.id == sessionID { error = nil }
        } catch is CancellationError {} catch {
            if selected?.id == sessionID { self.error = error.riffetMessage }
        }
    }
    func perform(_ action: () async throws -> Void) async {
        do { try await action(); error = nil } catch is CancellationError {} catch { self.error = error.riffetMessage }
    }
    func interrupt(sessionID: String) async {
        do {
            try await store.interrupt(sessionId: sessionID)
        } catch is CancellationError {} catch {
            if selected?.id == sessionID { self.error = error.riffetMessage }
        }
    }
    func send(_ text: String, attachments: [Attachment], interrupt: Bool = false, context: [PromptContextReference] = [], enqueue: Bool = false, onStored: (() -> Void)? = nil) async -> Bool {
        do { return try await (enqueue ? store.enqueue(text: text, attachments: attachments, context: context, onStored: onStored) : store.send(text: text, attachments: attachments, context: context, interrupt: interrupt, onStored: onStored)).boolValue }
        catch { self.error = error.riffetMessage; return false }
    }
    func steer(_ text: String, attachments: [Attachment], context: [PromptContextReference], target: NativeTurnTarget) async -> Bool {
        do { return try await store.steer(text: text, attachments: attachments, context: context, target: target).boolValue }
        catch { self.error = error.riffetMessage; return false }
    }
    /// The conversation is on screen in the foreground; call again when its activity moves.
    func markSeen(_ sessionID: String) { store.markSeen(id: sessionID) }
    func markAllSeen() async {
        await perform {
            try await store.markAllSeen()
            showLatestHomeList()
        }
    }
    func update(_ session: Session, title: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil) async {
        await perform {
            _ = try await store.updateSession(id: session.id, body: SessionUpdate(title: title, tags: tags,
                archived: archived.map { KotlinBoolean(bool: $0) }, pinned: pinned.map { KotlinBoolean(bool: $0) }, toolGroups: nil, extensionsOff: nil))
            showLatestHomeList()
        }
    }
    func updateWorkItemStatus(id: String, status: String) async throws -> WorkItemSummary {
        let updated = try await store.updateWorkItemStatus(id: id, status: status)
        showLatestHomeList()
        return updated
    }
    func requestDeletion(_ session: Session) async {
        guard deletionLoading == nil else { return }
        deletionLoading = session.id
        defer { deletionLoading = nil }
        do {
            let preview = try await store.deletionPreview(id: session.id)
            if let blocker = preview.blocker { error = blocker.text }
            else { deletion = SessionDeletion(session: session, preview: preview) }
        } catch {
            if let http = (error as NSError).userInfo["KotlinException"] as? RiffetHttpException, http.status == 410, http.code == "SESSION_DELETED" {
                sessionsRemoved([session.id])
            } else { self.error = error.riffetMessage }
        }
    }
    func confirmDeletion(_ request: SessionDeletion) async {
        guard !request.submitting else { return }
        request.submitting = true
        request.error = nil
        defer { request.submitting = false }
        do {
            _ = try await store.deleteSession(id: request.session.id, sessionIds: request.preview.sessionIds)
            showLatestHomeList()
            if deletion === request { deletion = nil }
        } catch {
            let code = ((error as NSError).userInfo["KotlinException"] as? RiffetHttpException)?.code
            if code == "SESSION_DELETE_SCOPE_CHANGED", let fresh = try? await store.deletionPreview(id: request.session.id) {
                if let blocker = fresh.blocker { request.error = blocker.text }
                else { request.preview = fresh }
                return
            }
            request.error = error.riffetMessage
        }
    }
    private func sessionsRemoved(_ ids: [String]) {
        resources.invalidateTranscriptImages(removed: ids)
        let gone = Set(ids)
        if let deletion, gone.contains(deletion.session.id) { self.deletion = nil }
        for id in gone { drafts.discard("session.\(id)"); drafts.setReadingAnchor(nil, for: id) }
        showLatestHomeList()
        removal = SessionRemoval(serial: (removal?.serial ?? 0) + 1, ids: gone)
    }
    func updateProject(_ project: Project, name: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil) async throws {
        if name == nil && tags == nil && archived == nil, let pinned {
            _ = try await store.setProjectPinned(id: project.id, pinned: pinned)
            showLatestHomeList()
            return
        }
        guard let api = api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        _ = try await api.updateProject(
            id: project.id,
            name: name,
            tags: tags,
            archived: archived.map(KotlinBoolean.init(bool:)),
            pinned: pinned.map(KotlinBoolean.init(bool:))
        )
        store.refresh()
    }
    func createSession(projectID: String, prompt: String, attachments: [Attachment], agent: String,
                       profileID: String?, model: String?, mode: String?, approval: String?, context: [PromptContextReference] = []) async throws -> Session {
        try await store.createSession(projectId: projectID, prompt: prompt, attachments: attachments,
            backendId: AgentID.builtin(agent), backendProfileId: profileID, model: model, mode: mode, approval: approval, context: context, agentId: agent)
    }
    /// Quiet on failure: the header keeps whatever was last known. A full read is the server's word, even with a lower
    /// revision (a restored backup, a fresh state directory).
    func refreshOwner() async {
        if let info = try? await api?.owner() { owner = info }
    }
    func updateOwnerName(_ name: String) async throws {
        guard let api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        acceptOwner(try await api.updateOwnerName(name: name))
    }
    func uploadOwnerAvatar(_ data: Data, type: String) async throws {
        guard let api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        acceptOwner(try await api.uploadOwnerAvatar(bytes: byteArrayFromData(data: data), type: type))
    }
    func removeOwnerAvatar() async throws {
        guard let api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        acceptOwner(try await api.removeOwnerAvatar())
    }
    func restoreOwnerAvatar(_ avatar: OwnerAvatar) async throws {
        guard let api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        acceptOwner(try await api.restoreOwnerAvatar(sha256: avatar.sha256))
    }
    func deleteOwnerAvatarHistory(_ avatar: OwnerAvatar) async throws {
        guard let api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        acceptOwner(try await api.deleteOwnerAvatarHistory(sha256: avatar.sha256))
    }
    func ownerAvatarURL(_ avatar: OwnerAvatar) -> URL? {
        api.flatMap { URL(string: $0.ownerAvatarUrl(avatar: avatar)) }
    }
    /// Empty on failure, which hides the random-avatar action.
    func ownerAvatarStyles() async -> [OwnerAvatarStyle] {
        (try? await api?.ownerAvatarStyles()) ?? []
    }
    func generateOwnerAvatar(style: OwnerAvatarStyle, seed: String, ink: String, paper: String) async throws {
        guard let api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        acceptOwner(try await api.generateOwnerAvatar(style: style.id, seed: seed, ink: ink, paper: paper))
    }
    func ownerAvatarPreviewURL(style: OwnerAvatarStyle, seed: String, ink: String, paper: String) -> URL? {
        api.flatMap { URL(string: $0.ownerAvatarPreviewUrl(style: style.id, seed: seed, ink: ink, paper: paper)) }
    }
    /// A reply older than what is shown never replaces it.
    private func acceptOwner(_ info: OwnerInfo) {
        if let current = owner, info.revision < current.revision { return }
        owner = info
    }
    func loadBackends() async {
        guard !backendsLoading else { return }
        backendsLoading = true
        defer { backendsLoading = false; backendsLoaded = true }
        do { backends = try await api?.backends() ?? []; backendError = nil; backendErrorTransport = false }
        // Transport failures arrive as Ktor-wrapped NSError dumps ("Exception in http request:
        // Error Domain=NSURLErrorDomain…"); route them through the same human wording as pairing
        // and the session list instead of showing the ObjC description on the setup card.
        catch {
            // A Kotlin network exception bridges with status 0; an HTTP answer (4xx/5xx) is authoritative.
            backendErrorTransport = error.riffetStatus == 0
            backendError = AppModel.connectionMessage(error.riffetMessage)
        }
    }

    /// Retry a failed transport-level backend read when the network path recovers or the app returns
    /// to the foreground; a successful read clears the error. No-op once healthy or on HTTP errors.
    func retryBackendsIfNeeded() async {
        guard backendError != nil, backendErrorTransport, !backendsLoading else { return }
        await loadBackends()
    }
    /// Reads a linked server's agents and read-only defaults (`docs/SERVER-LINKS.md §5`).
    func loadRemoteConfig(serverID: String, reload: Bool = false) async {
        guard !serverID.isEmpty else { return }
        if !reload, remoteBackends[serverID] != nil { return }
        guard let targetApi = apiForServer(serverID) else { return }
        defer { remoteBackendsLoaded.insert(serverID) }
        do {
            let fetched = try await targetApi.backends()
            remoteBackends[serverID] = fetched
            remoteBackendErrors[serverID] = nil
            if let fetchedSettings = try? await targetApi.settings() {
                remoteSettings[serverID] = fetchedSettings
            }
        } catch {
            remoteBackendErrors[serverID] = AppModel.connectionMessage(error.riffetMessage)
        }
    }
    /// The catalog [loadCatalog] would answer without a request, so a page can show it in its first pass.
    func cachedCatalog(_ agent: String, profileID: String?, projectID: String?, serverID: String = "") -> NativeBackendCatalogEntry? {
        guard catalogRevision == list.backendRevision else { return nil }
        return catalogs["\(serverID)|\(agent)|\(profileID ?? "")|\(projectID ?? "")"]
    }
    func loadCatalog(_ backend: NativeBackendId, profileID: String?, projectID: String?, reload: Bool = false, serverID: String = "") async throws -> NativeBackendCatalogEntry? {
        try await loadCatalog(AgentID.wire(backend), profileID: profileID, projectID: projectID, reload: reload, serverID: serverID)
    }
    func loadCatalog(_ agent: String, profileID: String?, projectID: String?, reload: Bool = false, serverID: String = "") async throws -> NativeBackendCatalogEntry? {
        if catalogRevision != list.backendRevision {
            catalogs.removeAll(keepingCapacity: true)
            catalogRevision = list.backendRevision
        }
        let key = "\(serverID)|\(agent)|\(profileID ?? "")|\(projectID ?? "")"
        if !reload, let entry = catalogs[key] { return entry }
        guard let targetApi = apiForServer(serverID) else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
        let revision = list.backendRevision
        let entry = try await targetApi.agentCatalog(agentId: agent, profileId: profileID, projectId: projectID, allModels: false, global: projectID == nil)
        guard revision == list.backendRevision else { throw CancellationError() }
        catalogs[key] = entry
        return entry
    }
}

struct ClientFailure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

extension SessionState {
    var isActive: Bool { self == .starting || self == .running || self == .waiting || self == .cancelling }
    var label: String {
        switch self {
        case .starting: String(localized: "正在启动", bundle: .riffet)
        case .running: String(localized: "正在处理", bundle: .riffet)
        case .waiting: String(localized: "等待你处理", bundle: .riffet)
        case .cancelling: String(localized: "正在停止", bundle: .riffet)
        case .interrupted: String(localized: "已停止", bundle: .riffet)
        case .failed: String(localized: "执行失败", bundle: .riffet)
        case .archived: String(localized: "已归档", bundle: .riffet)
        default: String(localized: "本轮已结束", bundle: .riffet)
        }
    }
}

/// Conversations the server no longer has; `serial` makes two removals of the same ids distinct.
struct SessionRemoval: Equatable {
    let serial: Int
    let ids: Set<String>
}

/// A deletion waiting for the reader's word: what the server said it removes, and how the confirmation is going.
@MainActor @Observable
final class SessionDeletion: Identifiable {
    let session: Session
    var preview: SessionDeletionPreview
    var submitting = false
    var error: String?
    init(session: Session, preview: SessionDeletionPreview) { self.session = session; self.preview = preview }
}

extension Project {
    /// A directory a task can run in: not the server's quick-chat home, a task's private workspace or the assistant's directory.
    var isTaskTarget: Bool { !isQuickChat && system != "task-workspace" && system != "assistant" }
}
