import AVFAudio
import SwiftUI
import RiffetKit

struct ConversationView: View {
    let workbench: Workbench
    let sessionID: String
    var focusApproval = false
    var focusSequence: Int64? = nil
    /// Set for the assistant's main conversation (docs/ASSISTANT.md §3.1): a fixed title, and its setup in the session info.
    var assistant: AssistantSetup? = nil
    /// Set for a team member's main conversation: its avatar and name stand in the title.
    var member: AgentMember? = nil
    /// Set on the phone's 团队 tab (mobile.md §9.12): the current avatar sits in the leading slot and the title stands
    /// in the principal slot, ⓘ opens the details, and the ⋯ menu is left to the details' head.
    var teamAvatars: AnyView? = nil
    var teamTitle: AnyView? = nil
    @Environment(\.padLayout) var padLayout
    @Environment(\.padScene) var padScene
    @Environment(\.teamNavigator) var teamNavigator
    @Environment(\.sessionNavigator) var sessionNavigator
    @State var memberPicker = false
    @State var inlineSubagent: ConversationSubagentRoute?
    @State var branch: (project: String, name: String)?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.palette) var palette
    @Environment(ThemeStore.self) private var themeStore
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase
    @State var feedback = ConversationFeedback()
    @State private var feedbackRowVisible = false
    @State var feedbackDetail: SessionNotice.Detail?
    @State var restored = false
    /// The connection the bar shows: `workbench.connectionView` once it has held (`ConnectionIndicator.settle`).
    @State var shownConnection: ConnectionView = ConnectionViewCurrent.shared
    @State private var spinnerSince = Date.distantPast
    @State var scrollRequest: ConversationTranscriptList.Request?
    @State var userScrolled = false
    @State var nearBottom = true
    @State var atBottom = false
    @State private var historyPrefetch = TranscriptHistoryPrefetch()
    @State var followsTail = true
    @State var unread = false
    @State var approvalVisible = false
    /// The `/` or `@` token being typed; its menu docks above the composer.
    @State var menu: ComposerMenuToken?
    @State var slash = ComposerSlashCatalog()
    /// The persistent composer dock's height; the transcript ends above it. Not read by this body.
    @State var composerHeight = ConversationComposerHeight()
    /// The floating overlay height above the persistent dock (menus, blockage, send errors); offsets
    /// floating buttons and toasts without feeding into `contentInset.bottom`. Not read by this body.
    @State var floatingAboveHeight = ConversationComposerHeight()
    /// The last read, with the key it was read for; it redraws the page when the read lands.
    @State var loadedCatalog: (key: String, entry: NativeBackendCatalogEntry)?
    @State var catalogError: String?
    @State var catalogLoading = false
    @State var sendingScroll = 0
    @State var submittedInteractionRevision = 0
    @State var terminal = false
    @State var openingTerminal = false
    @State var openGitChanges = false
    @State var openModelPanelTrigger = 0
    @State var requiredSettings: String?
    @State var terminalResume = false
    /// A reopen is in flight; `restarting` when it is 「重启并应用」 rather than a plain resume.
    @State var resuming = false
    @State var restarting = false
    @State var restartBinding: SessionNativeRuntime?
    @State var didFocusApproval = false
    @State var didFocusMessage = false
    @State var focusPage: (cursor: String, presentedRevision: Int64, sourceRevision: Int64)?
    @State var focusError: String?
    @State var focusedRow: String?
    @State var outline = false
    @State var turnQuery = ""
    @State var jumpTarget: String?
    @State var pendingJumpPos: Int64?
    @State private var lastNewerPageKey: String?
    @State var information = false
    @State var speech = AppleReplySpeech()
    /// What the details panel asked for, run once the panel has been dismissed.
    @State var afterDetails: (() -> Void)?
    @State var processExpansion: [String: Bool] = [:]
    /// Process blocks the fold rule keeps open (`canAutoFold` false), to see the pass one may fold.
    @State private var heldProcesses: Set<String> = []
    @State private var disclosureState = ConversationDisclosureState()
    @State private var marksRevision = 0
    @State private var rowCache = TranscriptRowCache()
    @State private var toolPresentations = ConversationToolPresentationMemo()
    @State private var presence = PagePresence()
    @State private var selection: ConversationSelection?
    @State var composerFocusRequest = 0
    @FocusState var composerFocused: Bool
    @Environment(\.phoneHomeTabs) private var fallbackTabs
    @State var renaming = false
    @State var renameTitle = ""
    /// The bare local slash queries (/help /skills /mcp /usage /permissions) shown as sheets.
    @State var slashQuery: ConversationSlashQuery?
    @State var findState: FindState?
    @State var probe = ConversationTranscriptProbe()
    /// What the transcript's drawn prose reaches: links, quoting, and the views of blocks that stay SwiftUI.
    @State private var proseActions = TranscriptProseActions()
    @State private var linkTarget: ConversationLinkTarget?
    /// A find target whose cell is not drawn yet, and how many passes it has waited for it.
    @State var pendingFind: (target: FindTarget, passes: Int)?
    /// How far the find bar reaches below the top bar; rows rest below it.
    @State var findReach: CGFloat = 0
    @State var collaboration = ConversationCollaborationState()
    let ledger = ConversationInteractionLedger.shared
    var ledgerKey: String { "\(workbench.baseURL.absoluteString)|\(sessionID)" }
    var session: Session? { (workbench.selected?.id == sessionID ? workbench.selected : nil) ?? workbench.listedSession(sessionID) }
    /// Rows newer than the resident window exist: its tail is not the session's latest.
    var hasNewer: Bool { workbench.selected?.id == sessionID && workbench.hasNewerHistory }
    /// Full session outline turns from `/outline`, falling back to the resident window's turns.
    var fullOutlineTurns: [TurnOutlineV3] {
        guard let state = workbench.outline, state.sessionId == sessionID else { return [] }
        return state.turns
    }
    var hasAnyTurns: Bool { !fullOutlineTurns.isEmpty || workbench.presentation?.turns.isEmpty == false }
    var blockage: SessionBlockage? {
        guard workbench.selected?.id == sessionID, session?.archivedAt == nil else { return nil }
        return workbench.control?.blockage
    }
    var rows: [any TimelineRow] { workbench.presentation?.sessionId == sessionID ? workbench.grouping?.rows ?? [] : [] }
    var ready: Bool { workbench.presentation?.sessionId == sessionID && workbench.presentation?.loaded == true }
    private var lastVersion: String { guard workbench.presentation?.sessionId == sessionID, let item = workbench.grouping?.items.last else { return "" }; return "\(item.key)|\(ObjectIdentifier(item as AnyObject))" }
    /// Changes when the rows held are replaced or grow, e.g. by the page a find step loaded.
    private var findWindow: String { "\(workbench.grouping?.items.first?.key ?? "")|\(workbench.grouping?.items.count ?? 0)" }
    private var processVersion: [String] { rows.compactMap { $0 as? TimelineRowProcess }.map { "\($0.key)|\($0.running)|\($0.endsTurn)|\($0.issueCount)|\($0.canAutoFold)" } }
    private var scrollAccessibilityValue: String {
        let position = !ready ? String(localized: "正在加载", bundle: .riffet) : atBottom ? String(localized: "已到会话结尾", bundle: .riffet) : String(localized: "正在回看历史", bundle: .riffet)
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-conversation-diagnostics") {
            return position + ";route=" + sessionID + ";selected=" + (workbench.selected?.id ?? "nil") + ";presentation=" + (workbench.presentation?.sessionId ?? "nil") + ";loaded=\(workbench.presentation?.loaded == true);rows=\(rows.count);restored=\(restored);follows=\(followsTail);userScrolled=\(userScrolled)"
        }
        #endif
        return position
    }
    /// The catalog the page can draw now: the one cached from an earlier visit first, the fresh read after it.
    var catalog: NativeBackendCatalogEntry? {
        SessionCatalogCache.entries[catalogCacheKey] ?? loadedCatalog.flatMap { $0.key == catalogCacheKey ? $0.entry : nil }
    }
    var catalogCacheKey: String { workbench.baseURL.absoluteString + "|" + catalogKey }
    var catalogKey: String { "\(sessionID)|\(session?.agentID ?? "")|\(session?.backendProfileId ?? "")|\(workbench.list.backendRevision)" }
    /// On screen in the foreground: what arrives is seen, on every device.
    private var seenActivity: String? {
        guard scenePhase == .active, workbench.visibleSessionID == sessionID, let session else { return nil }
        return session.lastActivityAt ?? session.createdAt
    }
    var feedbackVisible: Bool {
        scenePhase == .active && ready && workbench.visibleSessionID == sessionID && !terminal && !information && !outline && selection == nil && feedbackDetail == nil && !renaming && restartBinding == nil
    }

    private var speechSession: String? {
        guard scenePhase == .active, workbench.visibleSessionID == sessionID, ready, workbench.plugins.speechPlugin != nil,
              !terminal, inlineSubagent == nil,
              workbench.connection is RiffetConnectionStateLive, workbench.selected?.id == sessionID,
              workbench.cachedAt == nil, workbench.serverBadge(for: sessionID)?.offline != true else { return nil }
        return sessionID
    }

    var body: some View {
        Group {
            if let session { conversation(session) }
            else if let error = workbench.error {
                ContentUnavailableView { Label("无法打开会话", systemImage: "exclamationmark.bubble") } description: { Text(AppModel.connectionMessage(error)) } actions: { Button("重试") { Task { await workbench.open(sessionID: sessionID) } } }
            } else { ProgressView() }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if teamTitle != nil && session == nil { fallbackTabs?.standalone }
        }
        .modifier(ComposerToastClearance(height: composerHeight, floatingAbove: floatingAboveHeight)).environment(\.agentServer, workbench.serverOf(sessionID)) // its server names its Agent
        .onAppear {
            presence.shown = true
            // When another tab pushes a page, SwiftUI shows this tab's page for an instant and hides it again
            // in the same update; only a page still shown after that update is the one in front.
            DispatchQueue.main.async { if presence.shown { workbench.visibleSessionID = sessionID } }
        }
        .onDisappear {
            speech.displayedSession = nil
            cancelPendingJump(); presence.shown = false; feedback.pause()
            if workbench.visibleSessionID == sessionID { workbench.visibleSessionID = nil }
        }
        .modifier(ConversationCollaborationHost(workbench: workbench, sessionID: sessionID, collaboration: collaboration, openSession: sessionNavigator.open))
        .onChange(of: speechSession, initial: true) { _, session in speech.displayedSession = session }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { note in
            if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                speech.close()
            }
        }
        .onChange(of: feedbackSource, initial: true) { _, _ in updateFeedback() }
        .onChange(of: feedbackVisible) { _, _ in updateFeedback() }
        .onChange(of: seenActivity, initial: true) { _, activity in
            if activity != nil { workbench.markSeen(sessionID) }
            if scenePhase != .active { workbench.setTranscriptScrolling(false, sessionID: sessionID, owner: probe) }
        }
        .task(id: String(describing: workbench.connectionView)) {
            await ConnectionIndicator.settle(shown: $shownConnection, next: workbench.connectionView, spinnerSince: $spinnerSince)
        }
        .onChange(of: ledgerKey, initial: true) { _, _ in
            speech.close()
            feedbackDetail = nil
            feedbackRowVisible = false
            updateFeedback()
        }
        .task(id: sessionID) {
            // The store follows one conversation: a page shown for an instant (see `onAppear`) must not take
            // it from the one in front, which then waits on a conversation it is not following.
            await Task.yield()
            guard !Task.isCancelled, presence.shown else { return }
            await workbench.open(sessionID: sessionID)
        }
        .modifier(DismissOnRemoval(workbench: workbench, sessionID: sessionID))
        // A conversation already loaded is ready before `onAppear` makes this page the visible one.
        .onChange(of: workbench.visibleSessionID) { _, id in if id == sessionID { restore() } else { cancelPendingJump() } }
        .task(id: catalogKey) { if let session { await loadCatalog(session) } }
    }

    private func conversation(_ session: Session) -> some View {
        let draft = workbench.drafts.draft("session.\(sessionID)")
        let notice = primaryNotice(draft)
        let transcript = Group {
            if ready {
                let builtRows = transcriptRows(session, draft: draft)
                ConversationTranscriptList(
                    rows: builtRows, rowsToken: rowCache.token, request: scrollRequest,
                    followsTail: followsTail, accessibilityValue: scrollAccessibilityValue,
                    currentApprovalID: activeInteractionRowID,
                    bottomInset: padLayout.tabletop == nil ? composerHeight : nil,
                    topInset: topInset,
                    topKey: rows.first?.key,
                    onPosition: { near, at, approval, topKey in
                        nearBottom = near; atBottom = at; approvalVisible = approval
                        if historyPrefetch.settledFirstKey != topKey { historyPrefetch.settledFirstKey = topKey }
                        let readerAtEnd = at || (near && !hasNewer)
                        workbench.setReaderAtEnd(readerAtEnd)
                        if at && !hasNewer { unread = false }
                        if near && hasNewer && !workbench.loadingNewerHistory && workbench.newerHistoryError == nil,
                           let tailKey = rows.last?.key, tailKey != lastNewerPageKey {
                            lastNewerPageKey = tailKey
                            workbench.loadNewer()
                        }
                    },
                    onBeginDragging: {
                        // A late history page or find pass must not reclaim the reader's position.
                        pendingFind = nil
                        cancelPendingJump()
                        if focusSequence != nil { didFocusMessage = true; focusPage = nil }
                        userScrolled = true
                        followsTail = false
                        if !padLayout.isTablet && !draft.hasNonBlankText { composerFocused = false }
                    },
                    onEndDragging: { followsTail = $0 && !hasNewer },
                    onScrollInteraction: { workbench.setTranscriptScrolling($0, sessionID: sessionID, owner: probe) },
                    criticalRefreshRevision: rowRevision(workbench.presentation?.criticalRefreshRevision ?? 0, waitingForInteraction, interactionVersion,
                                                         submittedInteractionRevision, workbench.sendState.interrupting,
                                                         workbench.loadingNewerHistory, workbench.newerHistoryError ?? "", collaboration.agentCalls.revision),
                    requestedRefreshRevision: workbench.presentation?.requestedRefreshRevision,
                    onFeedbackVisibility: { feedbackRowVisible = $0 },
                    probe: probe,
                    proseActions: prepareProseActions(session, draft: draft),
                    origin: workbench.baseURL,
                    codeTheme: themeStore.codeTheme
                )
                // Transcript rows scroll under the bar and the composer.
                .ignoresSafeArea(.container, edges: padLayout.tabletop == nil ? .vertical : .top)
                .environment(\.conversationReadAction, { followsTail = false; userScrolled = true })
                .environment(\.conversationDisclosureState, disclosureState)
                .environment(\.conversationSelectText, { selection = ConversationSelection(text: $0) })
                .environment(\.conversationQuote, { quote($0, into: draft) })
                .environment(\.conversationMarkActions, workbench.marks.map { marks in
                    ConversationMarkActions(
                        isMarked: { marks.messageMark(sessionId: sessionID, item: $0) != nil },
                        toggle: { item, text in toggleReplyMark(item: item, text: text) }
                    )
                })
                .environment(\.conversationRetryFailedRun, ConversationWorkbenchCommands.retryFailedRunHandler(for: session, workbench: workbench, beforeSend: jumpToLatest))
                .environment(\.conversationFailureRecovery, { target in failureRecovery(target, for: session) })
                .environment(\.conversationFeedbackActive, feedbackVisible)
                .environment(\.conversationFindProbe, probe)
                .environment(\.openInlineSubagent, padLayout.isTablet && PadLayout.canDockInspector(padLayout.width) ? { route in
                    inlineSubagent = route
                    padScene?.inspectorOpen = true
                } : nil)
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .background(palette.bg)
        .modifier(SessionNoticeLayer(notice: notice?.aboveDock == true ? nil : notice, feedback: feedback, top: noticeTop))
        .modifier(ConversationLinkSheets(target: $linkTarget, workbench: workbench, projectID: session.projectId))
        .modifier(ConversationFindLayer(find: workbench.store.find, state: $findState, land: landFind, topRowKey: { probe.topRowKey() }, window: findWindow, retry: resolveFind, reach: $findReach))
        .onChange(of: lastVersion) { _, _ in
            guard restored else { return }
            if focusSequence != nil && !didFocusMessage { focusMessage(); return }
            if !followsTail { unread = true }
        }
        .onChange(of: interactionVersion) { _, _ in
            observeInteraction()
            // The question sits at the tail of the transcript; following the tail reveals it.
            if liveInteraction != nil && focusApproval && !didFocusApproval && !userScrolled {
                followsTail = true; didFocusApproval = true
            }
        }
        .onChange(of: ready, initial: true) { _, loaded in
            if loaded { observeInteraction(); restore() }
        }
        .onChange(of: processVersion, initial: true) { _, _ in updateProcessExpansion() }
        .task(id: "\(sessionID)|\(workbench.marks.map(ObjectIdentifier.init)?.hashValue ?? 0)") {
            guard let marks = workbench.marks else { return }
            marks.watch(sessionId: sessionID)
            defer { marks.unwatch(sessionId: sessionID) }
            var last = marks.marks(sessionId: sessionID)
            for await _ in marks.bySession {
                guard !Task.isCancelled else { return }
                let next = marks.marks(sessionId: sessionID)
                if next != last {
                    last = next
                    marksRevision &+= 1
                }
            }
        }
        .onChange(of: rows.first?.key) { _, _ in
            resolvePendingJump()
            if focusSequence != nil && !didFocusMessage { focusMessage() }
        }
        .onChange(of: rows.last?.key) { _, _ in lastNewerPageKey = nil }
        .onChange(of: workbench.newerHistoryError) { _, error in if error != nil { lastNewerPageKey = nil } }
        .onChange(of: workbench.presentation?.requestedRefreshRevision) { _, _ in
            focusMessage()
            resolvePendingJump()
        }
        .onChange(of: olderPageKey) { _, key in
            guard let key else { return }
            historyPrefetch.didRequest(key)
            workbench.loadOlder()
        }
        .onChange(of: workbench.loadingHistory) { _, loading in if !loading && focusSequence != nil && !didFocusMessage { focusMessage() } }
        .onChange(of: workbench.historyError) { _, error in if error != nil { focusMessage() } }
        return transcript.riffetTypeBoundary()
        // What the reader just sent is what they want to watch.
        .onChange(of: sendingScroll) { _, _ in jumpToLatest() }
        .onChange(of: hasNewer) { _, newer in
            workbench.setReaderAtEnd(atBottom || (nearBottom && !newer))
            if !newer { lastNewerPageKey = nil }
        }
        .onChange(of: jumpTarget) { _, key in
            guard let key, workbench.visibleSessionID == sessionID else { return }
            followsTail = false; focusedRow = key; userScrolled = true; processExpansion[key] = true
            scrollRequest = .init(target: key, anchor: .top); jumpTarget = nil
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            composer(session, draft: draft, notice: notice?.aboveDock == true ? notice : nil)
                .frame(minHeight: padLayout.tabletop.map { padLayout.height - $0.minY }, alignment: .bottom)
        }
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        .navigationDestination(isPresented: $terminal) { TerminalPage(workbench: workbench, projectID: session.projectId, sessionID: session.id, terminalID: session.terminalId).id(session.id) }
        .navigationDestination(isPresented: $openGitChanges) {
            if let project = workbench.project(session.projectId) { ProjectChangesView(workbench: workbench, project: project) }
        }
        .navigationDestination(item: $requiredSettings) { target in
            NativeProvidersView(workbench: workbench, agentSettings: target == "settings", initialBackend: AgentID.builtin(session.agentID))
        }
        .sheet(isPresented: $information, onDismiss: { afterDetails?(); afterDetails = nil }) {
            details(session)
        }
        .sheet(isPresented: $outline) { turnOutline }
        .sheet(isPresented: $terminalResume) { TerminalResumeSheet(workbench: workbench, sessionID: sessionID) }
        .sheet(item: $selection) { ConversationSelectionSheet(selection: $0) }
        .sheet(item: $feedbackDetail) { noticeDetails($0, session: session, draft: draft) }
        .sheet(item: $slashQuery) { query in
            ConversationSlashQuerySheet(
                kind: query, session: session, workbench: workbench, catalog: catalog,
                extraCommands: workbenchSlashItems(session)
            )
        }
        .alert("重启并应用？", isPresented: Binding(get: { restartBinding != nil }, set: { if !$0 { restartBinding = nil } })) {
            Button("取消", role: .cancel) { restartBinding = nil }
            Button("重启并应用", role: .destructive) {
                let binding = restartBinding
                restartBinding = nil
                Task { await resume(restartBinding: binding) }
            }
        } message: { Text("运行中的任务会中断，会话记录保留") }
        .alert("重命名会话", isPresented: $renaming) {
            TextField("名称", text: $renameTitle)
            Button("保存") {
                let title = renameTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if !title.isEmpty { Task { await workbench.update(session, title: title) } }
            }.disabled(renameTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("取消", role: .cancel) {}
        }
        // Felt, not seen: a message left, the agent needs you, or the turn ended while you watch.
        .sensoryFeedback(.impact(weight: .light), trigger: sendingScroll)
        .sensoryFeedback(trigger: hapticPhase) { old, new in
            if new == "attention" && old != "attention" { return .warning }
            if old == "busy" && new == "idle" { return .success }
            return nil
        }
        .toolbar(padLayout.verticalBar ? .automatic : .hidden, for: .bottomBar)
        .toolbar { if !padLayout.isTablet { conversationToolbar(session) } }
        .toolbar(padLayout.isTablet ? .hidden : .automatic, for: .navigationBar)
        .navigationBarBackButtonHidden(padLayout.isTablet)
        .focusedSceneValue(\.workbenchInspector, toggleDetails)
        // The tablet's bar is the page's own; on a phone it is only the member picker's anchor.
        .riffetTopBar(material: padLayout.isTablet) {
            if padLayout.isTablet || memberPicker {
                padToolbar(session).riffetTypeBoundary()
                    .frame(height: padLayout.isTablet ? nil : 0)
                    .opacity(padLayout.isTablet ? 1 : 0)
            }
        }
        .padding(.trailing, padLayout.inspectorDocked ? RiffetMetrics.detailsWidth : 0)
        .overlay(alignment: .trailing) {
            if padLayout.showsInspector {
                ZStack(alignment: .trailing) {
                    if !padLayout.inspectorDocked { PadScrim { padScene?.inspectorOpen = false } }
                    details(session, embedded: true)
                        .frame(width: RiffetMetrics.detailsWidth)
                        .background(palette.bgSidebar.ignoresSafeArea())
                        .modifier(PadPaneShadow(floating: !padLayout.inspectorDocked))
                }
            }
        }
        .onChange(of: padLayout.showsInspector) { _, visible in if !visible { inlineSubagent = nil } }
    }

    private func transcriptRows(_ session: Session, draft: MessageDraft) -> [ConversationTranscriptList.Row] {
        rowCache.begin(scope: sessionID + "|" + session.projectId)
        let records = ledger.records(for: ledgerKey)
        let presentation = workbench.presentation?.sessionId == sessionID ? workbench.presentation : nil
        let find = findHighlight
        let active = activeInteraction
        let activeID = active?.id
        let activeKey = (!hasNewer ? active : nil).map { "\($0.id)|\($0.revision)" }
        let workingLabel = workingFooterLabel
        let agents = workbench.delegatedAgents, workflows = workbench.delegatedWorkflows
        let environment = rowRevision(colorScheme, dynamicTypeSize, locale.identifier, themeStore.codeThemeId)
        let expandedMap = effectiveProcessExpansion()
        let planFingerprint = rowCache.fingerprint(
            presentation: presentation, readingAbove: !nearBottom, focusedRow: focusedRow,
            expanded: expandedMap, find: find, activeInteraction: activeKey, workingLabel: workingLabel,
            working: workbench.working, agents: agents, workflows: workflows,
            loadingNewer: workbench.loadingNewerHistory, newerError: workbench.newerHistoryError,
            supportsTerminal: supportsTerminal, environment: environment, blockage: blockage, records: records,
            disclosureVersion: disclosureState.version, toolRunVersion: ConversationToolRunChoices.shared.version,
            marksRevision: marksRevision, agentCallsRevision: collaboration.agentCalls.revision
        )
        if let cached = rowCache.hit(fingerprint: planFingerprint) {
            probe.entries = rowCache.cachedEntries
            return cached
        }
        let byRow = Dictionary(grouping: records, by: \.afterRow)
        let rows = presentation?.grouping.rows ?? []
        let compactAbove = (presentation?.compactAbove ?? []).map(\.boolValue)
        // Keyed by Kotlin strings: a hit compares through Unicode normalisation, so the keys are copied
        // native once rather than compared slowly for every entry.
        let speeds = (presentation?.speeds ?? [:]).reduce(into: [String: SpeedTag]()) { $0[ConversationRenderPlan.nativeKey($1.key)] = $1.value }
        let entries = ConversationRenderPlan.entries(rows: rows, compactAbove: compactAbove, expanded: expandedMap, focusedRow: focusedRow,
                                                     scope: workbench.baseURL.absoluteString + "|" + sessionID, readingAbove: !nearBottom,
                                                     disclosureState: disclosureState, root: workbench.projectRoot(session.projectId), tools: toolPresentations)
        var result: [ConversationTranscriptList.Row] = []
        func append<V: View>(_ id: String, revision: AnyHashable, top: CGFloat = 0, highlight: ConversationFindHighlight? = nil, content: @autoclosure () -> V) {
            let revision = highlight.map { rowRevision(revision, environment, $0) } ?? rowRevision(revision, environment)
            if let kept = rowCache.row(id), kept.top == top, kept.row.revision == revision {
                result.append(kept.row)
                return
            }
            let content = content()
            let row = ConversationTranscriptList.Row(id: id, revision: revision, content: AnyView(content
                .environment(\.conversationFindHighlight, highlight)
                .modifier(ConversationFindFlash(highlight: highlight))
                .environment(\.colorScheme, colorScheme).environment(\.dynamicTypeSize, dynamicTypeSize).environment(\.locale, locale)
                .environment(\.conversationReadingHistory, !nearBottom).environment(\.conversationFocusedRow, focusedRow)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.top, top)))
            rowCache.keep(id, (top, row))
            result.append(row)
        }
        /// A row drawn as native prose: laid out off the main thread (ios-performance.md §2.16).
        func appendProse(_ id: String, revision: AnyHashable, highlight: ConversationFindHighlight?, content: TranscriptProseContent) {
            let revision = highlight.map { rowRevision(revision, environment, $0) } ?? rowRevision(revision, environment)
            if let kept = rowCache.row(id), kept.top == content.top, kept.row.revision == revision, kept.row.prose != nil {
                result.append(kept.row)
                return
            }
            let row = ConversationTranscriptList.Row(id: id, revision: revision, content: AnyView(EmptyView()), prose: content)
            rowCache.keep(id, (content.top, row))
            result.append(row)
        }
        /// High-frequency non-prose transcript row rendered via a pooled pure-UIKit cell.
        func appendNative(_ id: String, revision: AnyHashable, top: CGFloat, content: TranscriptNativeRow) {
            let revision = rowRevision(revision, environment, content.kindTag)
            if let kept = rowCache.row(id), kept.top == top, kept.row.revision == revision, kept.row.native?.kindTag == content.kindTag {
                result.append(kept.row)
                return
            }
            let row = ConversationTranscriptList.Row(id: id, revision: revision, content: AnyView(EmptyView()), native: content)
            rowCache.keep(id, (top, row))
            result.append(row)
        }
        func appendRecords(_ values: [ConversationInteractionLedger.Record]) {
            // The active question sits at the tail of the transcript; settled records remain in place.
            for record in values where record.id != activeID {
                append("approval." + record.id,
                       revision: rowRevision(record.interaction.revision, record.waiting, record.confirmed, record.result ?? ""),
                       top: 12, content: interactionRecord(record, session: session))
            }
        }
        if rows.isEmpty && !workbench.working && active == nil {
            append("meta.empty", revision: 0, top: 20, content: ContentUnavailableView("还没有消息", systemImage: "bubble.left.and.text.bubble.right"))
        }
        appendRecords(byRow[nil] ?? [])
        probe.entries = entries
        for entry in entries {
            let speed = speeds[entry.rowKey]
            // Only a process rendered as one cell reads `readingHistory` (to
            // decide its post-run fold). Putting the scroll-derived flag in
            // every row's revision reconfigured — and re-measured — the whole
            // list each time the reader crossed the near-bottom threshold.
            let historySensitive = switch entry.content {
            case let .row(row): row is TimelineRowProcess
            default: false
            }
            let blockageRevision: String = {
                guard let blockage else { return "" }
                switch entry.content {
                case let .row(row):
                    if let user = (row as? TimelineRowSingle)?.item as? TimelineItemUser, let runId = user.run?.id,
                       blockage.target?.runId == runId {
                        return "\(blockage.id)|\(blockage.reason)|\(blockage.operation)|\(blockage.deadline ?? "")|\(blockage.actions.map(\.kind).joined(separator: ","))"
                    }
                    return ""
                case let .processHeader(process, _):
                    return process.stopped && blockage.reason == "stop_release_unconfirmed" ? "\(blockage.id)|\(blockage.target?.runId ?? "")|\(blockage.target?.nativeTurnId ?? "")" : ""
                default: return ""
                }
            }()
            let highlight = find.flatMap { found in Self.findHighlight(found, in: entry) }
            let marks = workbench.marks
            let assistantForMark: TimelineItemAssistant? = if case let .row(row) = entry.content,
                let single = row as? TimelineRowSingle, let assistant = single.item as? TimelineItemAssistant { assistant } else { nil }
            let isMarked = assistantForMark.map { marks?.messageMark(sessionId: sessionID, item: $0) != nil } ?? false
            let canMark = assistantForMark.map { marks != nil && SessionMarksKt.markable(item: $0) } ?? false
            let revision = rowRevision(ConversationRenderPlan.revision(entry, speed: speed, disclosureState: disclosureState), historySensitive ? !nearBottom : false, focusedRow ?? "", blockageRevision, isMarked, canMark, collaboration.agentCalls.rowRevision(for: entry))
            if let prose = TranscriptNativeRow.proseContent(entry, speed: speed, highlight: highlight, marked: isMarked, canMark: canMark) {
                appendProse(entry.id, revision: revision, highlight: highlight, content: prose)
            } else if highlight == nil, let native = TranscriptNativeRow.make(
                entry: entry,
                projectID: session.projectId,
                workbench: workbench,
                disclosureState: disclosureState,
                toolPresentations: toolPresentations,
                toggleProcess: { process, open in followsTail = false; userScrolled = true; processExpansion[process.key] = !open },
                toggleDisclosure: { key in followsTail = false; userScrolled = true; disclosureState[key] = !(disclosureState[key] ?? false) },
                quoteText: { text in quote(text, into: draft) },
                selectText: { text in selection = ConversationSelection(text: text) }
            ) {
                appendNative(entry.id, revision: revision, top: entry.topSpacing, content: native)
            } else {
                append(entry.id, revision: revision, top: entry.topSpacing, highlight: highlight, content: transcriptEntry(entry, session: session, speed: speed))
            }
            if entry.isLastInRow { appendRecords(byRow[entry.rowKey] ?? []) }
        }
        if records.contains(where: { $0.afterRow != nil }) {
            let rowKeys = Set(rows.map(\.key))
            appendRecords(records.filter { $0.afterRow.map { !rowKeys.contains($0) } ?? false })
        }
        if let label = workingLabel {
            append("working", revision: label, top: 12,
                   content: HStack(spacing: TranscriptRowMetrics.iconGap) {
                TurningArc(color: palette.accent)
                    .frame(width: TranscriptRowMetrics.iconSize, height: TranscriptRowMetrics.iconSize)
                    .frame(width: TranscriptRowMetrics.iconSlot)
                Text(label).riffetFont(.label, weight: .regular).lineLimit(1)
                Spacer(minLength: 0)
            }.frame(minHeight: TranscriptRowMetrics.rowHeight)
                .foregroundStyle(palette.fg3)
                .accessibilityElement(children: .ignore).accessibilityLabel(label)
                .accessibilityIdentifier("conversationWorking"))
        }
        if workingLabel == nil && workbench.selected?.id == sessionID && agents + workflows > 0 && !entries.isEmpty {
            let label = agents > 0 && workflows > 0 ? String(localized: "\(agents) 个子 Agent、\(workflows) 个工作流运行中", bundle: .riffet)
                : agents > 0 ? String(localized: "\(agents) 个子 Agent 运行中", bundle: .riffet)
                : String(localized: "\(workflows) 个工作流运行中", bundle: .riffet)
            // Opens the information sheet, where the subagents and background tasks are listed.
            append("background", revision: rowRevision(agents, workflows), top: 12,
                   content: Button { if padLayout.isTablet { padScene?.inspectorOpen = true } else { information = true } } label: {
                HStack(spacing: TranscriptRowMetrics.iconGap) {
                    Circle()
                        .fill(palette.fg4)
                        .frame(width: TranscriptRowMetrics.dotSize, height: TranscriptRowMetrics.dotSize)
                        .frame(width: TranscriptRowMetrics.iconSlot)
                    Text(label).riffetFont(.label, weight: .regular)
                    Spacer(minLength: 0)
                }.frame(minHeight: TranscriptRowMetrics.rowHeight)
                    .foregroundStyle(palette.fg3).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityElement(children: .ignore).accessibilityLabel(label)
                .accessibilityIdentifier("conversationBackground"))
        }
        if workbench.loadingNewerHistory {
            append("meta.newerLoading", revision: 0, top: 8,
                   content: Text(String(localized: "正在加载更新的消息…", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3).frame(maxWidth: .infinity))
        } else if let newerError = workbench.newerHistoryError {
            append("meta.newerError", revision: newerError, top: 8,
                   content: Button { workbench.retryNewerHistory() } label: {
                Label(String(localized: "更新的消息加载失败", bundle: .riffet), systemImage: "arrow.clockwise").riffetFont(.caption)
            }.buttonStyle(.plain).foregroundStyle(palette.fg3).frame(maxWidth: .infinity))
        }
        if !hasNewer, let interaction = active {
            let rowID = "approval." + interaction.id
            append(rowID,
                   revision: rowRevision(interaction.revision, true, supportsTerminal),
                   top: 12,
                   content: InteractionCardView(
                       workbench: workbench,
                       interaction: interaction,
                       sessionID: sessionID,
                       openTerminal: supportsTerminal ? { openSessionTerminal(session) } : nil,
                       onSubmitted: { interactionSubmitted($0, interaction: interaction) }
                   )
                   .id(rowID)
                   .accessibilityIdentifier("trailingInteraction"))
        }
        append("transcriptEnd", revision: 0, content: Color.clear.frame(height: 18).accessibilityHidden(true))
        rowCache.end(keeping: result)
        rowCache.store(fingerprint: planFingerprint, rows: result, entries: entries)
        return result
    }

    private var workingFooterLabel: String? {
        ConversationWorkbenchCommands.workingFooterLabel(
            workbench: workbench, sessionID: sessionID, session: session,
            catalog: catalog, resuming: resuming, liveInteraction: liveInteraction
        )
    }

    /// Points the transcript's prose at this page: its links open the page's sheets, quoting fills the draft.
    private func prepareProseActions(_ session: Session, draft: MessageDraft) -> TranscriptProseActions {
        let actions = proseActions
        let projectID = session.projectId
        actions.configure(workbench: workbench, projectID: projectID, linkTarget: $linkTarget, selection: $selection)
        actions.quote = { quote($0, into: draft) }
        actions.toggleMark = { key in toggleReplyMark(key: key) }
        let id = session.id
        actions.speechItem = { [weak speech, weak workbench] key, turn, text in
            guard let speech, let workbench, let plugin = workbench.plugins.speechPlugin,
                  speech.canRead(workbench, session: id, key: key, turn: turn, text: text) else { return nil }
            let reading = speech.readingKey == key
            let title = reading ? String(localized: "停止朗读", bundle: .riffet) : String(localized: "朗读本轮回答", bundle: .riffet)
            return UIAction(title: title, image: UIImage(systemName: reading ? "speaker.slash" : "speaker.wave.2")) { _ in
                guard let current = workbench.plugins.speechPlugin, current.id == plugin.id, let output = current.replyOutput,
                      (speech.readingKey == key) == reading else { return }
                speech.toggle(workbench, session: id, key: key, turn: turn, text: text, output: output)
            }
        }
        return actions
    }

    private func toggleReplyMark(key: String) {
        guard let item = workbench.grouping?.items.first(where: { $0.key == key }) as? TimelineItemAssistant else { return }
        toggleReplyMark(item: item, text: item.text)
    }

    private func toggleReplyMark(item: any TimelineItem, text: String) {
        guard let marks = workbench.marks else { return }
        let sid = sessionID
        Task {
            do {
                if let saved = marks.messageMark(sessionId: sid, item: item) {
                    try await marks.delete(ids: [saved.id])
                } else {
                    _ = try await marks.create(sessionId: sid, kind: "message", item: item, text: text,
                                               quote: nil, asset: nil, color: nil, generation: nil)
                }
            } catch {
                RiffetToastCenter.shared.error(error.riffetMessage)
            }
        }
    }

    private func rowRevision(_ values: AnyHashable...) -> AnyHashable {
        var hasher = Hasher()
        for value in values { hasher.combine(value) }
        return hasher.finalize()
    }

    private func transcriptEntry(_ entry: ConversationRenderPlan.Entry, session: Session, speed: SpeedTag?) -> some View {
        ConversationEntryView(entry: entry, workbench: workbench, projectID: session.projectId, speed: speed) { process, open in
            followsTail = false; userScrolled = true; processExpansion[process.key] = !open
        }
    }

    /// The expansion this entries pass must use, derived in the same pass that
    /// observes the rows: a process that has just become foldable keeps the
    /// openness it had while held when the reader is in history, rather than
    /// folding in this pass and being re-opened by `updateProcessExpansion`
    /// after it — two snapshots, one visible slide of everything above.
    private func effectiveProcessExpansion() -> [String: Bool] {
        var expanded = processExpansion
        // Hashing every process key each pass costs more than the rest of the plan (Kotlin strings,
        // ios-performance.md §2.13); only the pass right after a process becomes foldable has anything to do.
        guard !heldProcesses.isEmpty else { return expanded }
        let processes = rows.compactMap { $0 as? TimelineRowProcess }
        let stopped = heldProcesses.subtracting(processes.filter { !$0.canAutoFold }.map(\.key))
        guard !stopped.isEmpty else { return expanded }
        for process in processes where stopped.contains(process.key) {
            if disclosureState.hasOpenDetail(in: process) && expanded[process.key] != false {
                expanded[process.key] = true
            }
        }
        return expanded
    }

    private func updateProcessExpansion() {
        let processes = rows.compactMap { $0 as? TimelineRowProcess }
        let held = Set(processes.filter { !$0.canAutoFold }.map(\.key))
        if !processExpansion.isEmpty {
            let keys = Set(processes.map(\.key))
            processExpansion = processExpansion.filter { keys.contains($0.key) }
        }
        let stopped = heldProcesses.subtracting(held)
        for process in stopped.isEmpty ? [] : processes {
            if stopped.contains(process.key), processExpansion[process.key] == nil {
                if disclosureState.hasOpenDetail(in: process) {
                    processExpansion[process.key] = true
                }
            }
        }
        heldProcesses = held
    }

    private var hapticPhase: String {
        guard workbench.selected?.id == sessionID, let phase = workbench.status?.phase else { return "" }
        return phase.wire
    }
    /// Appends the passage as a Markdown quote and puts the cursor after it.
    private func quote(_ text: String, into draft: MessageDraft) {
        let quoted = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: "\n").map { $0.isEmpty ? ">" : "> " + $0 }.joined(separator: "\n")
        let current = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        draft.text = (current.isEmpty ? "" : draft.text + "\n\n") + quoted + "\n\n"
        composerFocusRequest += 1
    }
    private var olderPageKey: String? {
        historyPrefetch.next(firstKey: rows.first?.key, canLoad: ready && workbench.visibleSessionID == sessionID
            && workbench.history?.hasMore == true
            && !workbench.loadingHistory && workbench.historyError == nil
            && (focusSequence == nil || didFocusMessage || focusError != nil))
    }
}

/// The session catalogs read so far, kept for the process so a conversation opens with its model label ready.
@MainActor enum SessionCatalogCache {
    static var entries: [String: NativeBackendCatalogEntry] = [:]
}
