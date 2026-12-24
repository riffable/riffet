import SwiftUI
import RiffetKit

/// Owns the automatic call split lifecycle (`CallSplitState.kt` / `callSplits.ts`), per-session
/// `GET /api/sessions/:id/calls` ETag polling, transient `/` slash query cards, and `/handoff` sheet trigger.
@MainActor
@Observable
final class CallSplitController {
    private(set) var splits: [CallSplitEntry] = []
    /// A manually opened comparison belongs to this window, never to a caller's remembered calls.
    private(set) var comparison: String?

    func compare(_ id: String) { comparison = id }
    /// Live calls for the currently open caller session (`GET /api/sessions/:id/calls`).
    private(set) var sessionCalls: [AgentCall] = []
    /// Transient inline `/` query cards per session, cleared on dismiss or next sent message.
    private(set) var slashCardsBySession: [String: [SlashCardSpec]] = [:]
    /// Set by `/handoff` so `WorkbenchView` presents `HandoffSheet` without touching `ConversationView.swift`.
    var handoffSessionId: String?

    @ObservationIgnored private var storageKey = ""
    @ObservationIgnored private var pollSessionId: String?
    @ObservationIgnored private var pollEtag: String?
    @ObservationIgnored private var pollTask: Task<Void, Never>?

    func configure(baseURL: URL) {
        storageKey = "riffet.call-splits|\(baseURL.absoluteString)"
        if let data = AppStateDefaults.data(forKey: storageKey),
           let decoded = try? JSONDecoder().decode([StoredSplit].self, from: data) {
            splits = decoded.enumerated().map { idx, item in
                CallSplitEntry(callerId: item.callerId, calleeId: item.calleeId, active: idx == 0 && item.active)
            }
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
    }

    func activeCalleeId(for callerId: String?) -> String? {
        if let comparison, let callerId, comparison != callerId { return comparison }
        guard let callerId, let current = activeCallSplit(splits: splits), current.callerId == callerId else { return nil }
        return current.calleeId
    }

    func slashCards(for sessionId: String) -> [SlashCardSpec] {
        slashCardsBySession[sessionId] ?? []
    }

    func clearSlashCards(for sessionId: String) {
        if slashCardsBySession[sessionId] != nil { slashCardsBySession[sessionId] = nil }
    }

    func dismissSlashCard(id: String, sessionId: String) {
        guard var list = slashCardsBySession[sessionId] else { return }
        list.removeAll { $0.id == id }
        slashCardsBySession[sessionId] = list.isEmpty ? nil : list
    }

    /// Opens a called session: side split on wide windows for live scoped call children, full-page fallback otherwise.
    func openCall(calleeId: String, in workbench: Workbench, canSplit: Bool) {
        guard let callerId = workbench.selected?.id, callerId != calleeId else {
            workbench.open(sessionId: calleeId)
            return
        }
        let callee = workbench.list.sessions.first { $0.id == calleeId }
        if canSplit, canOpenInCallSplit(callee: callee, callerId: callerId) || (callee == nil && workbench.role == .main) {
            comparison = nil
            splits = rememberCallSplit(splits: splits, callerId: callerId, calleeId: calleeId, limit: 100)
            persistSplits()
        } else {
            workbench.open(sessionId: calleeId)
        }
    }

    /// Suspends the active call split when leaving the caller, and restores the remembered call when returning.
    func handleSessionSwitch(to nextSessionId: String?, in workbench: Workbench) {
        if nextSessionId == nil || comparison == nextSessionId { comparison = nil }
        splits = suspendCallSplit(splits: splits, nextSessionId: nextSessionId)
        if let nextSessionId {
            let liveChildren = Set(
                workbench.list.sessions
                    .filter { canOpenInCallSplit(callee: $0, callerId: nextSessionId) }
                    .map(\.id)
            )
            splits = restoreCallSplit(splits: splits, sessionId: nextSessionId, liveCalleeIds: liveChildren)
        }
        persistSplits()
        syncPolling(for: nextSessionId, in: workbench)
    }

    /// Manual close forgets the active split so returning to the caller will not auto-reopen it.
    func closeManually(callerId: String? = nil, calleeId: String? = nil) {
        if let comparison, calleeId == nil || calleeId == comparison { self.comparison = nil; return }
        splits = closeCallSplit(splits: splits, callerId: callerId, calleeId: calleeId)
        persistSplits()
    }

    func sessionsRemoved(_ ids: Set<String>) {
        if let comparison, ids.contains(comparison) { self.comparison = nil }
        let next = pruneCallSplits(splits: splits, removedIds: ids)
        if next != splits {
            splits = next
            persistSplits()
        }
        for id in ids { slashCardsBySession[id] = nil }
    }

    // MARK: Call list polling (`GET /api/sessions/:id/calls`)

    func syncPolling(for sessionId: String?, in workbench: Workbench) {
        guard sessionId != pollSessionId else { return }
        pollTask?.cancel()
        pollTask = nil
        pollSessionId = sessionId
        pollEtag = nil
        sessionCalls = []
        guard let sessionId, workbench.connected else { return }
        pollTask = Task { [weak self, weak workbench] in
            while !Task.isCancelled {
                guard let self, let workbench, self.pollSessionId == sessionId else { return }
                await self.fetchCallsOnce(sessionId: sessionId, in: workbench)
                let hasWorking = self.sessionCalls.contains { $0.isWorking }
                    || workbench.list.sessions.contains { $0.origin?.kind == "call" && $0.origin?.sessionId == sessionId && $0.state.isActive }
                let delayMs: UInt64 = hasWorking ? 2_000 : 12_000
                try? await Task.sleep(for: .milliseconds(delayMs))
            }
        }
    }

    private func fetchCallsOnce(sessionId: String, in workbench: Workbench) async {
        guard let api = workbench.host.api else { return }
        guard let result = try? await api.agentCalls(sessionId: sessionId, etag: pollEtag),
              pollSessionId == sessionId else { return }
        pollEtag = result.etag
        if let calls = result.calls, calls != sessionCalls {
            sessionCalls = calls
        }
    }

    // MARK: Inline `/` query cards

    func openSlashCard(
        name: String,
        in workbench: Workbench,
        session: Session,
        catalog: NativeBackendCatalogEntry?,
        slash: NativeSlashCatalog?
    ) {
        let cardId = "slash:\(session.id):\(name)"
        let sessionId = session.id

        func upsert(_ card: SlashCardSpec) {
            var list = slashCardsBySession[sessionId] ?? []
            list.removeAll { $0.id == card.id }
            list.append(card)
            slashCardsBySession[sessionId] = list
        }

        switch name {
        case "context":
            let compact = catalog?.capabilities.compactCommand?.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            upsert(SlashCardBuilder.fromNativeContext(id: cardId, context: workbench.context, model: session.model, compactCommand: compact))
        case "status":
            upsert(SlashCardBuilder.fromStatus(id: cardId, session: session, project: workbench.project(session.projectId), context: workbench.context))
        case "skills", "help":
            let merged = WorkbenchSlashCommands.mergedItems(workbench: workbench, session: session, catalog: catalog, slash: slash, working: workbench.working)
            upsert(SlashCardBuilder.fromSlashDirectory(id: cardId, skills: name == "skills", items: merged, extensionsOff: session.extensionsOff ?? []))
        case "goal":
            upsert(SlashCardBuilder.fromGoal(id: cardId, goal: workbench.goal ?? session.goal))
        case "usage":
            upsert(SlashCardBuilder.fromUsage(id: cardId, usage: nil, loading: true))
            Task { [weak self, weak workbench] in
                guard let self, let workbench, let api = workbench.host.api else { return }
                do {
                    let usage = try await api.agentUsage(
                        agentId: session.agentID,
                        projectId: nil,
                        profileId: session.backendProfileId,
                        sessionId: session.backendProfileId == nil ? session.id : nil,
                        global: false
                    )
                    guard self.slashCardsBySession[sessionId]?.contains(where: { $0.id == cardId }) == true else { return }
                    upsert(SlashCardBuilder.fromUsage(id: cardId, usage: usage))
                } catch {
                    guard self.slashCardsBySession[sessionId]?.contains(where: { $0.id == cardId }) == true else { return }
                    upsert(SlashCardBuilder.fromUsage(id: cardId, usage: nil, error: error.riffetMessage))
                }
            }
        case "mcp":
            upsert(SlashCardBuilder.fromMcp(id: cardId, extensions: nil, extensionsOff: session.extensionsOff ?? [], loading: true))
            Task { [weak self, weak workbench] in
                guard let self, let workbench, let api = workbench.host.api else { return }
                do {
                    let loaded = try await api.loadedSessionExtensions(
                        agentId: session.agentID,
                        profileId: session.backendProfileId,
                        sessionId: session.id
                    )
                    guard self.slashCardsBySession[sessionId]?.contains(where: { $0.id == cardId }) == true else { return }
                    upsert(SlashCardBuilder.fromMcp(id: cardId, extensions: loaded, extensionsOff: session.extensionsOff ?? []))
                } catch {
                    guard self.slashCardsBySession[sessionId]?.contains(where: { $0.id == cardId }) == true else { return }
                    upsert(SlashCardBuilder.fromMcp(id: cardId, extensions: nil, extensionsOff: session.extensionsOff ?? [], error: error.riffetMessage))
                }
            }
        default:
            break
        }
    }

    func retrySlashCard(id: String, in workbench: Workbench) {
        guard let session = workbench.selected,
              let card = slashCardsBySession[session.id]?.first(where: { $0.id == id }) else { return }
        let catalog = workbench.catalogs.cached(for: session)
        let slash = workbench.catalogs.cachedSlashCatalog(for: session)
        openSlashCard(name: card.command, in: workbench, session: session, catalog: catalog, slash: slash)
    }

    // MARK: Persistence

    private struct StoredSplit: Codable {
        let callerId: String
        let calleeId: String
        let active: Bool
    }

    private func persistSplits() {
        guard !storageKey.isEmpty else { return }
        let payload = splits.map { StoredSplit(callerId: $0.callerId, calleeId: $0.calleeId, active: $0.active) }
        if let data = try? JSONEncoder().encode(payload) {
            AppStateDefaults.set(data, forKey: storageKey)
        }
    }
}

/// Resizable right-hand call split pane hosting a live callee conversation (`ConversationView`)
/// backed by its own `WindowSession` + `Workbench` so the reader can watch, approve, and interject.
struct CallSplitPane: View {
    let main: Workbench
    let calleeId: String
    let drawn: Bool
    let width: CGFloat
    @Environment(\.palette) private var palette
    @State private var attached: Attached?
    @State private var failed = false

    static let minWidth: CGFloat = 360
    static let defaultWidth: Double = 440
    /// Minimum total width needed for caller column (420) + callee split pane (360) + divider gap.
    static let minCombinedWidth: CGFloat = 788

    @MainActor
    private final class Attached {
        let window: WindowSession
        let workbench: Workbench
        let calleeId: String

        init(window: WindowSession, workbench: Workbench, calleeId: String) {
            self.window = window
            self.workbench = workbench
            self.calleeId = calleeId
        }

        func close() {
            workbench.close()
            window.close()
        }
    }

    private var calleeSession: Session? {
        (attached?.calleeId == calleeId ? attached?.workbench.selected : nil) ?? main.list.sessions.first { $0.id == calleeId }
    }

    private var calleeMember: AgentMember? {
        calleeSession.flatMap { main.member(of: $0) }
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(palette.line).frame(height: 1)
            Group {
                if failed {
                    VStack(spacing: Space.sm) {
                        Text("无法打开会话")
                            .font(RiffetFont.label)
                            .foregroundStyle(palette.fg3)
                        Button("关闭分栏") { main.callSplit.closeManually(calleeId: calleeId) }
                            .buttonStyle(ChipButtonStyle())
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let attached, attached.calleeId == calleeId, let session = attached.workbench.selected {
                    ConversationView(workbench: attached.workbench, session: session)
                        .environment(\.workbenchScope, attached.workbench)
                } else {
                    Spinner(size: .small)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(width: width)
        .frame(maxHeight: .infinity)
        .modifier(CustomCard(drawn: drawn))
        .task(id: calleeId) { await attach() }
        .onDisappear { detach() }
    }

    private var header: some View {
        let style = DisplayPreferences.shared.style
        let title = calleeSession?.shownTitle.isEmpty == false ? (calleeSession?.shownTitle ?? "") : String(localized: "被调用会话")
        return HStack(spacing: Space.sm) {
            if let member = calleeMember {
                MemberAvatar(workbench: main, member: member, size: Space.lg)
            } else if let agent = calleeSession?.agent {
                AgentIcon(id: agent, size: Space.lg, color: agentMarkColor(agent, palette) ?? palette.fg3)
            } else {
                Image(icon: "sparkles")
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
            }
            Text(title)
                .font(RiffetFont.barTitle)
                .foregroundStyle(palette.fg)
                .lineLimit(1)
            if let state = calleeSession?.state {
                statusBadge(state)
            }
            Spacer(minLength: Space.xs)
            Button {
                let target = calleeId
                main.callSplit.closeManually(calleeId: target)
                main.open(sessionId: target)
            } label: {
                Image(icon: "arrow.up.left.and.arrow.down.right")
            }
            .buttonStyle(IconButtonStyle(size: CustomChrome.control(style)))
            .tip("切换完整会话")
            .accessibilityLabel("切换完整会话")

            Button {
                main.callSplit.closeManually(calleeId: calleeId)
                WindowRouter.shared.openConversation(calleeId)
            } label: {
                Image(icon: "macwindow.badge.plus")
            }
            .buttonStyle(IconButtonStyle(size: CustomChrome.control(style)))
            .tip("在新窗口中打开")
            .accessibilityLabel("在新窗口中打开")

            Button {
                main.callSplit.closeManually(calleeId: calleeId)
            } label: {
                Image(icon: "xmark")
            }
            .buttonStyle(IconButtonStyle(size: CustomChrome.control(style)))
            .tip("关闭分栏")
            .accessibilityLabel("关闭分栏")
        }
        .padding(.horizontal, Space.md)
        .frame(height: style.layout.header)
    }

    @ViewBuilder
    private func statusBadge(_ state: SessionState) -> some View {
        switch state {
        case .running, .starting:
            Spinner(size: .mini)
                .tip("运行中")
                .accessibilityLabel("运行中")
        case .waiting:
            Text("等你确认")
                .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                .foregroundStyle(palette.warning)
                .padding(.horizontal, Space.xs)
                .padding(.vertical, Space.xxs)
                .background(palette.warningSoft, in: Capsule())
        case .failed:
            Text("失败")
                .font(RiffetFont.footnote)
                .foregroundStyle(palette.danger)
        default:
            EmptyView()
        }
    }

    @MainActor
    private func attach() async {
        if let attached, attached.calleeId == calleeId { return }
        detach()
        guard let window = main.host.openWindowStore() else {
            failed = true
            return
        }
        let sub = Workbench(
            store: window.store,
            host: main.host,
            baseURL: main.baseURL,
            local: main.local,
            role: .window,
            presenter: window.presenter,
            listStore: main.store
        )
        attached = Attached(window: window, workbench: sub, calleeId: calleeId)
        let opened = await sub.openReading(sessionId: calleeId, registerWindow: false)
        if !Task.isCancelled { failed = !opened }
    }

    @MainActor
    private func detach() {
        attached?.close()
        attached = nil
        failed = false
    }
}

/// Graceful narrow-window fallback bar shown when a call split is active but the window is too narrow for two columns.
struct CallSplitNarrowBar: View {
    let main: Workbench
    let calleeId: String
    @Environment(\.palette) private var palette

    private var callee: Session? { main.list.sessions.first { $0.id == calleeId } }

    var body: some View {
        HStack(spacing: Space.sm) {
            if let agent = callee?.agent {
                AgentIcon(id: agent, size: Space.md + Space.xxs, color: agentMarkColor(agent, palette) ?? palette.fg3)
            }
            Text(callee?.shownTitle ?? String(localized: "被调用会话"))
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg2)
                .lineLimit(1)
            Spacer(minLength: Space.sm)
            Button("查看完整会话") {
                let target = calleeId
                main.callSplit.closeManually(calleeId: target)
                main.open(sessionId: target)
            }
            .buttonStyle(ChipButtonStyle())
            Button {
                main.callSplit.closeManually(calleeId: calleeId)
            } label: {
                Image(icon: "xmark").font(RiffetFont.footnote)
            }
            .buttonStyle(IconButtonStyle(size: RiffetTextSize.xl.size))
            .tip("关闭分栏")
            .accessibilityLabel("关闭分栏")
        }
        .padding(.horizontal, Space.md)
        .frame(height: Space.xxl)
        .background(palette.bgSubtle)
        .overlay(alignment: .bottom) { Rectangle().fill(palette.line).frame(height: 1) }
    }
}

extension Workbench {
    /// Opens a called session in the right-hand call split when the window fits (and target is a live scoped call),
    /// otherwise falls back to full-page navigation (`docs/AGENT-CALLS.md §6`).
    func openCall(sessionId: String) {
        if role == .main { callSplit.openCall(calleeId: sessionId, in: self, canSplit: canOpenCallSplit) }
        else { open(sessionId: sessionId) }
    }

    /// Strips composer-only picker slots and extracts active `@Agent`/`@成员` mentions for `send`.
    func prepareSendMentions(text: String, sessionId: String?) -> (cleanText: String, agents: [AgentMention]) {
        let cleanText = stripAgentPickerSlots(text: text)
        guard let sessionId else { return (cleanText, []) }
        callSplit.clearSlashCards(for: sessionId)
        let agents = activeMentionsInText(text: cleanText, mentions: pageModels.sessionComposers.model(for: "session.\(sessionId)").agentMentions)
        return (cleanText, agents)
    }
}
