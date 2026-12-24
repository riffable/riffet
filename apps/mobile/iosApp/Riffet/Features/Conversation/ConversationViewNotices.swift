import SwiftUI
import RiffetKit

// MARK: - Status, Notices, Feedback & Interaction State

extension ConversationView {
    var supportsTerminal: Bool { catalog?.capabilities.supportsTerminal?.boolValue ?? ((session?.agentID ?? "cursor") == "cursor") }
    var waitingForInteraction: Bool { workbench.waitingSessionID == sessionID }
    var liveInteraction: NativeInteraction? {
        guard waitingForInteraction, let interaction = workbench.interaction else { return nil }
        if interaction.actions.isEmpty {
            if blockage != nil { return nil }
            if let action = workbench.status?.requiredAction,
               L10n.shared.requiredActionTitle(reason: action.reason, target: action.target, agent: "") != nil { return nil }
        }
        return interaction
    }
    var interactionVersion: String { liveInteraction.map { $0.id + "|" + $0.revision } ?? "" }
    var connectionStatus: ConversationStatus? {
        session.map { conversationStatus(session: $0, status: workbench.status, connection: workbench.connection,
            runs: workbench.runs, interaction: liveInteraction, reopening: resuming, supportsTerminal: supportsTerminal,
            requiresLiveTerminal: catalog?.capabilities.requiresLiveTerminal?.boolValue == true) }
    }
    /// Until the status arrives, `live` is the list's guess: a session the list shows asleep gets 恢复 on the first
    /// frame instead of after the sync, so the bar does not change twice as the page opens (Android: `SessionScreen`).
    var needsResume: Bool {
        guard let state = connectionStatus else { return false }
        return !state.live && !state.archived && !state.starting && state.connectionNotice == nil
    }

    var feedbackSource: [ConversationFeedbackValue] {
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

    /// Everything the page could say about the session; it shows the most severe one (mobile.md §9.1). The
    /// question the agent waits on is not here: it sits at the end of the transcript.
    private func sessionNotices(_ draft: MessageDraft) -> [SessionNotice] {
        guard workbench.selected?.id == sessionID else { return [] }
        var result: [SessionNotice] = []
        if let error = draft.error ?? workbench.sendState.error {
            result.append(.init(id: "send", severity: 90, kind: .error, message: error, aboveDock: true))
        }
        // A release that only offers a status check already has that action on the message.
        if let blockage,
           blockage.operation != "release_input" || blockage.deadline != nil || blockage.target?.runId == nil
               || blockage.actions.isEmpty || !blockage.actions.allSatisfy({ $0.kind == "check-status" && !$0.token.isEmpty }) {
            result.append(.init(id: "blockage." + blockage.id, severity: 72, kind: .info,
                                message: L10n.shared.blockageTitle(blockage: blockage), aboveDock: true, blockage: blockage))
        }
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
                result.append(.init(id: "feedback." + entry.id.uuidString, severity: severity, kind: value.error ? .error : .warning, message: value.text,
                                    actionTitle: value.retry ? retryTitle : nil,
                                    action: value.retry ? { if feedbackSource.contains(where: { $0.key == value.key && $0.text == value.text }) { workbench.store.retry() } } : nil,
                                    entry: entry))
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
    /// Only the winner is mounted, so a covered entry doesn't spend its reading time.
    func primaryNotice(_ draft: MessageDraft) -> SessionNotice? {
        let notices = sessionNotices(draft)
        guard var notice = notices.mostSevere else { return nil }
        let selected = notice.detail
        let open = { self.feedbackDetail = selected }
        if notice.entry != nil { notice.details = open }
        if notices.contains(where: { $0.id != selected.id && $0.entry?.current != false }) {
            notice.blockage = nil  // The detail sheet owns its exits while other issues are present.
            notice.actionTitle = String(localized: "详情", bundle: .riffet)
            notice.action = open
        }
        return notice
    }

    func noticeDetails(_ selected: SessionNotice.Detail, session: Session, draft: MessageDraft) -> some View {
        let live = sessionNotices(draft).filter { $0.entry?.current != false }
        let details = [live.first { $0.id == selected.id }?.detail ?? selected]
            + live.filter { $0.id != selected.id }.map(\.detail)
        return NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: RiffetMetrics.groupGap) {
                    ForEach(details) { detail in
                        let notice = live.first { $0.id == detail.id }
                        if let blockage = notice?.blockage {
                            ConversationBlockageNotice(
                                workbench: workbench, sessionID: sessionID, blockage: blockage,
                                openTerminal: supportsTerminal ? { feedbackDetail = nil; openSessionTerminal(session) } : nil
                            )
                            .id(blockage.id)
                        } else {
                            VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap) {
                                if let title = detail.title { Text(title).riffetFont(.label) }
                                Text(detail.message).textSelection(.enabled)
                                if let diagnostic = detail.diagnostic {
                                    Text(diagnostic).riffetFont(.monoSmall).foregroundStyle(palette.fg3).textSelection(.enabled)
                                }
                                if let label = notice?.actionTitle, let action = notice?.action {
                                    Button(label) { feedbackDetail = nil; action() }
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding()
            }
            .navigationTitle(String(localized: "详情", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { feedbackDetail = nil } } }
        }
        .presentationDetents([.medium, .large])
        .riffetTypeBoundary()
    }
    /// The notice rests below the find bar when that is open.
    var noticeTop: CGFloat { findState?.open == true ? findReach : RiffetMetrics.floatingGap }
    /// How far the transcript starts below the bar: only the find bar reserves space; transient
    /// session notices float over the transcript without shifting its layout.
    var topInset: CGFloat { findState?.open == true ? findReach : 0 }
    /// What the title says under the name: nothing while healthy. The phone's own connection is the bar's
    /// `ConnectionIndicator`, not words here.
    func connectionCaption(at now: Date, serverBadge: ServerBadgeInfo? = nil) -> String? {
        if serverBadge?.offline == true { return serverBadge?.label }
        // Starting and reconnecting say so; the sync every open begins with does not, as on Android: it showed for a
        // moment and took the line away again, moving the title twice.
        if let state = connectionStatus, state.badge?.loading == true, state.starting || state.connectionNotice != nil { return state.badge?.text }
        if focusSequence != nil && !didFocusMessage && focusError == nil { return String(localized: "正在定位搜索结果…", bundle: .riffet) }
        return serverBadge?.label
    }

    /// The waiting question hosted at the tail of the transcript: the live one, or the one whose answer
    /// is still being confirmed.
    var activeInteraction: NativeInteraction? {
        let records = ledger.records(for: ledgerKey)
        if let live = liveInteraction {
            guard let record = records.first(where: { $0.id == live.id }) else { return live }
            let key = "\(workbench.baseURL.absoluteString):\(sessionID):\(live.id)"
            if InteractionDrafts.shared.hasPendingSubmission(for: key) { return record.interaction }
            return record.waiting || record.interaction.revision != live.revision ? live : nil
        }
        return records.first { $0.waiting && InteractionDrafts.shared.hasPendingSubmission(for: "\(workbench.baseURL.absoluteString):\(sessionID):\($0.id)") }?.interaction
    }
    var activeInteractionRowID: String? { activeInteraction.map { "approval." + $0.id } }
    /// True when the trailing interaction card is outside the readable viewport above the composer dock
    /// (or resides in a newer history window).
    var interactionOffscreen: Bool {
        guard ready && restored && activeInteraction != nil else { return false }
        if hasNewer { return true }
        return !approvalVisible && (!followsTail || !nearBottom)
    }

    func updateFeedback() {
        var recovered = Set<String>()
        if workbench.status?.connection?.state == "connected" { recovered.insert("connection") }
        if workbench.status?.history?.state == "ready" { recovered.insert("history") }
        feedback.update(scope: ledgerKey, source: feedbackSource, visible: feedbackVisible, recovered: recovered)
    }

    @ViewBuilder func interactionRecord(_ record: ConversationInteractionLedger.Record, session: Session) -> some View {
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

    func observeInteraction() {
        guard ready, workbench.store.interactionState.value.sessionId == sessionID else { return }
        ledger.observe(liveInteraction, for: ledgerKey, after: rows.last?.key, authoritative: workbench.connection is RiffetConnectionStateLive)
    }

    func interactionSubmitted(_ result: NativeInteractionResult, interaction: NativeInteraction) {
        ledger.submitted(result, interaction: interaction, for: ledgerKey)
        submittedInteractionRevision += 1
    }
}
