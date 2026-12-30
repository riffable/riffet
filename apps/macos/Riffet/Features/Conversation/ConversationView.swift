import SwiftUI
import UniformTypeIdentifiers
import RiffetKit

struct ConversationView: View {
    let workbench: Workbench
    let session: Session
    @Environment(\.palette) private var palette
    @Environment(\.covered) private var covered
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var subagents: [SubagentTarget] = []
    @State private var subagentPages = SubagentPages()
    @AppStorage("riffet.subagent-split") private var subagentSplitPreferred = true
    @AppStorage("riffet.subagent-width") private var subagentWidth: Double = SubagentSplitMetrics.defaultWidth
    @State private var chatWidth: CGFloat = 0
    @State private var dropTargeted = false
    @State private var fullscreen = false
    @State private var catalogError: OperationFailure?
    @State private var catalogLoading = false
    @State private var slash: NativeSlashCatalog?
    @State private var threshold: CompactThreshold?
    @State private var orchestrator = SessionOrchestrator()
    @State private var autoOpenSpent = false
    @State private var autoOpenTask: Task<Void, Never>?
    @State private var visualization: VisualizationTarget?
    @State private var nativeNoticeDetail: String?
    /// Whether the conversation is wide enough for the overview column (`SessionAsideHost`).
    @State private var asideFits = false
    @State private var asideLink = TranscriptScrollLink()
    @State private var composerDockHeight: CGFloat = 0
    @State private var aboveOverlayHeight: CGFloat = 0
    @State private var expandedDockPanel: ExpandedDockPanel?
    @State private var dockOverlayBoundary = DockOverlayBoundary()
    @State private var roomSession = RoomSessionController()
    private var workflowSession: WorkflowSessionController { workbench.workflowSession }

    private enum ExpandedDockPanel: Equatable {
        case workflow
        case room
    }

    private static let topNoticeTransition = AnyTransition.opacity.combined(with: .offset(y: -8))

    /// Read from the workbench's cache, so a switch never shows another conversation's catalog
    /// or an empty one while the new one loads.
    private var catalog: NativeBackendCatalogEntry? { workbench.catalogs.cached(for: session) }
    /// The connection revision already moves when the stream becomes live (first connect, after a
    /// failure), so a switch, whose stream reconnects, keeps its catalog and `/` menu.
    private var catalogKey: String {
        "\(session.id)|\(session.agentID)|\(session.backendProfileId ?? "")|\(session.projectId)|\(workbench.backendRevision)|\(workbench.catalogs.connectionRevision)|\(serverAvailable)"
    }

    private var isCurrentSession: Bool {
        guard let selected = workbench.selected else { return false }
        return selected.id == session.id && selected.agent == session.agent
            && selected.backendProfileId == session.backendProfileId && selected.projectId == session.projectId
    }

    /// This conversation's own composer, with its draft loaded: a switch never shows the previous draft for a frame.
    private var composer: ComposerModel { workbench.pageModels.sessionComposers.model(for: "session.\(session.id)") }

    private var state: ConversationState { ConversationState(workbench: workbench, session: session, catalog: catalog) }

    /// A quick chat has no agent controls, terminal, project directory or context meter.
    private var quickChat: Bool { session.agentID == AgentDirectory.quickChat }

    private var linkedMember: Bool {
        workbench.isRemoteSession(session) && (session.agentMemberId != nil || workbench.isAssistantSession(session))
    }

    private var supportsNewTopic: Bool {
        if session.origin?.kind == "assistant" || session.origin?.kind == "call" { return false }
        if workbench.project(session.projectId)?.isAssistant == true { return true }
        return session.agentMemberId != nil
    }

    /// The provider this conversation ran on is gone: readable and handable-off, never sendable.
    private var providerMissing: Bool { workbench.providerMissing(for: session) }
    private var serverAvailable: Bool { workbench.isObjectServerAvailable(session.id) }

    private func sendEnabled(_ state: ConversationState) -> Bool {
        !providerMissing && serverAvailable && (catalog?.capabilities.requiresLiveTerminal?.boolValue != true || state.live)
    }

    private var defaultSendSteers: Bool {
        guard workbench.store.prefersSteerWhileRunning() else { return false }
        let canSteerNow = SteerRulesKt.canSteerTurn(
            control: workbench.control,
            status: workbench.status,
            capabilities: catalog?.capabilities,
            configSwitching: false,
            uncertain: !workbench.uncertain.isEmpty
        )
        guard canSteerNow else { return false }
        let pendingMimes = composer.items.compactMap { item -> String? in
            if case .uploaded = item.state { return nil }
            return item.file.mimeType
        }
        return SteerRulesKt.canSteerDraft(
            text: composer.text,
            attachments: composer.uploaded,
            pendingAttachmentMimes: pendingMimes,
            references: workbench.references,
            capabilities: catalog?.capabilities,
            slash: slash
        )
    }
    private var feedbackScope: String { "\(workbench.baseURL.absoluteString)|\(session.projectId)|\(session.id)" }
    private var subagentSplitFits: Bool { Double(chatWidth) >= SubagentSplitMetrics.splitMinContainerWidth }
    private var subagentCoversChat: Bool { !subagents.isEmpty && !(subagentSplitPreferred && subagentSplitFits) }
    private var feedbackActive: Bool { workbench.assembledSession == session.id && visualization == nil && !subagentCoversChat && nativeNoticeDetail == nil }

    private var speechSession: String? {
        guard workbench.speechOutput != nil, !covered, !subagentCoversChat, scenePhase == .active, serverAvailable,
              workbench.connection is RiffetConnectionStateLive, workbench.cachedAt == nil,
              !workbench.showsTerminalPage, !workbench.showsCanvas, isCurrentSession else { return nil }
        return session.id
    }

    var body: some View {
        let state = state
        @Bindable var workbench = workbench
        Group {
            if workbench.showsTerminalPage, serverAvailable, state.supportsTerminal {
                terminalPage(state)
            } else if workbench.showsTerminalPage, serverAvailable, catalog == nil, catalogError == nil {
                // Whether this backend has a terminal page is not known until its catalog is: wait for
                // it rather than showing the conversation and flipping to the terminal a moment later.
                terminalConnecting(state)
            } else {
                chat(state)
            }
        }
        .environment(\.conversationProjectId, session.projectId)
        .riffetToast($workbench.actionToast, alignment: .top, inset: Space.md)
        .stylePopover(isPresented: Binding(get: { nativeNoticeDetail != nil }, set: { if !$0 { nativeNoticeDetail = nil } })) {
            if let nativeNoticeDetail {
                VStack(alignment: .trailing, spacing: Space.sm) {
                    ScrollView {
                        Text(nativeNoticeDetail)
                            .font(RiffetFont.label)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    CopyButton(text: nativeNoticeDetail)
                }
                .padding(Space.md)
                .frame(width: 440, height: 280)
            }
        }
        .sessionOrchestration(orchestrator, workbench: workbench, session: session)
        .sheet(isPresented: Bindable(workflowSession).showingWorkflows) {
            SessionWorkflows(workbench: workbench, session: session)
        }
        .sheet(item: $threshold) { target in
            CompactThresholdSheet(workbench: workbench, target: target)
        }
        .onChange(of: speechSession, initial: true) { _, id in workbench.replySpeech.displayedSession = id }
        .onDisappear {
            workbench.replySpeech.displayedSession = nil
            composer.flushDraft()
            roomSession.stop()
            workflowSession.stop()
        }
        .onChange(of: covered) { _, covered in
            if covered { composer.flushDraft() } else { autoOpen(state.autoOpenAttention, state: state) }
        }
        // Again once the connection is live: a load attempted before the server answered found nothing.
        .task(id: catalogKey) {
            if serverAvailable, workbench.isRemoteSession(session) {
                await workbench.loadAgents(for: session.projectId)
            }
        }
        .task(id: catalogKey) {
            guard serverAvailable else {
                catalogLoading = false
                catalogError = nil
                return
            }
            await loadCatalog(reload: false)
        }
        .task(id: "\(session.id)|\(workbench.connected)") {
            roomSession.bind(sessionId: workbench.connected ? session.id : nil, workbench: workbench)
            workflowSession.bind(sessionId: workbench.connected ? session.id : nil, workbench: workbench)
        }
        .task(id: catalogKey) {
            guard !Task.isCancelled else { return }
            let request = RequestContext { catalogKey }
            // A provider switch keeps the session id but changes its command policy.
            let cached = workbench.catalogs.cachedSlashCatalog(for: session)
            if cached !== slash { slash = cached }
            guard serverAvailable else { return }
            let loaded = await workbench.catalogs.slashCatalog(for: session)
            guard request.isCurrent, isCurrentSession, loaded !== slash else { return }
            slash = loaded
        }
        .onChange(of: state.autoOpenAttention) { _, attention in autoOpen(attention, state: state) }
        .onChange(of: state.recognizedInteraction) { _, recognized in
            if recognized, workbench.terminalDock.automatic { workbench.terminalDock.hide() }
        }
        // The page stays across conversations (rebuilding the composer and docks on every switch
        // cost a frame); what belongs to one conversation moves over here.
        // Each write re-renders the page, so only what differs is written; the `/` menu already read
        // for the new conversation shows at once instead of disappearing until it is read again.
        .onChange(of: session.id) { _, _ in
            threshold = nil
            if composer.notice != nil { composer.notice = nil }
            autoOpenTask?.cancel()
            if autoOpenSpent { autoOpenSpent = false }
            if !subagents.isEmpty { subagents = [] }
            if visualization != nil { visualization = nil }
            orchestrator.sheet = nil
            orchestrator.message = nil
            if catalogError != nil { catalogError = nil }
            let slash = workbench.catalogs.cachedSlashCatalog(for: session)
            if slash !== self.slash { self.slash = slash }
            if fullscreen { fullscreen = false }
            if expandedDockPanel != nil { expandedDockPanel = nil }
        }
        .onChange(of: workbench.showsCanvas) { _, shows in
            if shows, fullscreen { fullscreen = false }
            if shows, expandedDockPanel != nil { expandedDockPanel = nil }
        }
        .onChange(of: fullscreen) { _, isFullscreen in
            if isFullscreen, expandedDockPanel != nil { expandedDockPanel = nil }
        }
        .onChange(of: workflowSession.activeRun?.waitingHumanSteps.isEmpty == false) { _, waiting in
            if waiting, !fullscreen, !workbench.showsCanvas {
                withAnimation(reduceMotion ? nil : Motion.fast) { expandedDockPanel = .workflow }
            }
        }
        .onChange(of: workflowSession.activeRun == nil) { _, empty in
            if empty, expandedDockPanel == .workflow { expandedDockPanel = nil }
        }
        .onChange(of: roomSession.turns.isEmpty) { _, empty in
            if empty, expandedDockPanel == .room { expandedDockPanel = nil }
        }
        .onChange(of: feedbackScope) { _, _ in
            if nativeNoticeDetail != nil { nativeNoticeDetail = nil }
        }
        .onReceive(NotificationCenter.default.publisher(for: .riffetOpenSubagent)) { note in
            guard note.targets(workbench), let id = note.userInfo?["id"] as? String else { return }
            subagents = [SubagentTarget(id: id, title: note.userInfo?["title"] as? String ?? String(localized: "子 Agent"))]
        }
        .onReceive(NotificationCenter.default.publisher(for: .riffetOpenVisualization)) { note in
            guard note.targets(workbench), let path = note.userInfo?["path"] as? String else { return }
            visualization = VisualizationTarget(path: path, title: note.userInfo?["title"] as? String ?? path, wide: note.userInfo?["wide"] as? Bool ?? false)
        }
        .sheet(item: $visualization) { target in
            VisualizationSheet(path: target.path, title: target.title, projectId: session.projectId, wide: target.wide)
        }
    }

    // MARK: Chat

    private func chat(_ state: ConversationState) -> some View {
        let shownBanner = banner(state)
        let missingBar = providerMissing && session.archivedAt == nil && session.handedOffTo == nil
        let notices = readingNotices(state)
        let status = catalogStatus
        let attentionText = requiredActionText(state)
        let layout = ChatLayout(
            banner: shownBanner, providerMissing: missingBar,
            attentionText: attentionText, catalogStatus: status, notices: notices
        )
        let subagentOpen = !subagents.isEmpty
        let splitFits = subagentSplitFits
        let subagentSplit = subagentOpen && subagentSplitPreferred && splitFits
        let subagentPage = subagentOpen && !subagentSplit
        let splitColumnWidth = CGFloat(SubagentSplitMetrics.clampedWidth(subagentWidth, in: chatWidth))
        // Whether the column fits is decided by width alone; an open subagent takes the side column's spot.
        let asideAllowed = DisplayPreferences.shared.sessionOverview && !quickChat && !fullscreen && !workbench.showsCanvas && !subagentOpen
        let asideShown = asideAllowed && asideFits
        let floatingDock = !fullscreen && !workbench.showsCanvas
        let pendingInteraction = activeInteraction(state)
        return ZStack(alignment: .trailing) {
            HStack(spacing: 0) {
                ChatMotion(workbench: workbench, composer: composer, sessionId: session.id, layout: layout) {
                    VStack(spacing: 0) {
                        if !fullscreen {
                            // The reading column arrives as one piece once the conversation has assembled.
                            VStack(spacing: 0) {
                                SessionOriginBar(workbench: workbench, session: session)
                                    .frame(maxWidth: Column.width)
                                    .padding(.horizontal, Column.gutter)
                                    .frame(maxWidth: .infinity)
                                if workbench.showsCanvas {
                                    CanvasPage(workbench: workbench, session: session, composer: session.terminalHold != nil ? (workbench.control?.blockage == nil ? AnyView(TerminalHoldBar(workbench: workbench, session: session)) : AnyView(EmptyView())) : AnyView(composerView(state, fullscreen: nil)), blockage: state.blockage != nil && !state.archived && !messageOwnsBlockageCheck ? AnyView(blockageNotice(state)) : nil, showTranscript: { workbench.showsCanvasPage = false })
                                } else {
                                    // One list per conversation: another one's rows, scroll offset and row sizes never carry over.
                                    TranscriptView(
                                        workbench: workbench,
                                        session: session,
                                        railHidden: asideShown,
                                        bottomInset: floatingDock ? composerDockHeight : 0,
                                        aboveOverlayHeight: floatingDock ? aboveOverlayHeight : 0,
                                        interaction: pendingInteraction,
                                        openTerminal: state.supportsTerminal ? { openDrawer() } : nil,
                                        link: asideLink,
                                        restoreInput: { run in
                                            let composer = composer
                                            Task {
                                                if let draft = await workbench.takeBack(run) { composer.restore(draft, merging: true) }
                                            }
                                        }
                                    )
                                        .id(session.id)
                                        .environment(\.openSubagent) { id, title in subagents = [SubagentTarget(id: id, title: title)] }
                                        .environment(\.quoteMessage) { text in composer.quote(text) }
                                        // Session, connection, backend, and reading notices float over the top of the transcript
                                        // without resizing the viewport or shifting `bottomInset`.
                                        .overlay(alignment: .top) {
                                            topFloatingNotices(state, layout: layout)
                                                .frame(maxWidth: Column.width)
                                                .padding(.horizontal, Column.gutter)
                                                .padding(.top, Space.xs)
                                                .frame(maxWidth: .infinity)
                                        }
                                        .overlay(alignment: .topTrailing) {
                                            if workbench.find?.open == true {
                                                FindBar(workbench: workbench)
                                                    .padding(.top, Space.xs)
                                                    .padding(.trailing, Space.md)
                                                    .transition(.opacity)
                                            }
                                        }
                                }
                            }
                            .modifier(AssemblyEntrance(workbench: workbench, sessionId: session.id))
                        }
                        if !floatingDock {
                            Group {
                                if fullscreen {
                                    fullscreenDock(state, asideShown: asideShown)
                                } else {
                                    canvasOverlay(state, status: status, asideShown: asideShown, interaction: pendingInteraction)
                                }
                            }
                            .frame(maxWidth: Column.width, maxHeight: fullscreen ? .infinity : nil)
                            .padding(.horizontal, Column.gutter)
                            .padding(.bottom, Space.lg + 2)
                            .padding(.top, fullscreen ? Space.lg : Space.xs)
                            .frame(maxWidth: .infinity)
                            // Over the canvas what is left (a permission card, a notice) floats on the plane rather than taking a strip from it.
                            .frame(height: workbench.showsCanvas ? 0 : nil, alignment: .bottom)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay(alignment: .bottom) {
                        if floatingDock {
                            measuredDock(state, asideShown: asideShown)
                                .frame(maxWidth: Column.width)
                                .padding(.horizontal, Column.gutter)
                                .padding(.bottom, Space.lg + 2)
                                .padding(.top, Space.xs)
                                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                                    if abs(composerDockHeight - height) > 0.5 { composerDockHeight = height }
                                }
                                .background(alignment: .top) {
                                    floatingAboveDock(state, status: status)
                                        .padding(.horizontal, Column.gutter)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                                            let effective = height > 0.5 ? height + Space.xs : 0
                                            if abs(aboveOverlayHeight - effective) > 0.5 { aboveOverlayHeight = effective }
                                        }
                                        .alignmentGuide(.top) { $0[.bottom] + ($0.height > 0.5 ? Space.xs : 0) }
                                }
                                .background {
                                    if expandedDockPanel != nil {
                                        DockOverlayDismissMonitor(boundary: dockOverlayBoundary) {
                                            withAnimation(reduceMotion ? nil : Motion.fast) { expandedDockPanel = nil }
                                        }
                                        .allowsHitTesting(false)
                                    }
                                }
                        }
                    }
                    .modifier(SessionAsideHost(
                        workbench: workbench, session: session, link: asideLink, allowed: asideAllowed,
                        needed: Column.width + Column.gutter * 2 + SessionAside.width, fits: $asideFits
                    ))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                if subagentSplit {
                    Color.clear.frame(width: splitColumnWidth)
                }
            }
            // Both transcripts share the workbench backdrop. Hide the covered
            // conversation without tearing down its scroll position or draft.
            .opacity(subagentPage ? 0 : 1)
            .allowsHitTesting(!subagentPage)
            .accessibilityHidden(subagentPage)

            if subagentOpen {
                SubagentSplitPane(
                    workbench: workbench,
                    session: session,
                    pages: subagentPages,
                    stack: $subagents,
                    presentation: subagentSplit ? .split : .page,
                    canSplit: splitFits,
                    onTogglePresentation: { subagentSplitPreferred.toggle() },
                    width: $subagentWidth,
                    maxWidth: { SubagentSplitMetrics.maxWidth(in: chatWidth) },
                    onResetWidth: { subagentWidth = SubagentSplitMetrics.defaultWidth }
                )
                .frame(width: subagentSplit ? splitColumnWidth : nil)
                .frame(maxWidth: subagentSplit ? nil : .infinity, maxHeight: .infinity)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
            if abs(chatWidth - width) > 0.5 { chatWidth = width }
        }
        .overlay {
            if serverAvailable && dropTargeted {
                RoundedRectangle(cornerRadius: Radius.floating, style: .continuous)
                    .strokeBorder(palette.accent, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                    .background(palette.accentSoft.opacity(0.4), in: RoundedRectangle(cornerRadius: Radius.floating, style: .continuous))
                    .overlay(Label("松开以添加附件", icon: "paperclip").font(RiffetFont.barTitle).foregroundStyle(palette.accent))
                    .padding(Space.md)
                    .allowsHitTesting(false)
            }
        }
        .onDrop(of: [.fileURL, .image], isTargeted: $dropTargeted) { providers in
            guard serverAvailable else { return false }
            composer.accept(providers: providers, upload: { try await workbench.upload($0, projectId: session.projectId, quickChat: quickChat) })
            return true
        }
    }

    private func activeInteraction(_ state: ConversationState) -> NativeInteraction? {
        guard let interaction = workbench.interaction,
              (workbench.control?.blockage == nil && state.requiredAction == nil) || !interaction.actions.isEmpty else {
            return nil
        }
        return interaction
    }

    /// Top floating overlay over `TranscriptView`: consolidates all session, connection, backend,
    /// and reading notices without changing viewport height or `bottomInset`.
    private func topFloatingNotices(_ state: ConversationState, layout: ChatLayout) -> some View {
        let primary = layout.primary
        return VStack(spacing: Space.xs) {
            if serverAvailable {
                // Keep the retiring region mounted for its minimum reading time when the issue clears.
                if primary == nil || primary == .provider { providerMissingBar(layout.providerMissing) }
                if primary == nil || primary == .attention { requiredActionBar(state) }
                if primary == nil || primary == .session { bannerBar(layout.banner, state: state) }
                if primary == nil || primary == .history { historyNoticeBar(layout.notices) }
                if primary == nil || primary == .native { nativeNoticeBars(layout.notices) }
            }
            bookmarkNoticeBar(layout.notices)
        }
    }

    /// Persistent bottom dock measured into `composerDockHeight` -> `TranscriptView.bottomInset`.
    /// Only hosts collapsed 1-line workflow/room summaries, `ComposerDocks`, and the composer itself.
    private func measuredDock(_ state: ConversationState, asideShown: Bool) -> some View {
        VStack(spacing: Space.sm) {
            if let activeRun = workflowSession.activeRun {
                WorkflowRunSummaryRow(
                    run: activeRun,
                    expanded: expandedDockPanel == .workflow,
                    onToggle: {
                        withAnimation(reduceMotion ? nil : Motion.fast) {
                            expandedDockPanel = expandedDockPanel == .workflow ? nil : .workflow
                        }
                    },
                    onOpenWebEditor: WebHandoff.isAvailable(workbench) ? {
                        WebHandoff.open(.workflows(projectId: session.projectId), for: session, in: workbench)
                    } : nil
                )
                .background(ComposerBoundaryProbe(slot: dockOverlayBoundary.workflowTrigger).allowsHitTesting(false))
                .transition(ComposerMotion.insert)
                .modifier(AssemblyEntrance(workbench: workbench, sessionId: session.id))
            }
            if !roomSession.turns.isEmpty {
                RoomLiveTurnsSummaryRow(
                    turns: roomSession.turns,
                    expanded: expandedDockPanel == .room,
                    onToggle: {
                        withAnimation(reduceMotion ? nil : Motion.fast) {
                            expandedDockPanel = expandedDockPanel == .room ? nil : .room
                        }
                    }
                )
                .background(ComposerBoundaryProbe(slot: dockOverlayBoundary.roomTrigger).allowsHitTesting(false))
                .transition(ComposerMotion.insert)
                .modifier(AssemblyEntrance(workbench: workbench, sessionId: session.id))
            }
            ComposerDocks(workbench: workbench, composer: composer, sessionId: session.id, capabilities: catalog?.capabilities, slash: slash, supportsSteer: catalog?.capabilities.supportsSteer == true, supportsTargetedStop: catalog?.capabilities.supportsTargetedStop?.boolValue == true, recoveryOnly: false, planInAside: asideShown)
            if session.terminalHold != nil {
                if workbench.control?.blockage == nil {
                    TerminalHoldBar(workbench: workbench, session: session)
                        .onAppear { fullscreen = false }
                }
            } else {
                composerView(state, fullscreen: $fullscreen)
            }
        }
    }

    /// Floating overlay anchored directly above `measuredDock` (excluded from `bottomInset`).
    /// Only the active blocker or the catalog issue occupies the feedback slot.
    private func floatingAboveDock(_ state: ConversationState, status: CatalogStatus?) -> some View {
        VStack(spacing: Space.sm) {
            if expandedDockPanel == .workflow, let activeRun = workflowSession.activeRun {
                WorkflowRunDetailOverlay(
                    run: activeRun,
                    busy: !serverAvailable || workflowSession.busyRunIds.contains(activeRun.id),
                    decisionNotes: Binding(get: { workflowSession.decisionNotes }, set: { workflowSession.decisionNotes = $0 }),
                    onAction: { action in
                        Task {
                            guard serverAvailable, isCurrentSession else { return }
                            if let failure = await workflowSession.perform(action, on: activeRun, api: workbench.host.api), isCurrentSession {
                                workbench.actionToast = failure.toast
                            }
                        }
                    },
                    onOpenSession: { calleeId in
                        workbench.callSplit.openCall(calleeId: calleeId, in: workbench, canSplit: workbench.canOpenCallSplit)
                    },
                    onClose: {
                        withAnimation(reduceMotion ? nil : Motion.fast) { expandedDockPanel = nil }
                    }
                )
                .background(ComposerBoundaryProbe(slot: dockOverlayBoundary.panel).allowsHitTesting(false))
                .transition(ComposerMotion.insert)
            }
            if expandedDockPanel == .room, !roomSession.turns.isEmpty {
                RoomLiveTurnsDetailOverlay(
                    turns: roomSession.turns,
                    teamMembers: workbench.isRemoteSession(session) ? [] : workbench.teamMembers ?? [],
                    onOpenSeat: { seatId in
                        workbench.callSplit.openCall(calleeId: seatId, in: workbench, canSplit: workbench.canOpenCallSplit)
                    },
                    onCancelTurn: { turnId in
                        Task { await roomSession.cancelTurn(turnId, api: workbench.host.api) }
                    },
                    onClose: {
                        withAnimation(reduceMotion ? nil : Motion.fast) { expandedDockPanel = nil }
                    }
                )
                .background(ComposerBoundaryProbe(slot: dockOverlayBoundary.panel).allowsHitTesting(false))
                .transition(ComposerMotion.insert)
            }
            blockageNotice(state)
            if showsCatalogFeedback(state) { catalogStatusLine(status) }
        }
        .modifier(AssemblyEntrance(workbench: workbench, sessionId: session.id))
    }

    private func fullscreenDock(_ state: ConversationState, asideShown: Bool) -> some View {
        VStack(spacing: Space.sm) {
            blockageNotice(state)
            ComposerDocks(workbench: workbench, composer: composer, sessionId: session.id, capabilities: catalog?.capabilities, slash: slash, supportsSteer: catalog?.capabilities.supportsSteer == true, supportsTargetedStop: catalog?.capabilities.supportsTargetedStop?.boolValue == true, recoveryOnly: true, planInAside: asideShown)
            if session.terminalHold != nil {
                if workbench.control?.blockage == nil {
                    TerminalHoldBar(workbench: workbench, session: session)
                        .onAppear { fullscreen = false }
                }
            } else {
                composerView(state, fullscreen: $fullscreen)
                    .frame(maxHeight: .infinity)
            }
        }
    }

    private func canvasOverlay(_ state: ConversationState, status: CatalogStatus?, asideShown: Bool, interaction: NativeInteraction?) -> some View {
        VStack(spacing: Space.sm) {
            if let interaction {
                InteractionCardView(workbench: workbench, interaction: interaction, openTerminal: state.supportsTerminal ? { openDrawer() } : nil)
                    .id(interaction.id)
                    .transition(ComposerMotion.insert)
            }
            if showsCatalogFeedback(state) { catalogStatusLine(status) }
            ComposerDocks(workbench: workbench, composer: composer, sessionId: session.id, capabilities: catalog?.capabilities, slash: slash, supportsSteer: catalog?.capabilities.supportsSteer == true, supportsTargetedStop: catalog?.capabilities.supportsTargetedStop?.boolValue == true, recoveryOnly: false, planInAside: asideShown)
        }
        .modifier(AssemblyEntrance(workbench: workbench, sessionId: session.id))
    }

    private func providerMissingBar(_ missingBar: Bool) -> some View {
        FeedbackRegion(value: missingBar ? true : nil, active: feedbackActive) { _, live in
            NoticeBar(tone: live ? .warning : .neutral, symbol: "exclamationmark.triangle", text: String(localized: "提供商已移除，无法继续发送"), floating: true) {
                if live {
                    Button("交接会话…") {
                        guard providerMissing else { return }
                        orchestrator.handoff()
                    }.buttonStyle(ChipButtonStyle())
                }
            }
            .transition(Self.topNoticeTransition)
        }
        .id("\(feedbackScope)|provider-missing")
    }

    @ViewBuilder
    private func requiredActionBar(_ state: ConversationState) -> some View {
        if state.blockage == nil || state.requiredAction != nil {
            FeedbackRegion(value: requiredActionText(state), active: feedbackActive) { text, live in
                NoticeBar(tone: live && state.startupNotice == nil ? .warning : .neutral, symbol: "sparkles", text: text, floating: true) {
                    if live, canOpenRequiredSettings(state) {
                        Button("在 Web 中打开") {
                            guard canOpenRequiredSettings(self.state) else { return }
                            WebHandoff.open(.settings(section: self.state.requiredAction?.target == "provider" ? "providers" : "backends"), for: session, in: workbench)
                        }.buttonStyle(ChipButtonStyle())
                    } else if live && canOpenRequiredTerminal(state) {
                        Button("打开终端") {
                            guard canOpenRequiredTerminal(self.state) else { return }
                            openDrawer()
                        }.buttonStyle(ChipButtonStyle())
                    } else if live && state.startupNotice != nil {
                        Button("重试连接") { workbench.store.retry() }.buttonStyle(ChipButtonStyle())
                    }
                }
                .transition(Self.topNoticeTransition)
            }
            .id("\(feedbackScope)|attention")
        }
    }

    private var messageOwnsBlockageCheck: Bool {
        guard let blockage = workbench.control?.blockage, blockage.operation == "release_input",
              blockage.target?.runId?.isEmpty == false, blockage.deadline == nil, !blockage.actions.isEmpty else { return false }
        return blockage.actions.allSatisfy { $0.kind == "check-status" && !$0.token.isEmpty }
    }

    @ViewBuilder
    private func blockageNotice(_ state: ConversationState) -> some View {
        if session.archivedAt == nil, !messageOwnsBlockageCheck, let blockage = workbench.control?.blockage {
            FeedbackRegion(value: L10n.shared.blockageTitle(blockage: blockage), active: feedbackActive, identity: { _ in AnyHashable(blockage.id) }) { _, _ in
            SessionBlockageNotice(blockage: blockage, pending: workbench.blockageActionPending,
                disabled: !serverAvailable || !(workbench.connection is RiffetConnectionStateLive),
                terminalBinding: workbench.control?.terminalBinding,
                onAction: { action in Task { await workbench.runBlockageAction(action, blockage: blockage, for: session.id) } },
                onOpenTerminal: state.supportsTerminal && session.terminalId == workbench.control?.terminalBinding?.terminalId ? {
                    guard isCurrentSession, workbench.control?.blockage == blockage,
                          let binding = workbench.control?.terminalBinding,
                          session.terminalId == binding.terminalId,
                          blockage.actions.contains(where: { $0.kind == "open-terminal" && $0.token == "\(binding.terminalId):\(binding.terminalEpoch)" }) else { return }
                    openDrawer()
                } : nil)
            }
                .id("\(session.id)|\(blockage.id)")
                .transition(ComposerMotion.insert)
        }
    }

    private func composerView(_ state: ConversationState, fullscreen: Binding<Bool>?) -> some View {
        ComposerView(
            model: composer,
            placeholder: session.archivedAt != nil ? String(localized: "会话已归档") : quickChat ? String(localized: "发送消息…") : defaultSendSteers ? String(localized: "补充当前任务…") : workbench.working ? String(localized: "输入下一条消息…") : String(localized: "给 \(state.label) 发消息"),
            working: workbench.working,
            // Background tasks live in the toolbar; the composer still offers the global stop action.
            background: workbench.backgroundSubagents,
            sendState: workbench.sendState,
            features: features(state),
            sendEnabled: sendEnabled(state),
            serverUnavailableReason: workbench.serverUnavailableReason(session.id),
            fullscreen: fullscreen,
            onSend: { interrupt in Task { await send(interrupt: interrupt, state: state) } },
            onStop: workbench.canStop || workbench.sendState.interrupting ? { Task { await workbench.interrupt(sessionID: session.id) } } : nil,
            upload: { file in try await workbench.upload(file, projectId: session.projectId, quickChat: quickChat) }
        ) {
            if !quickChat && !linkedMember {
                SessionControls(workbench: workbench, session: session, catalog: catalog)
            }
        } trailing: {
            SessionModelControls(workbench: workbench, session: session, catalog: catalog, quickChat: quickChat,
                loading: catalogLoading && catalog?.models.isEmpty != false, refresh: { await loadCatalog(reload: true) },
                threshold: thresholdAction)
                .disabled(linkedMember)
        }
    }

    private func features(_ state: ConversationState) -> ComposerFeatures {
        ComposerFeatures(
            slash: slash,
            onSlashOpen: {
                guard serverAvailable else { return }
                let request = RequestContext { catalogKey }
                Task {
                    let loaded = await workbench.catalogs.slashCatalog(for: session, refresh: true)
                    guard request.isCurrent, isCurrentSession else { return }
                    slash = loaded
                }
            },
            unknownCommandHint: String(localized: "发送给 \(state.label)"),
            searchFiles: !serverAvailable || quickChat || workbench.isAssistantSession(session) ? nil : { query in (try? await workbench.host.api?.find(projectId: session.projectId, query: query)) ?? [] },
            references: quickChat ? [] : workbench.references(for: session.projectId),
            addReference: quickChat ? nil : { workbench.addReference(path: $0) },
            removeReference: quickChat ? nil : { workbench.removeReference($0) },
            sessionCandidates: catalog?.capabilities.supportsSessionReferences == true ? workbench.referenceSessions(for: session.projectId) : [],
            sessionProjects: workbench.list.projects,
            currentSessionId: session.id,
            projectId: session.projectId,
            addSessionReference: catalog?.capabilities.supportsSessionReferences == true ? { workbench.addSessionReference($0) } : nil,
            openSessionReference: { workbench.open(sessionId: $0) },
            enterSends: workbench.settings?.composerEnterBehavior != "newline",
            steersWhileRunning: quickChat ? false : defaultSendSteers,
            enqueue: defaultSendSteers ? { Task { await send(interrupt: false, state: state, enqueue: true) } } : nil,
            sendLater: quickChat || workbench.settings?.composerSendLater?.boolValue != true ? nil : { date in Task { await sendLater(date) } },
            hidesFullscreen: workbench.settings?.sessionViewShows("composerFullscreen") == false
        )
    }

    // MARK: Banners

    /// The one banner above the composer, if any; its value keys the column's motion.
    fileprivate enum Banner: Equatable {
        case connection(conflict: Bool, detail: String?)
        case sessionError(String)
    }

    private func banner(_ state: ConversationState) -> Banner? {
        if !state.archived, !state.runOwnsConnectionFailure, state.connectionNotice == .failed || state.connectionNotice == .conflict {
            return .connection(conflict: state.connectionNotice == .conflict, detail: workbench.status?.connection?.message)
        }
        if !quickChat, !state.archived, !state.live, !state.starting, !state.sendOwnsLaunch, let error = session.error {
            return .sessionError(error)
        }
        return nil
    }

    private func bannerBar(_ banner: Banner?, state: ConversationState) -> some View {
        FeedbackRegion(value: banner, active: feedbackActive, holding: nativeNoticeDetail != nil) { held, live in
            switch held {
            case let .connection(conflict, detail):
                // The backend's reason is an untranslated diagnostic: the bar says what happened, the reason is one click away.
                NoticeBar(tone: live ? .warning : .neutral, symbol: "wifi.exclamationmark", text: conflict ? String(localized: "另一个连接可能正在使用此会话，Riffet 暂时无法接入。已有历史仍可查看。") : String(localized: "Riffet 暂时无法连接此会话。已有历史仍可查看。"), floating: true, textLineLimit: 3) {
                    if let detail { Button("查看详情") { nativeNoticeDetail = ErrorsKt.safeErrorDiagnostic(text: detail) }.buttonStyle(ChipButtonStyle()) }
                    if live {
                        Button {
                            guard self.banner(self.state) == held else { return }
                            workbench.store.retry()
                        } label: { Label("重试连接", icon: "arrow.clockwise") }.buttonStyle(ChipButtonStyle())
                    } else {
                        feedbackEnding(recovered: workbench.status?.connection?.state == "connected")
                    }
                }
                .transition(Self.topNoticeTransition)
            case let .sessionError(error):
                let failure = OperationFailure(String(localized: "\(state.label) 无法启动"), diagnostic: error)
                NoticeBar(tone: live ? .danger : .neutral, symbol: "exclamationmark.circle", text: failure.message, floating: true) {
                    if let detail = failure.detail {
                        Button("查看详情") { nativeNoticeDetail = detail }.buttonStyle(ChipButtonStyle())
                    }
                    if live {
                        Button {
                            guard self.banner(self.state) == held else { return }
                            Task { await workbench.reopen(session) }
                        } label: { Label("恢复会话", icon: "arrow.clockwise") }
                            .buttonStyle(ChipButtonStyle())
                            .disabled(workbench.reopening || (session.model != nil && catalog == nil))
                    } else {
                        feedbackEnding(recovered: state.live && !state.starting && !state.syncing)
                    }
                }
                .transition(Self.topNoticeTransition)
            }
        }
        .id("\(feedbackScope)|banner")
    }

    @ViewBuilder
    private func feedbackEnding(recovered: Bool = false) -> some View {
        if recovered {
            Text("已恢复").font(RiffetFont.footnote).foregroundStyle(palette.fg3)
        }
    }

    /// The notices about reading this conversation, in order: the history warning, a non-info native
    /// notice, the bookmark notice.
    fileprivate struct ReadingNotices: Equatable {
        var history: String?
        var native: String?
        var nativeError = false
        var bookmark: String?
    }

    private func readingNotices(_ state: ConversationState) -> ReadingNotices {
        var notices = ReadingNotices(history: state.historyWarning)
        let progressDetail = workbench.connection is RiffetConnectionStateLive ? workbench.control?.activeTurn?.progress?.retryDetail : nil
        if workbench.control?.blockage == nil, let notice = state.notice ?? progressDetail, state.noticeLevel != "info", notice != state.historyWarning,
           state.requiredAction == nil || notice != workbench.status?.connection?.message {
            notices.native = notice
            notices.nativeError = state.noticeLevel == "error"
        }
        if let notice = workbench.notice, notice.sessionId == session.id { notices.bookmark = notice.text }
        return notices
    }

    /// History read warning floating at the top of the transcript so it never resizes the viewport.
    private func historyNoticeBar(_ notices: ReadingNotices) -> some View {
        FeedbackRegion(value: notices.history, active: feedbackActive, holding: nativeNoticeDetail != nil) { warning, live in
            let failure = OperationFailure(String(localized: "历史同步失败"), diagnostic: warning)
            NoticeBar(tone: live ? .warning : .neutral, symbol: "exclamationmark.triangle", text: failure.message, floating: true) {
                if let detail = failure.detail {
                    Button("查看详情") { nativeNoticeDetail = detail }.buttonStyle(ChipButtonStyle())
                }
                if live {
                    Button {
                        guard self.state.historyWarning == warning else { return }
                        workbench.store.retry()
                    } label: { Label("重试", icon: "arrow.clockwise") }.buttonStyle(ChipButtonStyle())
                } else {
                    feedbackEnding(recovered: workbench.status?.history?.state == "ready")
                }
            }
            .transition(Self.topNoticeTransition)
        }
        .id("\(feedbackScope)|history")
    }

    private struct NativeNotice: Equatable {
        let text: String
        let error: Bool
    }

    private func nativeNoticeBars(_ notices: ReadingNotices) -> some View {
        let value = notices.native.map { NativeNotice(text: $0, error: notices.nativeError) }
        return FeedbackRegion(value: value, active: feedbackActive, holding: nativeNoticeDetail != nil) { notice, live in
            if notice.error {
                let failure = OperationFailure(String(localized: "运行失败"), diagnostic: notice.text)
                NoticeBar(tone: live ? .danger : .neutral, symbol: "exclamationmark.circle", text: failure.message, floating: true) {
                    if let detail = failure.detail {
                        Button("查看详情") { nativeNoticeDetail = detail }.buttonStyle(ChipButtonStyle())
                    }
                }
            } else {
                NoticeBar(tone: live ? .warning : .neutral, symbol: "exclamationmark.triangle", text: notice.text,
                          floating: true, textLineLimit: 3, onTextDetails: { nativeNoticeDetail = ErrorsKt.safeErrorDiagnostic(text: notice.text) }) {}
            }
        }
        .id("\(feedbackScope)|native-notice")
        .transition(Self.topNoticeTransition)
    }

    /// The bookmark notice, floating over the top of the transcript so it takes no room from it.
    @ViewBuilder
    private func bookmarkNoticeBar(_ notices: ReadingNotices) -> some View {
        if let text = notices.bookmark {
            NoticeBar(tone: .neutral, symbol: "bookmark", text: text, floating: true) {
                Button { workbench.notice = nil } label: { Image(icon: "xmark") }
                    .buttonStyle(IconButtonStyle(size: 20)).tip("关闭").accessibilityLabel("关闭")
            }
            .transition(Self.topNoticeTransition)
        }
    }

    fileprivate enum CatalogStatus: Equatable {
        case failed(OperationFailure)
        case empty
    }

    private func showsCatalogFeedback(_ state: ConversationState) -> Bool {
        serverAvailable && !providerMissing && state.blockage == nil && state.requiredAction == nil && !state.archived
    }

    private var catalogStatus: CatalogStatus? {
        if let catalogError { return .failed(catalogError) }
        if !catalogLoading, let catalog, catalog.capabilities.supportsModelSelection, catalog.models.isEmpty { return .empty }
        return nil
    }

    private func catalogStatusLine(_ status: CatalogStatus?) -> some View {
        FeedbackRegion(value: status, active: feedbackActive, holding: nativeNoticeDetail != nil) { held, live in
            switch held {
            case let .failed(catalogError):
                NoticeBar(
                    tone: live && catalog?.models.isEmpty != false ? .danger : .neutral,
                    symbol: "exclamationmark.circle",
                    text: catalogError.message,
                    floating: true
                ) {
                    if let detail = catalogError.detail {
                        Button("查看详情") { nativeNoticeDetail = detail }.buttonStyle(ChipButtonStyle())
                    }
                    if live, !catalogLoading {
                        Button("重试") {
                            guard showsCatalogFeedback(state), catalogStatus == held else { return }
                            Task { await loadCatalog(reload: true) }
                        }.buttonStyle(ChipButtonStyle())
                    }
                }
                .transition(ComposerMotion.insert)
            case .empty:
                NoticeBar(
                    tone: .neutral,
                    symbol: "exclamationmark.triangle",
                    text: String(localized: "没有可用模型"),
                    floating: true
                ) {
                    if live, !catalogLoading {
                        Button("重试") {
                            guard showsCatalogFeedback(state), catalogStatus == held else { return }
                            Task { await loadCatalog(reload: true) }
                        }.buttonStyle(ChipButtonStyle())
                    }
                }
                .transition(ComposerMotion.insert)
            }
        }
        .id("\(feedbackScope)|catalog|\(session.agentID)|\(session.backendProfileId ?? "")")
    }

    // MARK: Terminal

    @ViewBuilder
    private func terminalPage(_ state: ConversationState) -> some View {
        if state.live, let terminalId = session.terminalId {
            TerminalSurface(workbench: workbench, terminalId: terminalId, accessory: {
                Button { workbench.showsTerminalPage = false } label: { Label("对话", icon: "bubble.left.and.text.bubble.right") }
                    .buttonStyle(ChipButtonStyle())
                    .tip("切换对话视图")
            })
            .id(terminalId)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if state.blockage != nil, !state.archived, !messageOwnsBlockageCheck {
                    blockageNotice(state).padding(.horizontal, Column.gutter).padding(.vertical, Space.sm)
                }
            }
        } else if !state.statusKnown, state.connectionNotice != .failed, !state.archived {
            // The session's status has not arrived: do not call it "not running" yet.
            terminalConnecting(state)
        } else {
            ContentUnavailableView {
                Label("终端未在运行", icon: "terminal")
            } actions: {
                Button {
                    Task { await workbench.reopen(session) }
                } label: { Label("重新打开", icon: "terminal") }
                .buttonStyle(SolidButtonStyle(kind: .primary))
                .disabled(!serverAvailable || workbench.reopening || state.archived)
                Button("返回对话") { workbench.showsTerminalPage = false }.buttonStyle(SolidButtonStyle(kind: .secondary))
            }
        }
    }

    private func terminalConnecting(_ state: ConversationState) -> some View {
        VStack(spacing: Space.md) {
            Spinner(size: .small)
            Text("正在连接终端…").font(RiffetFont.label).foregroundStyle(palette.fg3)
            Button("返回对话") { workbench.showsTerminalPage = false }.buttonStyle(ChipButtonStyle())
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func openDrawer() {
        workbench.terminalDock.showAgentTerminal(session)
    }

    private func canOpenRequiredSettings(_ state: ConversationState) -> Bool {
        guard let target = state.requiredAction?.target, target == "settings" || target == "provider" else { return false }
        return WebHandoff.isAvailable(workbench)
    }

    private func canOpenRequiredTerminal(_ state: ConversationState) -> Bool {
        guard state.supportsTerminal else { return false }
        if let action = state.requiredAction { return action.target == "terminal" && session.terminalId != nil && state.live }
        if state.startupNotice != nil { return session.terminalId != nil && state.live }
        return state.unknownAttention
    }

    private func requiredActionText(_ state: ConversationState) -> String? {
        if let action = state.requiredAction, let title = state.requiredActionTitle {
            let queued = workbench.status?.phase == .attention
                && (workbench.status?.queue?.next != nil || workbench.control?.inbox.contains { $0.placement == "queued" } == true)
            let detail = L10n.shared.requiredActionDetail(target: action.target, canOpen: canOpenRequiredSettings(state) || canOpenRequiredTerminal(state), hasQueuedMessages: queued)
            return detail.map { title + "\n" + $0 } ?? title
        }
        guard state.blockage == nil else { return nil }
        if state.unknownAttention && state.supportsTerminal {
            return String(localized: "\(state.label) 正在等待操作。\(String(localized: "请打开终端继续。"))")
        }
        return state.historyWarning == nil && state.notice == nil && banner(state) == nil ? state.startupNotice : nil
    }

    /// An interaction the card cannot render opens the terminal after a moment, once per
    /// conversation; it closes again when the attention clears (`NativeSession.tsx`).
    private func autoOpen(_ attention: Bool, state: ConversationState) {
        autoOpenTask?.cancel()
        guard attention, state.supportsTerminal else {
            if workbench.terminalDock.automatic { workbench.terminalDock.hide() }
            return
        }
        // Under the home page or a page the dock cannot open; it is tried again on the way back.
        guard !autoOpenSpent, !covered, !workbench.sendState.interrupting else { return }
        autoOpenTask = Task {
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            autoOpenSpent = true
            workbench.terminalDock.showAgentTerminal(session, automatically: true)
        }
    }

    // MARK: Actions

    private func loadCatalog(reload: Bool) async {
        guard !Task.isCancelled, serverAvailable else { return }
        let request = RequestContext { catalogKey }
        // A catalog already on screen is refreshed quietly; only a missing one shows as loading.
        if catalogError != nil { catalogError = nil }
        let shows = reload || catalog == nil
        if shows != catalogLoading { catalogLoading = shows }
        // Only the load for the current context owns its loading and error state.
        defer {
            if shows, request.isCurrent, isCurrentSession, catalogLoading { catalogLoading = false }
        }
        do {
            try await workbench.catalogs.loadSessionCatalog(for: session)
        } catch is CancellationError {
            return
        } catch {
            guard request.isCurrent, isCurrentSession else { return }
            catalogError = .catalog(error)
        }
    }

    /// Schedules the draft as a later turn of this conversation; the draft is cleared once the server has it.
    private func sendLater(_ date: Date) async {
        let composer = composer
        guard isCurrentSession, workbench.isObjectServerAvailable(session.id), composer.canSend, !composer.schedulingLater, composer.submissionRoute(slash, capabilities: catalog?.capabilities) != .reject else { return }
        composer.schedulingLater = true
        defer { composer.schedulingLater = false }
        let submission = composer.submission()
        do {
            try await workbench.sendLater(submission.text, attachments: submission.attachments, at: date, id: composer.scheduleID(for: submission, at: date, references: workbench.references))
            composer.clear(sent: submission)
            composer.flushDraft()
            workbench.pageModels.tasks.reload()
        } catch {
            if isCurrentSession { workbench.actionToast = OperationFailure(error, fallback: String(localized: "无法安排稍后发送")).toast }
        }
    }

    private var thresholdAction: (() -> Void)? {
        guard !quickChat, session.archivedAt == nil, workbench.isObjectServerAvailable(session.id),
              let target = CompactThreshold(session: session, catalog: slash) else { return nil }
        return { threshold = target }
    }

    private func send(interrupt: Bool, state: ConversationState, enqueue: Bool = false) async {
        // This conversation's composer, even if the page has moved on by the time the send returns.
        let composer = composer
        guard isCurrentSession, composer.canSend, sendEnabled(state) else { return }
        let submission = composer.submission()
        let text = submission.text
        if let target = CompactThreshold(session: session, catalog: slash), submission.attachments.isEmpty,
           text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "/" + target.name.lowercased() {
            threshold = target
            composer.clear(sent: submission)
            return
        }
        let startsNewTopic = text.trimmingCharacters(in: .whitespacesAndNewlines) == "/new" && supportsNewTopic
        let destination: SlashSubmission = startsNewTopic ? .conversation : composer.submissionRoute(slash, capabilities: catalog?.capabilities)
        guard destination != .reject else { return }
        // Before the message lands: once it does, the latest turn is the one being sent.
        TranscriptController.followSent(in: session.id)
        let (cleanText, activeMentions) = workbench.prepareSendMentions(text: text, sessionId: session.id)
        if !activeMentions.isEmpty {
            switch await roomSession.sendIfRoomRoute(
                session: session,
                text: cleanText,
                mentions: activeMentions,
                hasSlashDestination: destination != .message,
                hasAttachments: !submission.attachments.isEmpty,
                hasNonAgentContext: !workbench.references.isEmpty,
                api: workbench.host.api
            ) {
            case .sent:
                composer.clear(sent: submission)
                composer.flushDraft()
                if fullscreen && composer.text.isEmpty && composer.items.isEmpty { withAnimation(reduceMotion ? nil : Motion.standard) { fullscreen = false } }
                return
            case .failed(let message):
                if isCurrentSession { workbench.actionToast = .error(message) }
                return
            case .notRoomRoute:
                break
            }
        }
        let queue = enqueue || (!interrupt && (!defaultSendSteers || destination != .message))
        if await workbench.send(text, attachments: submission.attachments, interrupt: interrupt, enqueue: queue, onStored: {
            composer.clear(sent: submission)
            composer.flushDraft()
        }) {
            // The source draft was transferred to the Outbox before the network request.
            // As the fullscreen button leaves it.
            if fullscreen && composer.text.isEmpty && composer.items.isEmpty { withAnimation(reduceMotion ? nil : .snappy(duration: 0.22)) { fullscreen = false } }
            if destination == .terminal, state.supportsTerminal, isCurrentSession { openDrawer() }
        }
    }
}

/// What the open conversation's status means for the page: the flags and the header badge are
/// `:client`'s `conversationStatus` (the rules of `NativeSession.tsx`); the notices are this page's.
@MainActor
struct ConversationState {
    let backend: String
    let label: String
    let supportsTerminal: Bool
    let status: ConversationStatus
    let notice: String?
    let noticeLevel: String?
    let historyWarning: String?
    let blockage: SessionBlockage?
    let requiredAction: NativeRequiredAction?
    let requiredActionTitle: String?
    let startupNotice: String?
    /// A send owns what its launch did: its row shows the failure, so the page does not say it again
    /// (`NativeSession.tsx`'s `sendOwnsLaunch`; one place per failure, DECISIONS 2026-11-12).
    let sendOwnsLaunch: Bool
    let runOwnsConnectionFailure: Bool

    var live: Bool { status.live }
    var statusKnown: Bool { status.statusKnown }
    var starting: Bool { status.starting }
    var syncing: Bool { status.syncing }
    var archived: Bool { status.archived }
    var recognizedInteraction: Bool { status.recognizedInteraction }
    var unknownAttention: Bool { status.unknownAttention }
    var autoOpenAttention: Bool { unknownAttention && requiredAction == nil && blockage == nil }
    var connectionNotice: ConnectionNotice? { status.connectionNotice }
    var needsResume: Bool { statusKnown && !live && !archived && !starting && !syncing && connectionNotice == nil }
    /// The header's status badge (`NativeSession.tsx`'s `status` slot).
    var badge: SessionBadge? { status.badge }

    init(workbench: Workbench, session: Session, catalog: NativeBackendCatalogEntry?) {
        backend = session.agentID
        label = catalog?.label ?? backendLabel(backend)
        let capabilities = catalog?.capabilities
        // Until the catalog arrives, a conversation that already has a terminal has one.
        supportsTerminal = capabilities.map { $0.supportsTerminal?.boolValue ?? ($0.interactionTransport == .terminal || $0.interactionTransport == .both) } ?? (session.terminalId != nil)
        let native = workbench.status
        blockage = workbench.control?.blockage
        if blockage == nil, session.archivedAt == nil, native?.phase == .starting, native?.noticeLevel == "info", let notice = native?.notice, !notice.isEmpty {
            startupNotice = L10n.shared.startupNotice(text: notice)
        } else {
            startupNotice = nil
        }
        if let action = native?.requiredAction, session.archivedAt == nil, workbench.interaction?.actions.isEmpty != false,
           (blockage == nil || action.reason != "terminal"),
           let title = L10n.shared.requiredActionTitle(reason: action.reason, target: action.target, agent: label) {
            requiredAction = action
            requiredActionTitle = title
        } else {
            requiredAction = nil
            requiredActionTitle = nil
        }
        let status = conversationStatus(
            session: session, status: native, connection: workbench.connection, runs: workbench.runs,
            interaction: workbench.interaction, reopening: workbench.reopening, supportsTerminal: supportsTerminal,
            requiresLiveTerminal: capabilities?.requiresLiveTerminal?.boolValue == true
        )
        self.status = status
        // Older servers also copy a failed run's diagnostic onto the session. When
        // the provider identifies a turn, a different run cannot own that failure.
        func runOwns(_ message: String?) -> Bool {
            guard let message, !message.isEmpty else { return false }
            let owner = native?.activeTurn?.ownerRunId ?? native?.activeTurnId
            return workbench.runs.contains { run in
                guard run.sessionId == session.id, let info = run.native,
                      owner == nil || owner == run.id || owner == info.nativeTurnId,
                      run.error == message || info.diagnostic?.message == message else { return false }
                return run.isFailedRun()
            }
        }
        runOwnsConnectionFailure = status.connectionNotice == .failed && runOwns(native?.connection?.message)
        let sendOwnsLaunch = workbench.control?.inbox.contains { $0.kind == "message" } == true || runOwns(session.error)
        self.sendOwnsLaunch = sendOwnsLaunch
        var historyWarning: String?
        if native?.history?.state == "error" {
            historyWarning = native?.history?.message ?? String(localized: "历史同步失败")
        } else if native?.history == nil, native?.transcript == "unparsed", !status.starting, !status.syncing {
            historyWarning = String(localized: "无法解析 \(label) 的会话存储，请查看后端版本与诊断信息。")
        }
        // A new thread may already have its native id while its first record has not been written.
        // Only an explicit history failure establishes missing history; unavailable alone does not.
        let showsConnection = !status.archived && (status.connectionNotice == .failed || status.connectionNotice == .conflict)
        if showsConnection, historyWarning == native?.connection?.message { historyWarning = nil }
        self.historyWarning = historyWarning
        // Only suppress a reason when the current page actually shows it in full elsewhere.
        let showsFailure = !status.archived && !status.live && !status.starting && !sendOwnsLaunch && status.connectionNotice != .failed && status.connectionNotice != .conflict
        if blockage == nil, let notice = native?.notice, !notice.isEmpty, !runOwns(notice),
           (!showsFailure || notice != session.error),
           (!showsConnection || notice != native?.connection?.message),
           notice != historyWarning {
            self.notice = notice
        } else { self.notice = nil }
        noticeLevel = native?.noticeLevel
    }
}

/// What the conversation page shows around the transcript, as far as it changes the column's height
/// (the bookmark notice only floats, but animates the same way).
private struct ChatLayout: Equatable {
    let banner: ConversationView.Banner?
    let providerMissing: Bool
    let attentionText: String?
    let catalogStatus: ConversationView.CatalogStatus?
    let notices: ConversationView.ReadingNotices

    enum Source { case provider, attention, session, history, native }

    var primary: Source? {
        if providerMissing { return .provider }
        if attentionText != nil { return .attention }
        if banner != nil { return .session }
        if notices.history != nil { return .history }
        if notices.native != nil { return .native }
        return nil
    }
}

/// Animates every change in what sits under the transcript (cards, docks, errors, the composer's
/// attachment and status rows) together with the transcript, which gives way to it instead of jumping
/// by its height. It reads the docks and the draft's attachments itself, so their changes re-render
/// only this. A switch to another conversation is not animated: the page just shows the other one.
private struct ChatMotion<Content: View>: View {
    let workbench: Workbench
    let composer: ComposerModel
    let sessionId: String
    let layout: ChatLayout
    @ViewBuilder let content: Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The conversation whose changes animate: one that has assembled, from the update after it did,
    /// so nothing that lands with its arrival (a notice, a card, the docks) moves on its own.
    @State private var settledSession: String?

    private struct Key: Equatable {
        let layout: ChatLayout
        let goal: Bool
        let todos: Bool
        let uncertain: [String]
        let queued: [String]
        let attachments: [UUID]
        let references: [String]
        let status: String?
        let uploading: Bool
    }

    var body: some View {
        let key = Key(
            layout: layout,
            goal: workbench.goal != nil,
            todos: !workbench.todos.isEmpty,
            uncertain: workbench.uncertain.map(\.id),
            queued: workbench.queued.map(\.id),
            attachments: composer.items.map(\.id),
            references: workbench.references.map { $0.sessionId ?? $0.path },
            status: composer.notice,
            uploading: composer.uploading
        )
        let assembled = workbench.assembledSession == sessionId
        content
            .animation(reduceMotion || !assembled || settledSession != sessionId ? nil : ComposerMotion.resize, value: key)
            .onAppear { if assembled { settledSession = sessionId } }
            .onChange(of: assembled) { _, assembled in if assembled { settledSession = sessionId } }
    }
}

/// A switch shows the new conversation's transcript and its notices together, faded in once, when it
/// has assembled (`Workbench.assembledSession`), rather than each part popping in as it arrives.
/// Only the opacity animates, in the update after: what lands with the arrival keeps its place.
private struct AssemblyEntrance: ViewModifier {
    let workbench: Workbench
    let sessionId: String
    @State private var shownSession: String?
    @State private var presentedSession: String?

    func body(content: Content) -> some View {
        let assembled = workbench.assembledSession == sessionId
        content
            .environment(\.feedbackPresented, presentedSession == sessionId)
            .opacity(shownSession == sessionId ? 1 : 0)
            .onAppear { if assembled { show() } }
            .onChange(of: assembled) { _, assembled in if assembled { show() } }
    }

    private func show() {
        let target = sessionId
        withAnimation(.easeOut(duration: 0.18), completionCriteria: .logicallyComplete) {
            shownSession = target
        } completion: {
            guard shownSession == target else { return }
            presentedSession = target
        }
    }
}

/// Persistent problems use a surface; informational context stays a compact line near its owner.
struct NoticeBar<Actions: View>: View {
    enum Tone: Equatable { case neutral, warning, danger }

    let tone: Tone
    let symbol: String
    let text: String
    /// Over other content (the transcript): an opaque surface of its own, as the docks have.
    var floating = false
    /// Multiple actions wrap below the reason, sharing its text column.
    var stackedActions = false
    var textLineLimit: Int?
    var onTextTruncation: ((Bool) -> Void)?
    var onTextDetails: (() -> Void)?
    @ViewBuilder let actions: Actions
    @Environment(\.palette) private var palette
    @State private var fullTextHeight: CGFloat = 0
    @State private var visibleTextHeight: CGFloat = 0
    @State private var textTruncated = false

    var body: some View {
        let bare = tone == .neutral && !floating
        HStack(alignment: stackedActions ? .firstTextBaseline : .center, spacing: Space.sm + 2) {
            Image(icon: symbol).font(RiffetFont.caption).foregroundStyle(color)
            if stackedActions {
                VStack(alignment: .leading, spacing: Space.xs) {
                    noticeText
                    FlowLayout(spacing: Space.xs) {
                        detailsAction
                        actions
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                noticeText
                Spacer(minLength: Space.sm)
                detailsAction
                actions
            }
        }
        .padding(.horizontal, bare ? 0 : Space.md)
        .padding(.vertical, bare ? 2 : Space.sm)
        .frame(minHeight: bare ? 24 : 38)
        .background(background, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
        .background {
            if floating {
                RoundedRectangle(cornerRadius: Radius.card, style: .continuous).fill(palette.bgElevated)
                    .elevation(.raised)
            }
        }
        .overlay(RoundedRectangle(cornerRadius: Radius.card, style: .continuous).strokeBorder(bare ? Color.clear : palette.line, lineWidth: 1))
    }


    private var noticeText: some View {
        Text(text).font(RiffetFont.label).foregroundStyle(palette.fg2)
            .lineLimit(textLineLimit)
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                guard onTextTruncation != nil || onTextDetails != nil else { return }
                visibleTextHeight = height
                if fullTextHeight > 0 {
                    textTruncated = fullTextHeight > height + 1
                    onTextTruncation?(textTruncated)
                }
            }
            .background {
                if onTextTruncation != nil || onTextDetails != nil {
                    Text(text).font(RiffetFont.label)
                        .fixedSize(horizontal: false, vertical: true)
                        .hidden().accessibilityHidden(true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                            fullTextHeight = height
                            if visibleTextHeight > 0 {
                                textTruncated = height > visibleTextHeight + 1
                                onTextTruncation?(textTruncated)
                            }
                        }
                }
            }
    }

    @ViewBuilder
    private var detailsAction: some View {
        if textTruncated, let onTextDetails {
            Button("查看详情", action: onTextDetails).buttonStyle(ChipButtonStyle())
        }
    }

    private var color: Color {
        switch tone {
        case .neutral: palette.fg3
        case .warning: palette.warning
        case .danger: palette.danger
        }
    }

    private var background: Color {
        if floating { return .clear }
        return switch tone {
        case .neutral: .clear
        case .warning: palette.warningSoft.opacity(0.5)
        case .danger: palette.dangerSoft.opacity(0.5)
        }
    }
}

struct VisualizationTarget: Identifiable {
    let id = UUID()
    let path: String
    let title: String
    let wide: Bool
}

struct SubagentTarget: Identifiable {
    let id: String
    let title: String
}

/// The control snapshot owns one persistent reason and its available ways out.
struct SessionBlockageNotice: View {
    let blockage: SessionBlockage
    var pending = false
    var disabled = false
    var terminalBinding: TerminalBinding?
    let onAction: (SessionBlockageAction) -> Void
    var onOpenTerminal: (() -> Void)?
    @State private var confirming: SessionBlockageAction?

    private var offered: [SessionBlockageAction] {
        guard blockage.deadline == nil else { return [] }
        var seen = Set<String>()
        return blockage.actions.filter { action in
            guard !action.token.isEmpty, seen.insert(action.kind).inserted,
                  L10n.shared.blockageActionTitle(kind: action.kind) != nil else { return false }
            if action.kind == "end-runtime" || action.kind == "check-status" { return blockage.target?.runId?.isEmpty == false }
            if action.kind == "open-terminal" {
                guard onOpenTerminal != nil, let binding = terminalBinding else { return false }
                return action.token == "\(binding.terminalId):\(binding.terminalEpoch)"
            }
            return true
        }
    }

    var body: some View {
        let wraps = !offered.isEmpty || pending
        ViewThatFits(in: .horizontal) {
            if wraps { bar(stacked: false).fixedSize(horizontal: false, vertical: true) }
            bar(stacked: wraps)
        }
        .textSelection(.enabled)
        .confirmSheet(
            item: $confirming,
            title: { Text(verbatim: L10n.shared.blockageConfirmationTitle(kind: $0.kind)) },
            message: { Text(verbatim: L10n.shared.blockageConfirmation(kind: $0.kind) ?? "") },
            action: { action in
                SheetAction(verbatim: L10n.shared.blockageActionTitle(kind: action.kind) ?? "", kind: .danger) {
                    guard offered.contains(where: { $0.kind == action.kind && $0.token == action.token }) else { return }
                    onAction(action)
                }
            }
        )
    }

    /// The reason with its ways out: on one row when the width allows, below the reason otherwise.
    private func bar(stacked: Bool) -> some View {
        NoticeBar(tone: .neutral, symbol: "clock", text: L10n.shared.blockageTitle(blockage: blockage), floating: true, stackedActions: stacked, textLineLimit: stacked ? nil : 1) {
            if let ending = offered.first(where: { $0.kind == "end-runtime" }), !offered.contains(where: { $0.kind == "check-status" }) {
                Button(L10n.shared.blockageActionTitle(kind: "check-status") ?? "") {
                    onAction(SessionBlockageAction(kind: "check-status", token: ending.token))
                }.buttonStyle(ChipButtonStyle()).disabled(disabled || pending)
            }
            ForEach(offered, id: \.kind) { action in
                Button(L10n.shared.blockageActionTitle(kind: action.kind) ?? "") {
                    if action.kind == "open-terminal" { onOpenTerminal?() }
                    else if L10n.shared.blockageConfirmation(kind: action.kind) != nil { confirming = action }
                    else { onAction(action) }
                }.buttonStyle(ChipButtonStyle(active: true)).disabled(disabled || pending)
            }
            if pending { Spinner(size: .mini) }
        }
    }
}

/// What floats above the input: the goal, the todo list and queued messages.
struct ComposerDocks: View {
    let workbench: Workbench
    let composer: ComposerModel
    let sessionId: String
    var capabilities: NativeBackendCapabilities? = nil
    var slash: NativeSlashCatalog? = nil
    var supportsSteer = false
    var supportsTargetedStop = false
    var recoveryOnly = false
    /// The overview column shows the goal and the todos, so they are not here as well.
    var planInAside = false
    private var canSteer: Bool {
        if let control = workbench.control {
            return workbench.connection is RiffetConnectionStateLive && control.activeTurn?.canSteer == true && workbench.uncertain.isEmpty && !workbench.sendState.sending && !workbench.sendState.interrupting
        }
        return workbench.connection is RiffetConnectionStateLive && workbench.status?.phase == .busy && workbench.interaction == nil && workbench.uncertain.isEmpty && !workbench.sendState.sending && !workbench.sendState.interrupting
    }
    private func allows(_ action: String, on run: Run) -> Bool {
        guard let control = workbench.control else { return false }
        return SessionStoreStateKt.allowsQueuedAction(control: control, runId: run.id, commandId: run.commandId, action: action)
    }
    @Environment(\.palette) private var palette

    var body: some View {
        let tasks = workbench.pageModels.tasks
        VStack(spacing: 6) {
            if !recoveryOnly, !planInAside {
                if let goal = workbench.goal { GoalDockView(goal: goal).transition(ComposerMotion.insert) }
                if !workbench.todos.isEmpty { TodoDockView(entries: workbench.todos).transition(ComposerMotion.insert) }
            }
            ForEach(recoveryOnly ? [] : tasks.followUps(for: sessionId), id: \.id) { followUp in
                DockCard {
                    Image(icon: "clock").font(RiffetFont.caption).foregroundStyle(palette.fg4)
                    Text("\(formatDateTime(value: followUp.nextRunAt) ?? "") · \(TasksModel.name(of: followUp.prompt))")
                        .lineLimit(1).font(RiffetFont.label).foregroundStyle(palette.fg2).monospacedDigit()
                    if followUp.input?.attachmentIds.isEmpty == false {
                        Image(icon: "paperclip").font(RiffetFont.caption).foregroundStyle(palette.fg4).layoutPriority(1)
                    }
                    Spacer(minLength: Space.sm)
                    Button { Task { await tasks.delete(followUp) } } label: { Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium)) }
                        .buttonStyle(IconButtonStyle(size: 26))
                        .tip("取消")
                        .accessibilityLabel("取消")
                }
                .transition(ComposerMotion.insert)
            }
            ForEach(recoveryOnly ? [] : workbench.queued, id: \.id) { run in
                // A send still submitting has no run on the server to act on yet.
                let blocked = workbench.sendState.interrupting || workbench.sendState.pendingRunIds.contains(run.id) || !SendPhaseKt.inQueue(run: run, control: workbench.control)
                let governed = workbench.control != nil
                let showSteer = governed
                    ? allows("steer", on: run)
                    : (supportsSteer && workbench.status?.activeTurn != nil
                       && SteerRulesKt.canSteerQueuedRun(run: run, capabilities: capabilities, slash: slash))
                let showSendNow = governed ? allows("send_now", on: run) && workbench.control?.activeTurn?.canStop == true && supportsTargetedStop : supportsTargetedStop
                let showEdit = !governed || allows("edit", on: run)
                let showCancel = !governed || allows("cancel", on: run)
                DockCard {
                    Image(icon: "clock").font(RiffetFont.caption).foregroundStyle(palette.fg4)
                    VStack(alignment: .leading, spacing: Space.xxs) {
                        Text(run.prompt).lineLimit(1).font(RiffetFont.label).foregroundStyle(palette.fg2)
                        if let blockage = workbench.control?.blockage,
                           (blockage.reason == "config_pending" || blockage.reason == "send_waiting_for_config"),
                           blockage.target?.runId == nil || blockage.target?.runId == run.id {
                            Text(L10n.shared.blockageQueueLabel()).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                        }
                    }
                    // Two lines need the room one line gets from the card's minimum height, and keep it when the column is short.
                    .padding(.vertical, Space.sm).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: Space.sm)
                    if let label = TimelineFormatKt.steerFallbackLabel(run: run) {
                        Text(label).lineLimit(1).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                    }
                    HStack(spacing: 0) {
                        if showSteer {
                            Button {
                                let target = workbench.status?.activeTurn?.target() ?? workbench.control?.activeTurn.flatMap { turn in
                                    guard let nativeSessionId = turn.nativeSessionId, let turnId = turn.nativeTurnId ?? turn.turnId else { return nil }
                                    return NativeTurnTarget(nativeSessionId: nativeSessionId, turnId: turnId)
                                }
                                guard let target else { return }
                                Task { _ = try? await workbench.store.steerQueued(run: run, target: target) }
                            } label: { Image(icon: "arrow.turn.up.right").font(RiffetFont.text(RiffetTextSize.xs, weight: .medium)) }
                                .buttonStyle(IconButtonStyle(size: 26))
                                .disabled(!canSteer || blocked)
                                .tip("补充到当前任务").accessibilityLabel("补充到当前任务")
                        }
                        if showSendNow {
                        Button { Task { await workbench.sendQueuedNow(run) } } label: { Image(icon: "arrow.up").font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium)) }
                            .buttonStyle(IconButtonStyle(size: 26))
                            .disabled(blocked)
                            .tip("停止并发送").accessibilityLabel("停止并发送")
                        }
                        if showEdit {
                        Button {
                            Task {
                                if let draft = await workbench.takeBack(run) {
                                    composer.restore(draft, merging: true)
                                    composer.flushDraft()
                                }
                            }
                        } label: { Image(icon: "pencil.line").font(RiffetFont.caption) }
                            .buttonStyle(IconButtonStyle(size: 26))
                            .tip("移回输入框编辑").accessibilityLabel("移回输入框编辑")
                            .disabled(blocked)
                        }
                        if showCancel {
                        Button { Task { await workbench.cancelRun(run) } } label: { Image(icon: "trash").font(RiffetFont.footnote) }
                            .buttonStyle(IconButtonStyle(size: 26))
                            .tip("移出队列").accessibilityLabel("移出队列")
                            .disabled(blocked)
                        }
                    }
                    .fixedSize()
                }
                .transition(ComposerMotion.insert)
            }
        }
        .task(id: sessionId) {
            while !Task.isCancelled {
                await tasks.load()
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }
}

struct DockCard<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.sm) { content }
            .padding(.leading, Space.md)
            .padding(.trailing, Space.xs)
            .frame(minHeight: 34)
            .dockSurface(palette)
    }
}

extension View {
    /// The web's `dockSurface`: an elevated card with a strong hairline, so it stands off the
    /// transcript scrolling behind it.
    @MainActor
    func dockSurface(_ palette: Palette) -> some View {
        background(palette.bgElevated, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Radius.card, style: .continuous).strokeBorder(palette.line, lineWidth: 1))
            .elevation(.raised)
    }
}

struct GoalDockView: View {
    let goal: SessionGoal
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var open = false

    var body: some View {
        let blocked = goal.status == "blocked"
        VStack(alignment: .leading, spacing: Space.xs) {
            Button { withAnimation(reduceMotion ? nil : Motion.fast) { open.toggle() } } label: {
                HStack(spacing: Space.sm) {
                    Image(icon: "target").font(RiffetFont.caption).foregroundStyle(blocked ? palette.warning : palette.fg3)
                    Text("目标").font(RiffetFont.barTitle).foregroundStyle(palette.fg2)
                    Text(goalStatusLabel(goal: goal)).font(RiffetFont.caption).foregroundStyle(blocked ? palette.warning : palette.fg4)
                    if !open { Text(goal.objective).font(RiffetFont.label).foregroundStyle(palette.fg3).lineLimit(1) }
                    Spacer(minLength: 0)
                    Image(icon: "chevron.up").rotationEffect(.degrees(open ? 180 : 0)).font(.riffet(size: S(9), weight: .medium)).foregroundStyle(palette.fg4)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: Space.xxl + Space.xxs)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(Text(open ? "已展开" : "已收起"))
            if open {
                Text(goal.objective).font(RiffetFont.label).foregroundStyle(palette.fg2).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                if blocked, let reason = goal.reason, !reason.isEmpty {
                    Text(reason).font(RiffetFont.caption).foregroundStyle(palette.warning)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.horizontal, Space.md)
        .padding(.bottom, open ? Space.sm : 0)
        .dockSurface(palette)
    }
}

struct TodoDockView: View {
    let entries: [TodoEntry]
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("riffet.todo-open") private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Button { withAnimation(reduceMotion ? nil : Motion.fast) { open.toggle() } } label: {
                HStack(spacing: Space.sm) {
                    Image(icon: "checklist").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                    Text("待办").font(RiffetFont.barTitle).foregroundStyle(palette.fg2)
                    Text(todoProgress(entries: entries)).font(RiffetFont.caption).foregroundStyle(palette.fg4)
                    if !open, let current = entries.first(where: { $0.status == .inProgress }) {
                        Text(current.content).font(RiffetFont.label).foregroundStyle(palette.fg3).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Image(icon: "chevron.up").rotationEffect(.degrees(open ? 180 : 0)).font(.riffet(size: S(9), weight: .medium)).foregroundStyle(palette.fg4)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: Space.xxl + Space.xxs)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(Text(open ? "已展开" : "已收起"))
            if open {
                ScrollView {
                    PlanView(entries: entries).frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 220)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, Space.sm)
            }
        }
        .padding(.horizontal, Space.md)
        .dockSurface(palette)
    }
}

