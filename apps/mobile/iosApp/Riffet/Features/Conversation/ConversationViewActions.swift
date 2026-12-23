import SwiftUI
import RiffetKit

// MARK: - Chrome, Navigation, Find & Session Lifecycle Actions

extension ConversationView {
    /// The row find landed on and what to mark in it; nil unless a target is selected.
    var findHighlight: (key: String, value: ConversationFindHighlight)? {
        guard let state = findState, state.open, !state.needle.isEmpty, let target = state.target else { return nil }
        return (target.key, ConversationFindHighlight(needle: state.needle, nth: Int(target.nth), request: target.request))
    }

    func landFind(_ target: FindTarget) {
        pendingFind = (target, 0)
        resolveFind()
    }

    /// Lands the pending find target once its item is held: a process holding it opens first, and the
    /// scroll waits for the cell that draws the item (the folded run holding it, if it stays folded).
    func resolveFind() {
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
    static func findHighlight(_ found: (key: String, value: ConversationFindHighlight), in entry: ConversationRenderPlan.Entry) -> ConversationFindHighlight? {
        let keys = entry.itemKeys
        guard keys.contains(found.key) else { return nil }
        return keys.count == 1 && entry.marksFindWords ? found.value : ConversationFindHighlight(needle: "", nth: 0, request: found.value.request)
    }

    func toggleDetails() {
        if padLayout.isTablet { padScene?.inspectorOpen.toggle() } else { information.toggle() }
    }

    func details(_ session: Session, embedded: Bool = false) -> some View {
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

    func padToolbar(_ session: Session) -> some View {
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

    func composer(_ session: Session, draft: MessageDraft) -> some View {
        let slashKey = slash.key(catalogCacheKey, session: session, workbench: workbench)
        return VStack(spacing: 0) {
            WorkflowRunDockRow(collaboration: collaboration)
            ConversationDock(workbench: workbench, draft: draft,
                             capabilities: catalog?.capabilities,
                             slash: slash.catalog(for: slashKey),
                             supportsSteer: catalog?.capabilities.supportsSteer == true,
                             supportsTargetedStop: catalog?.capabilities.supportsTargetedStop?.boolValue == true,
                             maxCards: collaboration.workflow.activeRun != nil ? 1 : 2)
            ConversationComposer(workbench: workbench, session: session, draft: draft, supportsInterrupt: catalog?.capabilities.supportsInterrupt == true, catalog: catalog,
                                 catalogLoading: catalogLoading, catalogError: catalogError,
                                 onOptionsClosed: { if catalogError != nil, !catalogLoading { Task { await loadCatalog(session) } } },
                                 focusRequest: composerFocusRequest, focused: $composerFocused,
                                 configSwitching: connectionStatus?.starting == true,
                                 openModelPanelTrigger: openModelPanelTrigger,
                                 onWorkbenchCommand: { cmd, arg in handleWorkbenchCommand(cmd, arg: arg, session: session) },
                                 onOpenTerminal: supportsTerminal ? { openSessionTerminal(session) } : nil,
                                 teamRoot: teamTitle != nil,
                                 hasTurns: hasAnyTurns, openOutline: { outline = true },
                                 pending: pendingLabel, interactionOffscreen: interactionOffscreen, jumpToPending: scrollToInteraction,
                                 menu: $menu, slash: slash.catalog(for: slashKey)) { sendingScroll += 1 }
        }
        .modifier(ComposerSlashLoader(key: slashKey, draft: draft, token: menu, slash: $slash) {
            try await workbench.store.slashCatalog(session: session)
        })
        // The transcript's column (see `TranscriptLayout.columnWidth`).
        .frame(maxWidth: RiffetMetrics.readingWidth)
        .background {
            if !padLayout.isTablet && teamTitle == nil { palette.bg.riffetDockBackdrop }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight.value = $0 }
        .overlay(alignment: .topTrailing) {
            ConversationFloatingControls(
                interactionOffscreen: (padLayout.isTablet || session.archivedAt != nil || session.terminalHold != nil) && interactionOffscreen,
                showJumpToLatest: !interactionOffscreen && (hasNewer || !followsTail && !nearBottom),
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
                onMenuPicked: { composerFocusRequest += 1 },
                floatingAbove: floatingAboveHeight
            )
            .fixedSize(horizontal: false, vertical: true)
            .alignmentGuide(.top) { $0[.bottom] }
        }
        .frame(maxWidth: .infinity)
    }

    private var pendingLabel: String? {
        guard let action = activeInteraction else { return nil }
        switch action.kind {
        case .permission, .plan, .confirmation: return String(localized: "查看审批", bundle: .riffet)
        default: return String(localized: "查看请求", bundle: .riffet)
        }
    }

    /// Brings the trailing interaction card back into view at the end of the transcript.
    private func scrollToInteraction() {
        if hasNewer { jumpToLatest(); return }
        workbench.setTranscriptScrolling(false, sessionID: sessionID, owner: probe)
        unread = false
        followsTail = true
        scrollRequest = .init(target: nil, anchor: .bottom, animated: true)
    }

    /// Back to the newest content of the session: when paging moved the window away from the head, the
    /// store brings the latest rows back first; the list then follows the tail.
    func jumpToLatest() {
        workbench.setTranscriptScrolling(false, sessionID: sessionID, owner: probe)
        if hasNewer { workbench.store.jumpToLatest() }
        followsTail = true; unread = false
        scrollRequest = .init(target: nil, anchor: .bottom)
    }

    /// The conversation lives in the assistant's directory: the main one, or an older one opened from search.
    private func inAssistant(_ session: Session) -> Bool { assistant != nil || workbench.project(session.projectId)?.isAssistant == true }

    @ToolbarContentBuilder func conversationToolbar(_ session: Session) -> some ToolbarContent {
        let serverBadge = workbench.serverBadge(for: session.id)
        let resumingHere = resuming && !restarting
        let showsConnection = !(shownConnection is ConnectionViewCurrent)
        if let teamAvatars {
            ToolbarItem(placement: .topBarLeading) { teamAvatars }.sharedBackgroundHidden()
        }
        if let teamTitle {
            ToolbarItem(placement: .principal) { teamTitle }.sharedBackgroundHidden()
        } else {
        // The principal slot spans from the back button to the trailing buttons; a leading item
        // would only get its content's width and cut the title to a character or two.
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
        if showsConnection {
            ToolbarItem(placement: .topBarTrailing) {
                ConnectionIndicator(view: shownConnection) { workbench.store.retryConnection() }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button { information = true } label: {
                Image(systemName: padLayout.isTablet ? "info.circle" : "ellipsis")
            }
            .accessibilityLabel(member != nil && teamTitle == nil ? String(localized: "成员信息", bundle: .riffet) : String(localized: "会话信息", bundle: .riffet))
            .accessibilityIdentifier("conversationDetailsButton")
        }
    }

    /// The notice's one action is 打开终端 then; syncing again stays reachable in the ⋯ menu.
    private var resyncOffered: Bool { supportsTerminal && liveInteraction == nil && waitingForInteraction }
    var turnOutline: some View {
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

    func resolvePendingJump() {
        guard let pos = pendingJumpPos, ready, let grouping = workbench.grouping, !grouping.items.isEmpty else { return }
        guard let index = grouping.items.firstIndex(where: { $0.event.base.sequence >= pos }) ?? grouping.items.indices.first,
              index < grouping.rowOfItem.size else { return }
        let rowIndex = Int(grouping.rowOfItem.get(index: Int32(index)))
        guard rowIndex < grouping.rows.count else { return }
        pendingJumpPos = nil
        jumpTarget = grouping.rows[rowIndex].key
    }

    func openSessionTerminal(_ session: Session) {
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

    func workbenchSlashItems(_ session: Session) -> [NativeSlashItem] {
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

    func failureRecovery(_ target: String, for session: Session) -> (() -> Void)? {
        conversationFailureRecovery(target, session: session, workbench: workbench,
                                    openTerminal: supportsTerminal ? { terminal = true } : nil,
                                    openSettings: { requiredSettings = $0 })
    }

    func restore() {
        guard ready, !restored, workbench.visibleSessionID == sessionID else { return }
        restored = true
        guard !userScrolled else { return }
        if focusSequence != nil { followsTail = false; focusMessage() }
        else if focusApproval, waitingForInteraction {
            followsTail = true; scrollRequest = .init(target: nil, anchor: .bottom); didFocusApproval = true
        } else { followsTail = true; scrollRequest = .init(target: nil, anchor: .bottom) }
    }

    func focusMessage() {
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

    func resume(restartBinding: SessionNativeRuntime? = nil) async {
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

    func loadCatalog(_ session: Session) async {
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

private extension ToolbarContent {
    /// The title is text on the page, not a control: no glass capsule behind it.
    @ToolbarContentBuilder func sharedBackgroundHidden() -> some ToolbarContent {
        if #available(iOS 26.0, *) { sharedBackgroundVisibility(.hidden) } else { self }
    }
}
