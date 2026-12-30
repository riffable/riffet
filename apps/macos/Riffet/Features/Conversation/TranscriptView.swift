import AppKit
import SwiftUI
import RiffetKit

/// The open conversation's transcript: the AppKit list (`TranscriptController`), which also draws
/// the turn rail, the back-to-bottom button and the reading-width handle. Nothing here reads the
/// transcript's rows, so streaming never re-evaluates this view. Until the first rows are on screen
/// it shows the loading or failure state instead (`TranscriptPlaceholder`).
struct TranscriptView: View {
    let workbench: Workbench
    let session: Session
    /// The overview column carries the turn navigation, so the rail is not drawn.
    var railHidden = false
    /// Height of the floating composer dock overlaid at the bottom.
    var bottomInset: CGFloat = 0
    /// Height of floating overlays anchored above the measured dock (offsets bottom chrome without changing scroll insets).
    var aboveOverlayHeight: CGFloat = 0
    /// Pending approval, question, or plan review hosted in the scrollable transcript tail.
    var interaction: NativeInteraction? = nil
    var openTerminal: (() -> Void)? = nil
    /// Where the overview column reads the list's turns and the one being read.
    var link: TranscriptScrollLink?
    let restoreInput: (Run) -> Void
    @State private var scroll = TranscriptScrollState()
    @State private var orchestrator = SessionOrchestrator()
    @Environment(\.openSubagent) private var openSubagent
    @Environment(\.quoteMessage) private var quote

    var body: some View {
        TranscriptHost(
            workbench: workbench,
            sessionId: session.id,
            projectId: session.projectId,
            scroll: scroll,
            actions: actions,
            railHidden: railHidden,
            bottomInset: bottomInset,
            aboveOverlayHeight: aboveOverlayHeight,
            interaction: interaction,
            openTerminal: openTerminal
        )
            .overlay { TranscriptPlaceholder(workbench: workbench, sessionId: session.id, scroll: scroll) }
            .sessionOrchestration(orchestrator, workbench: workbench, session: session)
            .onAppear {
                MarksStore.shared.watch(session.id)
                scroll.sessionId = session.id
                if let link, link.scroll !== scroll { link.scroll = scroll }
            }
            .onDisappear { MarksStore.shared.unwatch(session.id) }
    }

    private var actions: TranscriptActions {
        TranscriptActions(
            loadOlder: { [workbench] in workbench.loadOlder() },
            retryHistory: { [workbench] in workbench.store.retryHistory() },
            openSubagent: openSubagent,
            quote: quote,
            restoreInput: session.archivedAt == nil ? restoreInput : nil,
            checkRun: { [workbench] run in Task { await workbench.checkRun(run) } },
            retryRun: { [workbench] run in Task { await workbench.retryRun(run) } },
            cancelSteer: session.archivedAt == nil ? { [workbench] run in
                Task { await workbench.cancelRun(run) }
            } : nil,
            openFailureRecovery: { [workbench] sessionId, target in
                guard let current = workbench.selected, current.id == sessionId,
                      TranscriptHost.failureActions(workbench, session: current).contains(target) else { return }
                if target == "terminal" { workbench.terminalDock.showAgentTerminal(current) }
                else { WebHandoff.open(.settings(section: target == "provider" ? "providers" : "backends"), in: workbench) }
            },
            openVisualization: { [workbench] path, title, wide in
                NotificationCenter.default.post(name: .riffetOpenVisualization, object: workbench, userInfo: ["path": path, "title": title, "wide": wide])
            },
            openFile: { [workbench, projectId = session.projectId] path, line in
                FileOpener.activate(path: path, line: line, projectId: projectId, workbench: workbench)
            },
            fileMenu: { [workbench, projectId = session.projectId] path in
                FileOpener.menuItems(path: path, projectId: projectId, workbench: workbench)
            },
            resolveFile: { [workbench, sessionId = session.id, projectId = session.projectId] path in
                let items = TranscriptHost.loadedPresentation(workbench, sessionId: sessionId)?.grouping.items ?? []
                return FileMentionsKt.resolveFileMention(path: path, files: FileMentionsKt.conversationFiles(items: items, root: workbench.project(projectId)?.cwd))
            },
            stopActivity: { [workbench] id in await workbench.stop(activity: id) },
            activityText: { [workbench] ref in await workbench.text(of: ref) },
            referencePages: { [store = workbench.store, sessionId = session.id] ref in
                try? await store.sessionReferencePages(sessionId: sessionId, snapshotRef: ref)
            },
            expandRow: { [workbench] key in await workbench.expand(row: key) },
            // Forking would open a second conversation in the assistant's directory; rewinding is about project code.
            turn: workbench.isAssistantSession(session) ? nil : { [workbench, orchestrator, session] action, runId in
                orchestrator.perform(action, runId: runId, session: session, workbench: workbench)
            },
            mark: { [workbench, session] command in
                MarksStore.shared.perform(command, session: session, generation: workbench.history?.generation)
            },
            exportImage: { [workbench, session] source in
                var source = source
                source.sessionTitle = session.shownTitle
                source.agent = session.agent.map(backendLabel)
                source.project = workbench.project(session.projectId)?.name
                // The model of the turn's run when the transcript has it, else the conversation's current one.
                let run = source.runId.flatMap { id in workbench.runs.first { $0.id == id } }
                source.model = run?.native?.resolvedConfig?.model ?? run?.native?.config.model ?? session.model
                source.models = workbench.catalogs.cached(for: session)?.models ?? []
                ShareImage.present(source)
            },
            focusMissed: { [workbench, sessionId = session.id] in
                guard workbench.selected?.id == sessionId else { return }
                workbench.notice = SessionNotice(sessionId: sessionId, text: String(localized: "没有在这段会话的历史里找到这条消息。"))
            },
            openSession: { [workbench] id in workbench.open(sessionId: id) },
            openSessionInfo: { [workbench] in workbench.sessionInfoRequests += 1 },
            speechAction: { [workbench, sessionId = session.id] item in
                let speech = workbench.replySpeech
                guard workbench.speechOutput != nil, let turn = item.event.turn,
                      speech.canRead(workbench, session: sessionId, key: item.key, turn: turn, text: item.text) else { return nil }
                let playing = speech.readingKey == item.key
                return (playing, {
                    guard let output = workbench.speechOutput, playing == (speech.readingKey == item.key) else { return }
                    speech.toggle(workbench, session: sessionId, key: item.key, turn: turn, text: item.text, output: output)
                })
            },
            messageCommands: workbench.messageCommandList.map { (title: $0.title, symbol: $0.symbol, id: $0.id) },
            runMessageCommand: { [workbench, session] id, text, runId in
                guard let command = workbench.messageCommandList.first(where: { $0.id == id }) else { return }
                workbench.pluginCommands.run(command, onAnswer: text, runId: runId, sessionId: session.id, in: workbench)
            },
            dismissCommandResult: { [workbench] id in workbench.pluginCommands.dismissResult(id) },
            retryCommandResult: { [workbench] id in workbench.pluginCommands.retryResult(id, in: workbench) },
            chooseCommandModel: { [workbench] use in workbench.pluginCommands.openModelSettings(use: use) },
            openCall: { [workbench] id in workbench.openCall(sessionId: id) },
            dismissSlashCard: { [workbench, sessionId = session.id] id in workbench.callSplit.dismissSlashCard(id: id, sessionId: sessionId) },
            retrySlashCard: { [workbench] id in workbench.callSplit.retrySlashCard(id: id, in: workbench) },
            runSlashCommand: { [workbench] command in
                Task { _ = await workbench.send(command, attachments: []) }
            }
        )
    }
}

/// The main conversation's feed: the presenter's frame for this session, the history state and
/// the working line, read from `Workbench` (so the controller tracks exactly these).
struct TranscriptHost: NSViewControllerRepresentable {
    let workbench: Workbench
    let sessionId: String
    let projectId: String
    let scroll: TranscriptScrollState
    let actions: TranscriptActions
    var railHidden = false
    var bottomInset: CGFloat = 0
    var aboveOverlayHeight: CGFloat = 0
    var interaction: NativeInteraction? = nil
    var openTerminal: (() -> Void)? = nil

    func makeNSViewController(context: Context) -> TranscriptController {
        let workbench = workbench, sessionId = sessionId, projectId = projectId
        // Disclosures and the reading position outlive the list: coming back from another page
        // or conversation opens it as it was left.
        let memory = TranscriptMemory.memory(for: sessionId)
        let controller = TranscriptController(
            ui: memory.ui,
            scrollState: scroll,
            feed: { Self.feed(workbench, sessionId: sessionId, projectId: projectId) },
            focus: { workbench.focus.flatMap { $0.sessionId == nil || $0.sessionId == sessionId ? $0 : nil } },
            memory: memory
        )
        controller.actions = actions
        controller.railHidden = railHidden
        controller.bottomInset = bottomInset
        controller.aboveOverlayHeight = aboveOverlayHeight
        controller.setInteraction(interaction, workbench: workbench, sessionId: sessionId, projectId: projectId, openTerminal: openTerminal)
        controller.marksProvider = { MarksStore.shared.marks(for: sessionId) }
        workbench.readingKey = { [weak controller] in controller?.topItemKey() }
        controller.findProvider = { [weak workbench] in workbench?.find }
        controller.findRow = { [weak workbench] key in
            guard let grouping = workbench?.grouping,
                  let index = grouping.items.firstIndex(where: { $0.key == key }), index < grouping.rowOfItem.size else { return nil }
            let row = Int(grouping.rowOfItem.get(index: Int32(index)))
            guard row < grouping.rows.count else { return nil }
            let rowKey = nativeString(grouping.rows[row].key)
            return (rowKey, key == rowKey ? nil : key)
        }
        controller.focusRowKey = { [weak workbench] focus in
            guard let workbench, workbench.selected?.id == sessionId, let grouping = workbench.grouping else { return nil }
            let match = Self.match(focus, in: grouping)
            if workbench.focus?.token == focus.token, case .row = match { workbench.focus = nil }
            return match
        }
        return controller
    }

    /// The row of [focus]: the item carrying one of its message ids, else the last item at or before
    /// its sequence. An exact focus whose message is older than the loaded part asks for a page.
    static func match(_ focus: TranscriptFocus, in grouping: TimelineGrouping) -> TranscriptFocusMatch {
        let items = grouping.items
        func row(_ index: Int) -> TranscriptFocusMatch {
            guard index < grouping.rowOfItem.size else { return .older }
            let row = Int(grouping.rowOfItem.get(index: Int32(index)))
            guard grouping.rows.indices.contains(row) else { return .older }
            let key = nativeString(grouping.rows[row].key)
            let item = items[index].key
            return .row(key, item: item == key ? nil : item)
        }
        if let run = focus.runId, let index = items.firstIndex(where: { $0.key == "user:\(run)" }) {
            return row(index)
        }
        if !focus.messageIds.isEmpty {
            let ids = Set(focus.messageIds)
            if let index = items.lastIndex(where: { item in
                item.event.nativeId.map(ids.contains) == true || (item.event.nativeAliases ?? []).contains(where: ids.contains)
                    || item.event.sourceEvents.contains { event in
                        event.nativeId.map(ids.contains) == true || (event.nativeAliases ?? []).contains(where: ids.contains)
                            || (event.nativeId == nil && ids.contains(String(event.sequence)))
                    }
            }) { return row(index) }
        }
        guard let sequence = focus.sequence else { return focus.exact ? .older : row(0) }
        if focus.exact, let first = items.first, first.event.base.sequence > sequence { return .older }
        return row(items.lastIndex { $0.event.base.sequence <= sequence } ?? 0)
    }

    func updateNSViewController(_ controller: TranscriptController, context: Context) {
        controller.actions = actions
        controller.pendingRunIds = workbench.sendState.pendingRunIds
        controller.covered = context.environment.covered
        controller.railHidden = railHidden
        controller.bottomInset = bottomInset
        controller.aboveOverlayHeight = aboveOverlayHeight
        controller.setInteraction(interaction, workbench: workbench, sessionId: sessionId, projectId: projectId, openTerminal: openTerminal)
    }

    /// The presenter's frame for the session once its history has arrived.
    @MainActor
    static func loadedPresentation(_ workbench: Workbench, sessionId: String) -> TimelinePresentation? {
        guard let presentation = workbench.presentation, presentation.sessionId == sessionId, presentation.loaded else { return nil }
        return presentation
    }

    /// Where this conversation came from, for the transcript's first row; the parent's title and Agent
    /// are read via O(1) lookup only when the conversation actually has a fork/handoff origin.
    @MainActor
    static func lineage(_ workbench: Workbench, session: Session?) -> LineageSpec? {
        guard let session,
              let origin = session.origin, origin.kind == "fork" || origin.kind == "handoff",
              let parentId = origin.sessionId else { return nil }
        let parent = SessionGlance(of: parentId, in: workbench)
        return LineageSpec(forked: origin.kind == "fork", agent: parent?.agent, title: parent?.title ?? String(localized: "原会话"), parentId: parentId)
    }

    /// Where this conversation went, for the transcript's last row, when it was handed off.
    @MainActor
    static func handedOff(_ workbench: Workbench, session: Session?) -> HandedOffSpec? {
        guard let session,
              let successorId = session.handedOffTo else { return nil }
        return HandedOffSpec(agent: SessionGlance(of: successorId, in: workbench)?.agent, successorId: successorId)
    }

    private static func backgroundText(agents: Int, workflows: Int) -> String {
        if workflows == 0 { return String(localized: "\(agents) 个子 Agent 运行中") }
        if agents == 0 { return String(localized: "\(workflows) 个工作流运行中") }
        return String(localized: "\(agents) 个子 Agent、\(workflows) 个工作流运行中")
    }

    @MainActor
    static func failureActions(_ workbench: Workbench, session: Session) -> Set<String> {
        guard session.archivedAt == nil else { return [] }
        var actions: Set<String> = ["restore"]
        if !workbench.isRemoteSession(session), WebHandoff.isAvailable(workbench) {
            actions.formUnion(["settings", "provider"])
        }
        let capabilities = workbench.catalogs.cached(for: session)?.capabilities
        let supportsTerminal = capabilities.map { $0.supportsTerminal?.boolValue ?? ($0.interactionTransport == .terminal || $0.interactionTransport == .both) } ?? (session.terminalId != nil)
        if supportsTerminal, session.terminalId != nil, workbench.connection is RiffetConnectionStateLive,
           workbench.status?.phase != .offline {
            actions.insert("terminal")
        }
        return actions
    }

    @MainActor
    static func feed(_ workbench: Workbench, sessionId: String, projectId: String) -> TranscriptFeed? {
        guard let presentation = loadedPresentation(workbench, sessionId: sessionId) else { return nil }
        let older: TranscriptFeed.Older?
        if workbench.history?.hasMore == true || workbench.loadingHistory {
            older = workbench.loadingHistory ? .loading : workbench.historyError != nil ? .failed : .idle
        } else {
            older = nil
        }
        // The timeline's compaction activity already describes the current work, including its
        // elapsed time. Restore the generic working line when that activity finishes.
        let compactionShowsProgress = presentation.dock.compacting && presentation.grouping.items.contains { item in
            guard let activity = item as? TimelineItemActivity else { return false }
            return activity.activity.kind == .compaction && activity.activity.status.active
        }
        let foreground = workbench.connection is RiffetConnectionStateLive ? workbench.control?.activeTurn : nil
        let stopping = workbench.sendState.interrupting || foreground?.phase == "stopping"
        let showsWorking = presentation.showsWorking && !compactionShowsProgress && workbench.interaction == nil && foreground?.phase != "attention"
        let progressLabel = (foreground?.progress).flatMap { progress in
            let agent = workbench.selected.flatMap { workbench.catalogs.cached(for: $0)?.label ?? $0.agent.map(backendLabel) }
            return L10n.shared.turnProgressTitle(kind: progress.kind, agent: agent)
        }
        let shows = { (id: String) in workbench.settings?.sessionViewShows(id) ?? AppSettings.sessionViewDefault(id) }
        let hidden = Set(["workingElapsed", "workingTokens", "workingRate", "footerTime", "footerModel", "footerTokens", "footerRate"].filter { !shows($0) })
        let working: WorkingSpec? = stopping || showsWorking
            ? WorkingSpec(step: stopping || progressLabel != nil ? nil : presentation.step,
                          since: stopping || hidden.contains("workingElapsed") ? nil : workbench.runs.first { $0.state == .running }.flatMap { ServerTime.date($0.updatedAt) },
                          speed: stopping || progressLabel != nil || hidden.contains("workingRate") ? nil : presentation.sessionSpeed,
                          tokens: stopping || progressLabel != nil || hidden.contains("workingTokens") ? nil : presentation.workingTokens,
                          stopping: stopping, progressLabel: progressLabel)
            : nil
        let agents = Int(presentation.delegatedAgents), workflows = Int(presentation.delegatedWorkflows)
        let background: WorkingSpec? = working == nil && agents + workflows > 0 && !presentation.grouping.rows.isEmpty
            ? WorkingSpec(step: nil, since: nil, speed: nil, background: backgroundText(agents: agents, workflows: workflows))
            : nil
        // Only the targeted message gives its recovery reason and check to the input notice.
        let noticeRunId: String? = workbench.control?.blockage.flatMap { blockage in
            guard workbench.selected?.archivedAt == nil, blockage.deadline == nil,
                  blockage.actions.contains(where: { $0.kind == "end-runtime" && !$0.token.isEmpty }) else { return nil }
            return blockage.target?.runId
        }
        let messageCheckRunId: String? = workbench.control?.blockage.flatMap { blockage in
            guard workbench.selected?.archivedAt == nil, blockage.operation == "release_input", blockage.deadline == nil,
                  !blockage.actions.isEmpty, blockage.actions.allSatisfy({ $0.kind == "check-status" && !$0.token.isEmpty }) else { return nil }
            return blockage.target?.runId
        }
        let messageCheckLabel = messageCheckRunId == nil ? nil : workbench.control?.blockage.map { L10n.shared.blockageTitle(blockage: $0) }
        let unconfirmedStopTarget: SessionBlockageTarget? = workbench.control?.blockage.flatMap { blockage in
            guard blockage.reason == "stop_release_unconfirmed", workbench.selected?.archivedAt == nil,
                  let target = blockage.target else { return nil }
            // Rows may carry the provider identity even when this snapshot only names the Run.
            guard target.nativeTurnId == nil, let runId = target.runId,
                  let nativeTurnId = workbench.runs.first(where: { $0.id == runId })?.native?.nativeTurnId else { return target }
            return SessionBlockageTarget(runId: target.runId, stopRequestId: target.stopRequestId,
                                         configRevision: target.configRevision, nativeTurnId: nativeTurnId)
        }
        // Read `workbench.selected` first so background updates to unrelated sessions in `workbench.list`
        // do not subscribe this transcript's observation to the full session list or linearly scan it.
        let sessionRecord: Session? = workbench.selected?.id == sessionId ? workbench.selected : workbench.session(id: sessionId)
        let models = sessionRecord.flatMap { workbench.catalogs.cached(for: $0)?.models } ?? []
        let resolvedModelLabel: (String?) -> String? = { raw in
            guard let raw, !raw.isEmpty else { return nil }
            let label = modelLabel(catalog: models, value: raw)
            return label.isEmpty ? nil : label
        }
        var footerModels: [String: String] = [:]
        var fallbackFooterModel: String? = nil
        if !hidden.contains("footerModel") {
            for run in workbench.runs {
                if let label = resolvedModelLabel(run.native?.resolvedConfig?.model ?? run.native?.config.model) {
                    footerModels[run.id] = label
                }
            }
            fallbackFooterModel = resolvedModelLabel(workbench.status?.model ?? sessionRecord?.model)
        }
        let members = workbench.host.api?.serverOf(objectId: sessionId) == nil ? workbench.teamMembers ?? [] : []
        return TranscriptFeed(
            sessionId: sessionId,
            identity: presentation,
            rows: {
                TranscriptRows(rows: presentation.grouping.rows, compact: presentation.compactAbove.map(\.boolValue), speeds: presentation.speeds, tokens: presentation.tokens, turns: presentation.turns, heldFooter: presentation.heldFooter)
            },
            older: older,
            working: working ?? background,
            suppressesHeldFooter: compactionShowsProgress && !stopping,
            sessionWorking: workbench.working,
            root: workbench.project(projectId)?.cwd,
            projectId: projectId,
            emptyText: !workbench.working,
            startingText: workbench.working,
            lineage: lineage(workbench, session: sessionRecord),
            handedOff: handedOff(workbench, session: sessionRecord),
            supportsRecovery: sessionRecord.flatMap { workbench.catalogs.cached(for: $0) }?.capabilities.supportsRecovery?.boolValue == true,
            failureActions: workbench.selected.flatMap { $0.id == sessionId ? failureActions(workbench, session: $0) : nil } ?? [],
            blockageNoticeRunId: noticeRunId,
            messageCheckRunId: messageCheckRunId,
            messageCheckLabel: messageCheckLabel,
            unconfirmedStopTarget: unconfirmedStopTarget,
            hidden: hidden,
            footerModels: footerModels,
            fallbackFooterModel: fallbackFooterModel,
            commandResults: workbench.pluginCommands.results.filter { $0.sessionId == sessionId },
            callContext: CallRowContext(
                calls: workbench.selected?.id == sessionId ? workbench.callSplit.sessionCalls : [],
                activeCallId: workbench.callSplit.activeCalleeId(for: sessionId),
                teamMembers: members,
                memberAvatarURLs: Dictionary(members.compactMap { m in
                    workbench.host.api?.memberAvatarUrl(member: m).map { (m.id, $0) }
                }, uniquingKeysWith: { first, _ in first })
            ),
            slashCards: workbench.callSplit.slashCards(for: sessionId)
        )
    }
}

/// What the transcript area says until the first rows are on screen: that the conversation is
/// loading, or, when the stream failed before anything arrived, why it is empty and how to retry.
/// Reads the connection only while it shows, so streaming never re-evaluates it afterwards.
private struct TranscriptPlaceholder: View {
    let workbench: Workbench
    let sessionId: String
    let scroll: TranscriptScrollState
    @Environment(\.palette) private var palette
    /// A conversation read from the device's copy is on screen within a few frames; only a wait
    /// longer than that says it is loading, so a switch does not flash the line on its way.
    @State private var waited = false

    var body: some View {
        if !scroll.loaded {
            VStack(spacing: Space.md) {
                if workbench.connection is RiffetConnectionStateFailed, TranscriptHost.loadedPresentation(workbench, sessionId: sessionId) == nil {
                    Image(icon: "wifi.exclamationmark").font(.riffet(size: 22)).foregroundStyle(palette.fg4)
                    Text("暂时无法加载对话").font(RiffetFont.label).foregroundStyle(palette.fg3)
                    Button { workbench.store.retry() } label: { Label("重试", icon: "arrow.clockwise") }
                        .buttonStyle(ChipButtonStyle())
                } else if waited {
                    Spinner(size: .small)
                    Text("正在加载对话…").font(RiffetFont.label).foregroundStyle(palette.fg3)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .task {
                try? await Task.sleep(for: Workbench.assemblyWait)
                waited = true
            }
        }
    }
}

extension Notification.Name {
    static let riffetOpenVisualization = Notification.Name("riffet.open-visualization")
}

private struct OpenSubagentKey: EnvironmentKey {
    static let defaultValue: ((String, String) -> Void)? = nil
}

private struct QuoteMessageKey: EnvironmentKey {
    static let defaultValue: ((String) -> Void)? = nil
}

extension EnvironmentValues {
    /// Puts a message into the composer as a quote.
    var quoteMessage: ((String) -> Void)? {
        get { self[QuoteMessageKey.self] }
        set { self[QuoteMessageKey.self] = newValue }
    }

    var openSubagent: ((String, String) -> Void)? {
        get { self[OpenSubagentKey.self] }
        set { self[OpenSubagentKey.self] = newValue }
    }
}
