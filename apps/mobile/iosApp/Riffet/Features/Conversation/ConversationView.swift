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
    /// Set on the phone's 团队 tab (mobile.md §9.12): the team's bar title stands in the principal slot, ⓘ opens the
    /// details, and the ⋯ menu is left to the details' head.
    var teamTitle: AnyView? = nil
    @Environment(\.padLayout) private var padLayout
    @Environment(\.padScene) private var padScene
    @Environment(\.teamNavigator) private var teamNavigator
    @Environment(\.sessionNavigator) private var sessionNavigator
    @State private var memberPicker = false
    @State private var inlineSubagent: ConversationSubagentRoute?
    @State private var branch: (project: String, name: String)?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.palette) private var palette
    @Environment(ThemeStore.self) private var themeStore
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase
    @State private var feedback = ConversationFeedback()
    @State private var feedbackRowVisible = false
    @State private var feedbackDetail: ConversationFeedback.Entry?
    @State private var restored = false
    /// The connection the bar shows: `workbench.connectionView` once it has held (`ConnectionIndicator.settle`).
    @State private var shownConnection: ConnectionView = ConnectionViewCurrent.shared
    @State private var spinnerSince = Date.distantPast
    @State private var scrollRequest: ConversationTranscriptList.Request?
    @State private var userScrolled = false
    @State private var nearBottom = true
    @State private var atBottom = false
    @State private var historyPrefetch = TranscriptHistoryPrefetch()
    @State private var followsTail = true
    @State private var unread = false
    @State private var approvalVisible = false
    /// The `/` or `@` token being typed; its menu docks above the composer.
    @State private var menu: ComposerMenuToken?
    @State private var slash = ComposerSlashCatalog()
    /// The persistent composer dock's height; the transcript ends above it. Not read by this body.
    @State private var composerHeight = ConversationComposerHeight()
    /// The floating overlay height above the persistent dock (menus, blockage, send errors); offsets
    /// floating buttons and toasts without feeding into `contentInset.bottom`. Not read by this body.
    @State private var floatingAboveHeight = ConversationComposerHeight()
    /// The last read, with the key it was read for; it redraws the page when the read lands.
    @State private var loadedCatalog: (key: String, entry: NativeBackendCatalogEntry)?
    @State private var catalogError: String?
    @State private var catalogLoading = false
    @State private var sendingScroll = 0
    @State private var submittedInteractionRevision = 0
    @State private var terminal = false
    @State private var openingTerminal = false
    @State private var openGitChanges = false
    @State private var openModelPanelTrigger = 0
    @State private var requiredSettings: String?
    @State private var terminalResume = false
    /// A reopen is in flight; `restarting` when it is 「重启并应用」 rather than a plain resume.
    @State private var resuming = false
    @State private var restarting = false
    @State private var restartBinding: SessionNativeRuntime?
    @State private var didFocusApproval = false
    @State private var didFocusMessage = false
    @State private var focusPage: (cursor: String, presentedRevision: Int64, sourceRevision: Int64)?
    @State private var focusError: String?
    @State private var focusedRow: String?
    @State private var outline = false
    @State private var turnQuery = ""
    @State private var jumpTarget: String?
    @State private var pendingJumpPos: Int64?
    @State private var lastNewerPageKey: String?
    @State private var information = false
    /// What the details panel asked for, run once the panel has been dismissed.
    @State private var afterDetails: (() -> Void)?
    @State private var processExpansion: [String: Bool] = [:]
    /// Process blocks the fold rule keeps open (`canAutoFold` false), to see the pass one may fold.
    @State private var heldProcesses: Set<String> = []
    @State private var disclosureState = ConversationDisclosureState()
    @State private var marksRevision = 0
    @State private var rowCache = TranscriptRowCache()
    @State private var toolPresentations = ConversationToolPresentationMemo()
    @State private var presence = PagePresence()
    @State private var selection: ConversationSelection?
    @State private var composerFocus = 0
    @State private var renaming = false
    @State private var renameTitle = ""
    /// The bare local slash queries (/help /skills /mcp /usage /permissions) shown as sheets.
    @State private var slashQuery: ConversationSlashQuery?
    @State private var findState: FindState?
    @State private var probe = ConversationTranscriptProbe()
    /// What the transcript's drawn prose reaches: links, quoting, and the views of blocks that stay SwiftUI.
    @State private var proseActions = TranscriptProseActions()
    @State private var linkTarget: ConversationLinkTarget?
    /// A find target whose cell is not drawn yet, and how many passes it has waited for it.
    @State private var pendingFind: (target: FindTarget, passes: Int)?
    /// How far the find bar reaches below the top bar; rows rest below it.
    @State private var findReach: CGFloat = 0
    @State private var collaboration = ConversationCollaborationState()
    private let ledger = ConversationInteractionLedger.shared
    private var ledgerKey: String { "\(workbench.baseURL.absoluteString)|\(sessionID)" }
    private var session: Session? { (workbench.selected?.id == sessionID ? workbench.selected : nil) ?? workbench.listedSession(sessionID) }
    /// Rows newer than the resident window exist: its tail is not the session's latest.
    private var hasNewer: Bool { workbench.selected?.id == sessionID && workbench.hasNewerHistory }
    /// Full session outline turns from `/outline`, falling back to the resident window's turns.
    private var fullOutlineTurns: [TurnOutlineV3] {
        guard let state = workbench.outline, state.sessionId == sessionID else { return [] }
        return state.turns
    }
    private var hasAnyTurns: Bool { !fullOutlineTurns.isEmpty || workbench.presentation?.turns.isEmpty == false }
    private var blockage: SessionBlockage? {
        guard workbench.selected?.id == sessionID, session?.archivedAt == nil else { return nil }
        return workbench.control?.blockage
    }
    private var rows: [any TimelineRow] { workbench.presentation?.sessionId == sessionID ? workbench.grouping?.rows ?? [] : [] }
    private var ready: Bool { workbench.presentation?.sessionId == sessionID && workbench.presentation?.loaded == true }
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
    /// The row find landed on and what to mark in it; nil unless a target is selected.
    private var findHighlight: (key: String, value: ConversationFindHighlight)? {
        guard let state = findState, state.open, !state.needle.isEmpty, let target = state.target else { return nil }
        return (target.key, ConversationFindHighlight(needle: state.needle, nth: Int(target.nth), request: target.request))
    }
    private func landFind(_ target: FindTarget) {
        pendingFind = (target, 0)
        resolveFind()
    }
    /// Lands the pending find target once its item is held: a process holding it opens first, and the
    /// scroll waits for the cell that draws the item (the folded run holding it, if it stays folded).
    private func resolveFind() {
        guard let pending = pendingFind else { return }
        let target = pending.target, passes = pending.passes
        guard findState?.open == true, findState?.target?.request == target.request else { pendingFind = nil; return }
        guard let grouping = workbench.grouping, let index = grouping.items.firstIndex(where: { $0.key == target.key }),
              index < grouping.rowOfItem.size else { return } // the page around it is still loading
        let rowIndex = Int(grouping.rowOfItem.get(index: Int32(index)))
        guard rowIndex < grouping.rows.count else { pendingFind = nil; return }
        let row = grouping.rows[rowIndex]
        followsTail = false; userScrolled = true
        focusedRow = row.key
        if row is TimelineRowProcess, processExpansion[row.key] != true { processExpansion[row.key] = true }
        if let cell = probe.cells[target.key] {
            pendingFind = nil
            scrollRequest = .init(target: cell, anchor: .find)
        } else if passes < 3 {
            // The opened process draws its children on the next pass.
            pendingFind = (target, passes + 1)
            DispatchQueue.main.async { resolveFind() }
        } else {
            pendingFind = nil
            scrollRequest = .init(target: row.key, anchor: .find)
        }
    }
    /// The highlight for a cell drawing the target item. The occurrence index counts within that item,
    /// so a cell drawing several items (a folded run, a batch of notices), or one that cannot mark the
    /// words, is tinted instead (an empty needle), held until the next step as marked words are.
    private static func findHighlight(_ found: (key: String, value: ConversationFindHighlight), in entry: ConversationRenderPlan.Entry) -> ConversationFindHighlight? {
        let keys = entry.itemKeys
        guard keys.contains(found.key) else { return nil }
        return keys.count == 1 && entry.marksFindWords ? found.value : ConversationFindHighlight(needle: "", nth: 0, request: found.value.request)
    }
    private var supportsTerminal: Bool { catalog?.capabilities.supportsTerminal?.boolValue ?? ((session?.agentID ?? "cursor") == "cursor") }
    private var waitingForInteraction: Bool { workbench.waitingSessionID == sessionID }
    private var liveInteraction: NativeInteraction? {
        guard waitingForInteraction, let interaction = workbench.interaction else { return nil }
        if interaction.actions.isEmpty {
            if blockage != nil { return nil }
            if let action = workbench.status?.requiredAction,
               L10n.shared.requiredActionTitle(reason: action.reason, target: action.target, agent: "") != nil { return nil }
        }
        return interaction
    }
    private var interactionVersion: String { liveInteraction.map { $0.id + "|" + $0.revision } ?? "" }
    /// The catalog the page can draw now: the one cached from an earlier visit first, the fresh read after it.
    private var catalog: NativeBackendCatalogEntry? {
        SessionCatalogCache.entries[catalogCacheKey] ?? loadedCatalog.flatMap { $0.key == catalogCacheKey ? $0.entry : nil }
    }
    private var catalogCacheKey: String { workbench.baseURL.absoluteString + "|" + catalogKey }
    private var catalogKey: String { "\(sessionID)|\(session?.agentID ?? "")|\(session?.backendProfileId ?? "")|\(workbench.list.backendRevision)" }
    private var connectionStatus: ConversationStatus? {
        session.map { conversationStatus(session: $0, status: workbench.status, connection: workbench.connection,
            runs: workbench.runs, interaction: liveInteraction, reopening: resuming, supportsTerminal: supportsTerminal,
            requiresLiveTerminal: catalog?.capabilities.requiresLiveTerminal?.boolValue == true) }
    }
    /// Until the status arrives, `live` is the list's guess: a session the list shows asleep gets 恢复 on the first
    /// frame instead of after the sync, so the bar does not change twice as the page opens (Android: `SessionScreen`).
    private var needsResume: Bool {
        guard let state = connectionStatus else { return false }
        return !state.live && !state.archived && !state.starting && state.connectionNotice == nil
    }

    private var feedbackSource: [ConversationFeedbackValue] {
        guard workbench.selected?.id == sessionID else { return [] }
        let status = workbench.status
        let showsConnection = connectionStatus?.connectionNotice == .failed || connectionStatus?.connectionNotice == .conflict
        let connectionMessage = showsConnection ? status?.connection?.message : nil
        var result: [ConversationFeedbackValue] = []
        // The backend's reason is an untranslated diagnostic: the row says what happened, the reason is in its details.
        if showsConnection, connectionMessage != nil || connectionStatus?.connectionNotice == .conflict {
            result.append(.init(key: "connection", text: String(localized: "会话连接失败", bundle: .riffet), detail: connectionMessage, retry: true))
        }
        var historyMessage: String?
        if status?.history?.state == "error" {
            historyMessage = status?.history?.message ?? String(localized: "历史同步失败", bundle: .riffet)
        } else if status?.history == nil, status?.transcript == "unparsed", connectionStatus?.starting != true, connectionStatus?.syncing != true {
            historyMessage = String(localized: "无法解析 Agent 的会话记录，请检查后端版本。", bundle: .riffet)
        }
        if let message = historyMessage, message != connectionMessage {
            result.append(.init(key: "history", text: message, retry: true))
        }
        // Info is routine progress and lives in the information sheet; a missing level is a warning.
        let progressDetail = workbench.connection is RiffetConnectionStateLive ? workbench.control?.activeTurn?.progress?.retryDetail : nil
        if blockage == nil, let notice = status?.notice ?? progressDetail, !notice.isEmpty, status?.noticeLevel != "info", notice != connectionMessage, notice != historyMessage {
            result.append(.init(key: "notice:" + notice, text: notice, error: status?.noticeLevel == "error", warning: true))
        }
        return result
    }
    /// On screen in the foreground: what arrives is seen, on every device.
    private var seenActivity: String? {
        guard scenePhase == .active, workbench.visibleSessionID == sessionID, let session else { return nil }
        return session.lastActivityAt ?? session.createdAt
    }
    private var feedbackVisible: Bool {
        scenePhase == .active && ready && workbench.visibleSessionID == sessionID && !terminal && !information && !outline && selection == nil && feedbackDetail == nil && !renaming && restartBinding == nil
    }
    /// Everything the page could say about the session; it shows the most severe one (mobile.md §9.1). The
    /// question the agent waits on is not here: it sits at the end of the transcript.
    private var sessionNotices: [SessionNotice] {
        guard workbench.selected?.id == sessionID else { return [] }
        var result: [SessionNotice] = []
        let retryTitle = String(localized: "重试", bundle: .riffet)
        let source = feedbackSource
        // The agent's connection failed and the server sent no words for it: the feedback below has nothing to show.
        if connectionStatus?.connectionNotice == .failed, !source.contains(where: { $0.key == "connection" }) {
            result.append(.init(id: "agentConnection", severity: 80, kind: .error,
                                message: connectionStatus?.badge?.text ?? String(localized: "Agent 连接失败", bundle: .riffet),
                                actionTitle: retryTitle, action: { workbench.store.retry() }))
        }
        for entry in feedback.presented(in: ledgerKey) {
            let value = entry.value
            if blockage != nil && value.key != "connection" && value.key != "history" { continue }
            if entry.current && source.contains(where: { $0.key == value.key && $0.text == value.text }) {
                let severity = value.key == "connection" ? 80 : value.key == "history" ? 70 : value.error ? 75 : 40
                result.append(.init(id: "feedback." + value.key, severity: severity, kind: value.error ? .error : .warning, message: value.text,
                                    actionTitle: value.retry ? retryTitle : nil,
                                    action: value.retry ? { if feedbackSource.contains(where: { $0.key == value.key && $0.text == value.text }) { workbench.store.retry() } } : nil,
                                    entry: entry, details: { feedbackDetail = entry }))
            } else if entry.recovered {
                result.append(.init(id: "recovered." + value.key, severity: 5, kind: .success, message: String(localized: "已恢复", bundle: .riffet), entry: entry))
            } else {
                result.append(.init(id: "past." + value.key, severity: 4, kind: .info, message: value.text, entry: entry))
            }
        }
        if let current = session, current.archivedAt == nil, liveInteraction == nil,
           let required = workbench.status?.requiredAction,
           blockage == nil || required.reason != "terminal",
           let title = L10n.shared.requiredActionTitle(reason: required.reason, target: required.target, agent: catalog?.label ?? workbench.agentLabel(current.agentID, serverID: workbench.serverOf(current.id))) {
            let recovery = failureRecovery(required.target, for: current)
            let queued = workbench.status?.phase == .attention
                && (workbench.status?.queue?.next != nil || workbench.control?.inbox.contains { $0.placement == "queued" } == true)
            let detail = L10n.shared.requiredActionDetail(target: required.target, canOpen: recovery != nil, hasQueuedMessages: queued)
            result.append(.init(id: "requiredAction", severity: 85, kind: .warning, title: detail == nil ? nil : title,
                                message: detail ?? title,
                                actionTitle: recovery.map { _ in required.target == "terminal" ? L10n.shared.openTerminalLabel() : L10n.shared.requiredSettingsLabel(agentSettings: required.target == "settings") },
                                action: recovery))
        } else if blockage == nil, let current = session, current.archivedAt == nil, workbench.status?.phase == .starting,
                  workbench.status?.noticeLevel == "info", let notice = workbench.status?.notice, !notice.isEmpty {
            let canOpenTerminal = supportsTerminal && current.terminalId != nil
            result.append(.init(id: "slowStartup", severity: 45, kind: .info, message: L10n.shared.startupNotice(text: notice),
                                actionTitle: canOpenTerminal ? L10n.shared.openTerminalLabel() : String(localized: "重新同步", bundle: .riffet),
                                action: canOpenTerminal ? { terminal = true } : { workbench.store.retry() }))
        } else if blockage == nil && liveInteraction == nil && waitingForInteraction && activeInteraction == nil {
            result.append(.init(id: "attention", severity: 60, kind: .warning, title: String(localized: "Agent 正在等待操作", bundle: .riffet),
                                message: supportsTerminal ? String(localized: "这个交互需要在原生终端里继续。", bundle: .riffet) : String(localized: "正在同步可处理的交互。若持续等待，可重试同步或到电脑查看。", bundle: .riffet),
                                actionTitle: supportsTerminal ? String(localized: "打开终端", bundle: .riffet) : String(localized: "重新同步", bundle: .riffet),
                                action: supportsTerminal ? { terminal = true } : { Task { await workbench.perform { _ = try await workbench.store.syncInteraction() } } }))
        }
        if blockage == nil, let notice = workbench.runtimeControl?.notice, !workbench.runtimeActionPending {
            let label = localizedText(notice.label, fallback: "")
            if !label.isEmpty {
                let action = notice.action
                result.append(.init(id: "runtime", severity: notice.tone == "danger" ? 65 : 45, kind: notice.tone == "danger" ? .error : .info, message: label,
                                    actionTitle: action.map { localizedText($0.label, fallback: "") }.flatMap { $0.isEmpty || action?.disabled?.boolValue == true ? nil : $0 },
                                    action: action.map { action in { Task { await workbench.runRuntimeAction(action, sessionID: sessionID) } } }))
            }
        }
        // New provider settings wait for a restart; the notice carries it (Android's bar under the composer).
        if blockage == nil, workbench.status?.profilePending?.boolValue == true, let current = session, current.archivedAt == nil, let binding = current.nativeRuntime, !resuming {
            result.append(.init(id: "profile", severity: 50, kind: .info, message: String(localized: "新配置将在后端重启后生效", bundle: .riffet),
                                actionTitle: String(localized: "重启并应用", bundle: .riffet), action: { restartBinding = binding }))
        }
        if workbench.historyError != nil {
            result.append(.init(id: "olderHistory", severity: 30, kind: .warning, message: String(localized: "更早的消息加载失败", bundle: .riffet),
                                actionTitle: retryTitle, action: { workbench.store.retryHistory() }))
        }
        if let fallback = workbench.status?.modelFallback ?? workbench.control?.modelFallback {
            let text = fallback.reason.flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "模型已回退到 \(fallback.model)", bundle: .riffet)
            result.append(.init(id: "modelFallback.\(fallback.model)", severity: 48, kind: .warning, message: text))
        }
        if let warnings = workbench.status?.approvalWarning ?? workbench.control?.approvalWarning,
           let warning = warnings.values.first(where: { !$0.isEmpty }) {
            result.append(.init(id: "approvalWarning", severity: 47, kind: .warning, message: warning))
        }
        if focusSequence != nil && !didFocusMessage, let focusError {
            result.append(.init(id: "focus", severity: 20, kind: .info, message: focusError))
        }
        return result
    }
    private var pinnedNotice: SessionNotice? { sessionNotices.mostSevere }
    /// The notice rests below the find bar when that is open.
    private var noticeTop: CGFloat { findState?.open == true ? findReach : RiffetMetrics.floatingGap }
    /// How far the transcript starts below the bar: only the find bar reserves space; transient
    /// session notices float over the transcript without shifting its layout.
    private var topInset: CGFloat { findState?.open == true ? findReach : 0 }
    /// What the title says under the name: nothing while healthy. The phone's own connection is the bar's
    /// `ConnectionIndicator`, not words here.
    private func connectionCaption(at now: Date, serverBadge: ServerBadgeInfo? = nil) -> String? {
        if serverBadge?.offline == true { return serverBadge?.label }
        // Starting and reconnecting say so; the sync every open begins with does not, as on Android: it showed for a
        // moment and took the line away again, moving the title twice.
        if let state = connectionStatus, state.badge?.loading == true, state.starting || state.connectionNotice != nil { return state.badge?.text }
        if focusSequence != nil && !didFocusMessage && focusError == nil { return String(localized: "正在定位搜索结果…", bundle: .riffet) }
        return serverBadge?.label
    }
    /// The waiting question hosted at the tail of the transcript: the live one, or the one whose answer
    /// is still being confirmed.
    private var activeInteraction: NativeInteraction? {
        let records = ledger.records(for: ledgerKey)
        if let live = liveInteraction {
            guard let record = records.first(where: { $0.id == live.id }) else { return live }
            let key = "\(workbench.baseURL.absoluteString):\(sessionID):\(live.id)"
            if InteractionDrafts.shared.hasPendingSubmission(for: key) { return record.interaction }
            return record.waiting || record.interaction.revision != live.revision ? live : nil
        }
        return records.first { $0.waiting && InteractionDrafts.shared.hasPendingSubmission(for: "\(workbench.baseURL.absoluteString):\(sessionID):\($0.id)") }?.interaction
    }
    private var activeInteractionRowID: String? { activeInteraction.map { "approval." + $0.id } }
    /// True when the trailing interaction card is outside the readable viewport above the composer dock
    /// (or resides in a newer history window).
    private var interactionOffscreen: Bool {
        guard ready && restored && activeInteraction != nil else { return false }
        if hasNewer { return true }
        return !followsTail && !approvalVisible
    }
    private func updateFeedback() {
        var recovered = Set<String>()
        if workbench.status?.connection?.state == "connected" { recovered.insert("connection") }
        if workbench.status?.history?.state == "ready" { recovered.insert("history") }
        feedback.update(scope: ledgerKey, source: feedbackSource, visible: feedbackVisible, recovered: recovered)
    }

    var body: some View {
        Group {
            if let session { conversation(session) }
            else if let error = workbench.error {
                ContentUnavailableView { Label("无法打开会话", systemImage: "exclamationmark.bubble") } description: { Text(AppModel.connectionMessage(error)) } actions: { Button("重试") { Task { await workbench.open(sessionID: sessionID) } } }
            } else { ProgressView() }
        }
        .modifier(ComposerToastClearance(height: composerHeight, floatingAbove: floatingAboveHeight)).environment(\.agentServer, workbench.serverOf(sessionID)) // its server names its Agent
        .onAppear {
            presence.shown = true
            // When another tab pushes a page, SwiftUI shows this tab's page for an instant and hides it again
            // in the same update; only a page still shown after that update is the one in front.
            DispatchQueue.main.async { if presence.shown { workbench.visibleSessionID = sessionID } }
        }
        .onDisappear { presence.shown = false; feedback.pause(); if workbench.visibleSessionID == sessionID { workbench.visibleSessionID = nil } }.modifier(ConversationCollaborationHost(workbench: workbench, sessionID: sessionID, collaboration: collaboration, openSession: sessionNavigator.open))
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
        .onChange(of: workbench.visibleSessionID) { _, id in if id == sessionID { restore() } }
        .task(id: catalogKey) { if let session { await loadCatalog(session) } }
    }

    private func conversation(_ session: Session) -> some View {
        let draft = workbench.drafts.draft("session.\(sessionID)")
        let transcript = Group {
            if ready {
                let builtRows = transcriptRows(session, draft: draft)
                ConversationTranscriptList(
                    rows: builtRows, rowsToken: rowCache.token, request: scrollRequest,
                    followsTail: followsTail, accessibilityValue: scrollAccessibilityValue,
                    currentApprovalID: activeInteractionRowID,
                    bottomInset: composerHeight,
                    topInset: topInset,
                    anchorsAcrossResize: padLayout.isTablet || padLayout.previousWidth >= RiffetMetrics.tabletMinWidth,
                    topKey: rows.first?.key,
                    onPosition: { near, at, approval, topKey in
                        nearBottom = near; atBottom = at; approvalVisible = approval
                        if historyPrefetch.settledFirstKey != topKey { historyPrefetch.settledFirstKey = topKey }
                        let readerAtEnd = at || (near && !hasNewer)
                        workbench.setReaderAtEnd(readerAtEnd)
                        if near && !hasNewer { unread = false }
                        if near && hasNewer && !workbench.loadingNewerHistory && workbench.newerHistoryError == nil,
                           let tailKey = rows.last?.key, tailKey != lastNewerPageKey {
                            lastNewerPageKey = tailKey
                            workbench.loadNewer()
                        }
                    },
                    onBeginDragging: { userScrolled = true; followsTail = false },
                    onEndDragging: { followsTail = $0 },
                    onReady: { observeInteraction(); restore() },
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
                .ignoresSafeArea(.container, edges: [.top, .bottom])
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
                .environment(\.openInlineSubagent, PadLayout.canDockInspector(padLayout.width) ? { route in
                    inlineSubagent = route
                    padScene?.inspectorOpen = true
                } : nil)
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .background(palette.bg)
        .modifier(SessionNoticeLayer(notice: pinnedNotice, feedback: feedback, top: noticeTop))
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
                followsTail = true; scrollRequest = .init(target: nil, anchor: .bottom); didFocusApproval = true
            }
        }
        .onChange(of: ready) { _, loaded in if loaded { observeInteraction() } }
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
            if focusSequence != nil && !didFocusMessage { focusMessage() }
            resolvePendingJump()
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
            guard let key else { return }
            followsTail = false; focusedRow = key; userScrolled = true; processExpansion[key] = true
            scrollRequest = .init(target: key, anchor: .top); jumpTarget = nil
        }
        .task { if ready { observeInteraction() } }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer(session, draft: draft) }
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
        .sheet(item: $feedbackDetail) { entry in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(entry.value.text)
                        if let detail = entry.value.detail { Text(detail).riffetFont(.monoSmall).foregroundStyle(palette.fg3) }
                    }
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading).padding()
                }
                .navigationTitle(String(localized: "详情", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { feedbackDetail = nil } } }
            }
            .presentationDetents([.medium, .large])
        }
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
        .toolbar(.hidden, for: .bottomBar)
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

    private func toggleDetails() {
        if padLayout.isTablet { padScene?.inspectorOpen.toggle() } else { information.toggle() }
    }

    private func details(_ session: Session, embedded: Bool = false) -> some View {
        let canManualResume = workbench.api != nil && session.agentID != AgentID.chat && needsResume
            && session.archivedAt == nil && !resuming && connectionStatus?.starting != true
            && connectionStatus?.connectionNotice == nil && catalog?.capabilities.supportsResume == true
            && workbench.serverBadge(for: session.id)?.offline != true
        return ConversationDetails(workbench: workbench, session: session, catalog: catalog,
                            slashCatalog: slash.catalog(for: slash.key(catalogCacheKey, session: session, workbench: workbench)), connectionStatus: connectionStatus,
                            supportsTerminal: supportsTerminal, assistant: assistant, member: member ?? workbench.member(of: session),
                            find: { workbench.store.find.open(readingPos: nil) }, openTerminal: { openSessionTerminal(session) },
                            rename: { renameTitle = session.title; renaming = true }, resumeInTerminal: { terminalResume = true },
                            canResumeSession: canManualResume, resumeSession: { Task { await resume() } },
                            openSession: { sessionNavigator.open($0) },
                            afterClose: { afterDetails = $0 },
                            embedded: embedded, docked: embedded && padLayout.inspectorDocked,
                            dismissPane: { padScene?.inspectorOpen = false },
                            menuExtras: ConversationMenuExtras(openOutline: { outline = true }, hasTurns: hasAnyTurns,
                                                               blocked: blockage != nil, resync: resyncOffered),
                            paneSubagent: $inlineSubagent)
    }

    private func padToolbar(_ session: Session) -> some View {
        let project = workbench.project(session.projectId)
        let shownMember = member ?? workbench.member(of: session)
        let subtitle = [project?.name, project?.worktree?.branch ?? (branch?.project == project?.id ? branch?.name : nil)]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return HStack(spacing: RiffetMetrics.floatingGap) {
            if sessionNavigator.canGoBack {
                padButton(String(localized: "返回", bundle: .riffet), "chevron.left", action: sessionNavigator.goBack)
            } else if !padLayout.sidebarDocked {
                padButton(String(localized: "会话", bundle: .riffet), "line.3.horizontal") { padScene?.sidebarOpen.toggle() }
                    .accessibilityIdentifier("ipadSidebar")
            }
            if let member = shownMember {
                Button { memberPicker = true } label: {
                    MemberBarTitle(workbench: workbench, member: member)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("ipadMemberSwitcher")
                .riffetAdaptivePicker(isPresented: $memberPicker, height: TeamMemberSwitcher.height(for: workbench)) {
                    TeamMemberSwitcher(workbench: workbench, selectedID: member.id, select: teamNavigator.switchMember)
                }
            } else {
                let title = assistant == nil ? session.shownTitle : String(localized: "个人助理", bundle: .riffet)
                RiffetBarTitle(title: title, status: subtitle.isEmpty ? nil : subtitle, alignment: .leading, weight: .medium)
            }
            Spacer(minLength: 0)
            if !(shownConnection is ConnectionViewCurrent) {
                ConnectionIndicator(view: shownConnection) { workbench.store.retryConnection() }
            }
            padButton(String(localized: "详情", bundle: .riffet), "info.circle", action: toggleDetails)
                .accessibilityIdentifier("ipadInspector")
                .accessibilityAddTraits(padLayout.showsInspector ? .isSelected : [])
        }
        .padding(.horizontal, RiffetMetrics.pageInset)
        .padding(.leading, padLayout.sidebarDocked ? 0 : padLayout.controlInset)
        .frame(minHeight: RiffetMetrics.hitTarget)
        .task(id: project?.id) {
            guard let project, project.worktree == nil, !inAssistant(session),
                  let value = try? await workbench.apiForServer(workbench.serverOf(session.id))?.gitBranch(projectId: project.id),
                  !Task.isCancelled else { return }
            branch = (project.id, value.branch)
        }
    }

    private func padButton(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).riffetFont(.barTitle)
                .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
                .contentShape(Rectangle())
        }.buttonStyle(RiffetDimPressStyle()).foregroundStyle(palette.fg).accessibilityLabel(title)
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
        actions.open = { [workbench] url in
            switch ConversationLinkTarget.route(url, workbench: workbench, projectID: projectID) {
            case let .some(.page(target)): linkTarget = target
            case .some(.system): UIApplication.shared.open(url)
            case nil: break
            }
        }
        actions.quote = { quote($0, into: draft) }
        actions.selectText = { selection = ConversationSelection(text: $0) }
        actions.toggleMark = { key in toggleReplyMark(key: key) }
        actions.block = { [workbench] block in TranscriptNativeRow.proseBlock(block, workbench: workbench, projectID: projectID) }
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
        composerFocus += 1
    }
    private var olderPageKey: String? {
        historyPrefetch.next(firstKey: rows.first?.key, canLoad: ready && workbench.visibleSessionID == sessionID
            && workbench.history?.hasMore == true
            && !workbench.loadingHistory && workbench.historyError == nil
            && (focusSequence == nil || didFocusMessage || focusError != nil))
    }
    @ViewBuilder private func interactionRecord(_ record: ConversationInteractionLedger.Record, session: Session) -> some View {
        if record.waiting, liveInteraction?.id == record.id || InteractionDrafts.shared.hasPendingSubmission(for: "\(workbench.baseURL.absoluteString):\(sessionID):\(record.id)") {
            InteractionCardView(workbench: workbench, interaction: record.interaction, sessionID: sessionID,
                                openTerminal: supportsTerminal ? { terminal = true } : nil,
                                onSubmitted: { interactionSubmitted($0, interaction: record.interaction) })
                .id("approval." + record.id)
        } else {
            InteractionCardView(workbench: workbench, interaction: record.interaction, sessionID: sessionID,
                                readOnly: true, confirmed: record.confirmed, result: record.result ?? String(localized: "Agent 已不再等待此请求。", bundle: .riffet))
                .id("approval." + record.id).accessibilityIdentifier("approvalResult")
        }
    }
    private func observeInteraction() {
        guard ready, workbench.store.interactionState.value.sessionId == sessionID else { return }
        ledger.observe(liveInteraction, for: ledgerKey, after: rows.last?.key, authoritative: workbench.connection is RiffetConnectionStateLive)
    }
    private func interactionSubmitted(_ result: NativeInteractionResult, interaction: NativeInteraction) {
        ledger.submitted(result, interaction: interaction, for: ledgerKey)
        submittedInteractionRevision += 1
    }
    private func composer(_ session: Session, draft: MessageDraft) -> some View {
        let slashKey = slash.key(catalogCacheKey, session: session, workbench: workbench)
        return VStack(spacing: 0) {
            WorkflowRunDockRow(collaboration: collaboration)
            ConversationDock(workbench: workbench, draft: draft,
                             capabilities: catalog?.capabilities,
                             slash: slash.catalog(for: slashKey),
                             supportsSteer: catalog?.capabilities.supportsSteer == true,
                             supportsTargetedStop: catalog?.capabilities.supportsTargetedStop?.boolValue == true)
            ConversationComposer(workbench: workbench, session: session, draft: draft, supportsInterrupt: catalog?.capabilities.supportsInterrupt == true, catalog: catalog,
                                 catalogLoading: catalogLoading, catalogError: catalogError,
                                 onOptionsClosed: { if catalogError != nil, !catalogLoading { Task { await loadCatalog(session) } } },
                                 focusRequest: composerFocus,
                                 configSwitching: connectionStatus?.starting == true,
                                 openModelPanelTrigger: openModelPanelTrigger,
                                 onWorkbenchCommand: { cmd, arg in handleWorkbenchCommand(cmd, arg: arg, session: session) },
                                 onOpenTerminal: supportsTerminal ? { openSessionTerminal(session) } : nil,
                                 menu: $menu, slash: slash.catalog(for: slashKey)) { sendingScroll += 1 }
        }
        .modifier(ComposerSlashLoader(key: slashKey, draft: draft, token: menu, slash: $slash) {
            try await workbench.store.slashCatalog(session: session)
        })
        // The transcript's column (see `TranscriptLayout.columnWidth`).
        .frame(maxWidth: RiffetMetrics.readingWidth)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight.value = $0 }
        .overlay(alignment: .topTrailing) {
            ConversationFloatingControls(
                interactionOffscreen: interactionOffscreen,
                showJumpToLatest: hasNewer || !followsTail && !nearBottom,
                unread: unread || hasNewer,
                floatingAbove: floatingAboveHeight,
                onScrollToInteraction: scrollToInteraction,
                onJumpToLatest: jumpToLatest
            )
            .alignmentGuide(.top) { $0[.bottom] }
        }
        .overlay(alignment: .top) {
            ConversationAboveDockOverlay(
                workbench: workbench, session: session, draft: draft,
                blockage: blockage,
                openTerminal: supportsTerminal ? { openSessionTerminal(session) } : nil,
                supportsSessionReferences: catalog?.capabilities.supportsSessionReferences == true,
                menu: menu, slashKey: slashKey, slash: $slash,
                extraCommands: workbenchSlashItems(session),
                onMenuPicked: { composerFocus += 1 },
                floatingAbove: floatingAboveHeight
            )
            .fixedSize(horizontal: false, vertical: true)
            .alignmentGuide(.top) { $0[.bottom] }
        }
        .frame(maxWidth: .infinity)
    }
    /// Brings the trailing interaction card back into view at the end of the transcript.
    private func scrollToInteraction() {
        jumpToLatest()
    }
    /// Back to the newest content of the session: when paging moved the window away from the head, the
    /// store brings the latest rows back first; the list then follows the tail.
    private func jumpToLatest() {
        workbench.setTranscriptScrolling(false, sessionID: sessionID, owner: probe)
        if hasNewer { workbench.store.jumpToLatest() }
        followsTail = true; unread = false
        scrollRequest = .init(target: nil, anchor: .bottom)
    }
    /// The conversation lives in the assistant's directory: the main one, or an older one opened from search.
    private func inAssistant(_ session: Session) -> Bool { assistant != nil || workbench.project(session.projectId)?.isAssistant == true }
    @ToolbarContentBuilder private func conversationToolbar(_ session: Session) -> some ToolbarContent {
        let serverBadge = workbench.serverBadge(for: session.id)
        let resumingHere = resuming && !restarting
        // The principal slot spans from the back button to the trailing buttons; a leading item
        // would only get its content's width and cut the title to a character or two.
        if let teamTitle {
            ToolbarItem(placement: .principal) { teamTitle }.sharedBackgroundHidden()
        } else {
        ToolbarItem(placement: .principal) {
            Button { information = true } label: {
                // A generated sentence, not a page name: list-title size, so it reads as content and truncates later.
                // The line under it is the phone's connection to the server; a healthy one says nothing.
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    Group {
                        if let member { MemberBarTitle(workbench: workbench, member: member, status: resumingHere ? nil : connectionCaption(at: context.date, serverBadge: serverBadge)) }
                        else { RiffetBarTitle(title: assistant != nil ? String(localized: "个人助理", bundle: .riffet) : session.shownTitle, status: resumingHere ? nil : connectionCaption(at: context.date, serverBadge: serverBadge)) }
                    }
                    .frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget, alignment: .leading).contentShape(Rectangle())
                }
            }.buttonStyle(.plain).accessibilityLabel(String(localized: "会话信息：\(member?.name ?? (assistant != nil ? String(localized: "个人助理", bundle: .riffet) : session.shownTitle))", bundle: .riffet))
                .accessibilityValue(connectionStatus?.badge?.text ?? (needsResume ? String(localized: "此会话当前未运行", bundle: .riffet) : ""))
                .accessibilityIdentifier("conversationInformation")
        }
        .sharedBackgroundHidden()
        }
        if !(shownConnection is ConnectionViewCurrent) {
            ToolbarItem(placement: .topBarTrailing) {
                ConnectionIndicator(view: shownConnection) { workbench.store.retryConnection() }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button { information = true } label: {
                Image(systemName: member != nil && teamTitle == nil ? "person.crop.circle" : "info.circle")
            }
            .accessibilityLabel(member != nil && teamTitle == nil ? String(localized: "成员信息", bundle: .riffet) : String(localized: "会话信息", bundle: .riffet))
            .accessibilityIdentifier("conversationDetailsButton")
        }
    }
    /// The notice's one action is 打开终端 then; syncing again stays reachable in the ⋯ menu.
    private var resyncOffered: Bool { supportsTerminal && liveInteraction == nil && waitingForInteraction }
    private var turnOutline: some View {
        ConversationOutlineSheet(
            fullTurns: fullOutlineTurns,
            fallbackTurns: workbench.presentation?.turns ?? [],
            query: $turnQuery,
            onPickFull: { turn in outline = false; jumpToOutlineTurn(turn) },
            onPickFallback: { turn in jumpTarget = turn.rowKey; outline = false }
        )
    }

    private func jumpToOutlineTurn(_ turn: TurnOutlineV3) {
        if let grouping = workbench.grouping,
           let index = grouping.items.firstIndex(where: { $0.event.base.sequence >= turn.startPos }),
           index < grouping.rowOfItem.size {
            let rowIndex = Int(grouping.rowOfItem.get(index: Int32(index)))
            if rowIndex < grouping.rows.count {
                jumpTarget = grouping.rows[rowIndex].key
                return
            }
        }
        followsTail = false
        userScrolled = true
        pendingJumpPos = turn.startPos
        workbench.jumpTo(pos: turn.startPos)
    }

    private func resolvePendingJump() {
        guard let pos = pendingJumpPos, ready, let grouping = workbench.grouping, !grouping.items.isEmpty else { return }
        guard let index = grouping.items.firstIndex(where: { $0.event.base.sequence >= pos }) ?? grouping.items.indices.first,
              index < grouping.rowOfItem.size else { return }
        let rowIndex = Int(grouping.rowOfItem.get(index: Int32(index)))
        guard rowIndex < grouping.rows.count else { return }
        pendingJumpPos = nil
        jumpTarget = grouping.rows[rowIndex].key
    }

    private func openSessionTerminal(_ session: Session) {
        guard supportsTerminal else { return }
        if session.terminalId != nil { terminal = true; return }
        guard !openingTerminal, session.archivedAt == nil, session.terminalHold == nil else { return }
        openingTerminal = true
        Task {
            defer { openingTerminal = false }
            await workbench.perform {
                let result = try await workbench.store.resumeSelected(id: session.id)
                let terminalID = result.session?.terminalId ?? result.terminal?.id
                if terminalID != nil, workbench.selected?.id == session.id {
                    terminal = true
                }
            }
        }
    }

    private func workbenchSlashItems(_ session: Session) -> [NativeSlashItem] {
        ConversationWorkbenchCommands.items(session: session, catalog: catalog, workbench: workbench,
                                            assistant: inAssistant(session), supportsTerminal: supportsTerminal)
    }

    private func handleWorkbenchCommand(_ cmd: String, arg: String, session: Session) -> Bool {
        ConversationWorkbenchCommands.handle(
            cmd, arg: arg, session: session, workbench: workbench, catalog: catalog,
            supportsDiff: session.agentID != AgentID.chat && !inAssistant(session) && workbench.project(session.projectId) != nil,
            supportsTerminal: supportsTerminal,
            available: { workbenchSlashItems(session) }, openQuery: { slashQuery = $0 },
            openModel: { openModelPanelTrigger += 1 },
            openDetails: { if padLayout.isTablet { padScene?.inspectorOpen = true } else { information = true } },
            openDiff: { openGitChanges = true },
            openTerminal: { openSessionTerminal(session) },
            openRename: { renameTitle = session.title; renaming = true }
        )
    }

    private func failureRecovery(_ target: String, for session: Session) -> (() -> Void)? {
        conversationFailureRecovery(target, session: session, workbench: workbench,
                                    openTerminal: supportsTerminal ? { terminal = true } : nil,
                                    openSettings: { requiredSettings = $0 })
    }
    private func restore() {
        guard ready, !restored, workbench.visibleSessionID == sessionID else { return }
        restored = true
        guard !userScrolled else { return }
        if focusSequence != nil { followsTail = false; focusMessage() }
        else if focusApproval, waitingForInteraction {
            followsTail = true; scrollRequest = .init(target: nil, anchor: .bottom); didFocusApproval = true
        } else { followsTail = true; scrollRequest = .init(target: nil, anchor: .bottom) }
    }
    private func focusMessage() {
        let store = workbench.store
        guard let sequence = focusSequence, restored, !didFocusMessage, workbench.visibleSessionID == sessionID,
              let presentation = workbench.presentation, presentation.sessionId == sessionID, presentation.loaded,
              !store.loadingHistory.value.boolValue else { return }
        let grouping = presentation.grouping
        guard let first = grouping.items.first else { focusError = String(localized: "没有可定位的会话内容。", bundle: .riffet); return }
        if first.event.base.sequence > sequence {
            guard store.historyError.value == nil else { focusError = String(localized: "历史加载失败，请重试上方的历史加载。", bundle: .riffet); return }
            let opened = store.openedTimeline.value
            guard opened.sessionId == sessionID else { return }
            let sourceRevision = opened.transcriptRevision
            // The store can finish paging before the presenter publishes the corresponding rows.
            if let focusPage, focusPage.presentedRevision == presentation.requestedRefreshRevision,
               focusPage.sourceRevision != sourceRevision { return }
            let history = store.history.value
            guard history?.hasMore == true else { focusError = String(localized: "搜索命中已不在可读取的历史中。", bundle: .riffet); return }
            guard let cursor = history?.cursor, cursor != focusPage?.cursor else {
                focusError = String(localized: "历史未继续向前加载，请刷新后重试。", bundle: .riffet)
                return
            }
            focusPage = (cursor, presentation.requestedRefreshRevision, sourceRevision)
            focusError = nil
            workbench.loadOlder()
            return
        }
        guard let index = grouping.items.lastIndex(where: { $0.event.base.sequence <= sequence }), index < grouping.rowOfItem.size else { focusError = String(localized: "无法定位这条搜索结果。", bundle: .riffet); return }
        let rowIndex = Int(grouping.rowOfItem.get(index: Int32(index)))
        guard rowIndex < grouping.rows.count else { focusError = String(localized: "无法定位这条搜索结果。", bundle: .riffet); return }
        let key = grouping.rows[rowIndex].key
        focusedRow = key
        processExpansion[key] = true
        scrollRequest = .init(target: key, anchor: .top)
        didFocusMessage = true
        focusError = nil
    }
    private func resume(restartBinding: SessionNativeRuntime? = nil) async {
        guard !resuming else { return }
        resuming = true; restarting = restartBinding != nil
        defer { resuming = false; restarting = false }
        await workbench.perform {
            guard let api = workbench.api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
            // Align with web/Android reopen: normalize an outdated stored model before reopening.
            if let current = session, current.archivedAt == nil,
               let stored = current.model, !stored.isEmpty,
               let models = catalog?.models, !models.isEmpty {
                let resolved = resolveModelSelection(catalog: models, selection: stored)
                let normalized = catalogSelection(catalog: models, model: resolved.model, overrides: resolved.params, preferredParam: nil)
                if !normalized.isEmpty, normalized != stored {
                    _ = try? await workbench.apiForServer(workbench.serverOf(current.id))?.nativeSetModel(id: current.id, model: normalized)
                }
            }
            let result = if let restartBinding {
                try await api.restartSession(id: sessionID, fingerprint: restartBinding.fingerprint, address: restartBinding.address)
            } else {
                try await api.startSession(id: sessionID)
            }
            if let session = result.session { workbench.store.applySession(session: session) }
        }
    }
    private func loadCatalog(_ session: Session) async {
        let key = catalogKey
        // A catalog from an earlier visit stays on screen; the read below only refreshes it.
        let cached = SessionCatalogCache.entries[catalogCacheKey] != nil
        if !cached { catalogLoading = true }
        catalogError = nil
        defer { if key == catalogKey { catalogLoading = false } }
        do {
            guard let api = workbench.api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
            let loaded = try await api.sessionCatalog(id: session.id)
            guard key == catalogKey else { return }
            SessionCatalogCache.entries[catalogCacheKey] = loaded
            loadedCatalog = (catalogCacheKey, loaded)
            catalogError = nil
        } catch is CancellationError {} catch { if key == catalogKey && !cached { catalogError = error.riffetMessage } }
    }
}

/// The session catalogs read so far, kept for the process so a conversation opens with its model label ready.
@MainActor private enum SessionCatalogCache {
    static var entries: [String: NativeBackendCatalogEntry] = [:]
}

private extension ToolbarContent {
    /// The title is text on the page, not a control: no glass capsule behind it.
    @ToolbarContentBuilder func sharedBackgroundHidden() -> some ToolbarContent {
        if #available(iOS 26.0, *) { sharedBackgroundVisibility(.hidden) } else { self }
    }
}
