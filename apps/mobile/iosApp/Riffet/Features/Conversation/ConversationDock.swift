import SwiftUI
import RiffetKit

/// The queue keeps its controls. If the workflow, goal and todos would take the dock past two
/// cards, they share one summary with their full contents in a sheet (mobile.md §9.1). The dock lives in the
/// measured bottom inset so its height contributes to `collection.contentInset.bottom`.
/// Transient overlays (`ComposerMenuDock`, `ConversationBlockageNotice`, send error feedback) live in
/// `ConversationAboveDockOverlay` instead so opening or dismissing them never shifts the transcript.
struct ConversationDock: View {
    let workbench: Workbench
    let draft: MessageDraft
    let collaboration: ConversationCollaborationState
    var capabilities: NativeBackendCapabilities? = nil
    var slash: NativeSlashCatalog? = nil
    var supportsSteer = false
    var supportsTargetedStop = false
    @State private var showingProgress = false
    @State private var requestedRunID: String?
    @Environment(\.palette) private var palette

    var body: some View {
        let run = collaboration.workflow.activeRun
        let queued = !workbench.queued.isEmpty
        let cards = [queued, run != nil, !workbench.todos.isEmpty, workbench.goal != nil]
        let count = cards.filter { $0 }.count
        let merged = count > 2
        VStack(spacing: RiffetMetrics.floatingGap) {
            if !merged, let run {
                WorkflowRunCardView(run: run) { collaboration.sheetOpen = true }
            }
            if queued {
                QueueDockCard(workbench: workbench, draft: draft, capabilities: capabilities, slash: slash, supportsSteer: supportsSteer, supportsTargetedStop: supportsTargetedStop)
            }
            if merged {
                summary(run)
            } else {
                if !workbench.todos.isEmpty { TodosDockCard(entries: workbench.todos) }
                if let goal = workbench.goal { GoalDockCard(goal: goal) }
            }
        }
        .padding(.horizontal, RiffetMetrics.groupGap)
        .riffetAnimation(RiffetMotion.spatial, value: cards)
        .onChange(of: cards) {
            if count == (queued ? 1 : 0) { showingProgress = false }
        }
        .sheet(isPresented: $showingProgress, onDismiss: {
            // The workflow may have changed while the sheet was closing.
            if let requestedRunID, requestedRunID == collaboration.workflow.activeRun?.id {
                collaboration.sheetOpen = true
            }
            requestedRunID = nil
        }) { progressSheet }
        .riffetTypeBoundary()
    }

    private func summary(_ run: WorkflowRun?) -> some View {
        let waiting = run?.status == .waiting || run?.waitingHumanSteps.isEmpty == false
        let goal = workbench.goal
        var parts: [String] = []
        if waiting { parts.append(String(localized: "待确认", bundle: .riffet)) }
        if let goal { parts.append(goal.status == "blocked" ? goalStatusLabel(goal: goal) : String(localized: "目标", bundle: .riffet)) }
        if !workbench.todos.isEmpty {
            let done = workbench.todos.filter { $0.status == .completed }.count
            parts.append(String(localized: "待办", bundle: .riffet) + " \(done)/\(workbench.todos.count)")
        }
        if let run, !waiting { parts.append(run.plan.name.isEmpty ? "Workflow" : run.plan.name) }
        let title = parts.joined(separator: " · ")
        return Button { showingProgress = true } label: {
            HStack(spacing: RiffetMetrics.floatingGap) {
                Image(systemName: "square.stack.3d.up").foregroundStyle(waiting || goal?.status == "blocked" ? palette.warning : palette.fg3)
                Text(title).foregroundStyle(palette.fg).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(palette.fg3)
            }
            .riffetFont(.label, weight: .regular)
            .padding(.horizontal, RiffetMetrics.groupInset)
            .frame(minHeight: RiffetMetrics.hitTarget - RiffetMetrics.floatingGap)
            .dockSurface()
            .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel(title)
    }

    private var progressSheet: some View {
        NavigationStack {
            RiffetFittedSheet {
                VStack(alignment: .leading, spacing: RiffetMetrics.groupGap) {
                    if let run = collaboration.workflow.activeRun {
                        WorkflowRunCardView(run: run) { requestedRunID = run.id; showingProgress = false }
                    }
                    if let goal = workbench.goal {
                        RiffetSectionTitle(String(localized: "目标", bundle: .riffet), figure: goalStatusLabel(goal: goal))
                        GoalDetail(goal: goal)
                    }
                    if !workbench.todos.isEmpty {
                        RiffetSectionTitle(String(localized: "待办", bundle: .riffet))
                        ConversationTodoList(entries: workbench.todos)
                    }
                }
                .padding(.horizontal, RiffetMetrics.pageInset)
            }
            .navigationTitle(String(localized: "详情", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { showingProgress = false } } }
        }
    }
}

/// Floating overlay anchored directly above the persistent composer dock (`mobile.md` §9.1, DECISIONS 2026-12-20).
/// Hosts `/` and `@` autocomplete (`ComposerMenuDock`), session blockage notices, and send/draft errors.
/// Excluded from `composerHeight` / `contentInset.bottom` so showing or dismissing these never shifts the transcript.
struct ConversationAboveDockOverlay: View {
    let workbench: Workbench
    let session: Session
    let draft: MessageDraft
    let notice: SessionNotice?
    var openTerminal: (() -> Void)?
    var supportsSessionReferences = false
    let menu: ComposerMenuToken?
    let slashKey: String
    @Binding var slash: ComposerSlashCatalog
    var extraCommands: [NativeSlashItem] = []
    let onMenuPicked: () -> Void
    let floatingAbove: ConversationComposerHeight
    @Environment(\.palette) private var palette

    var body: some View {
        let hasContent = menu != nil || notice != nil
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        VStack(spacing: 0) {
            if hasContent {
                VStack(spacing: RiffetMetrics.floatingGap) {
                    if let menu {
                        ComposerMenuDock(
                            workbench: workbench,
                            source: ComposerMenuSource(key: slashKey, projectID: session.projectId, sessionID: session.id),
                            draft: draft, token: menu,
                            allowsFiles: session.agentID != AgentID.chat,
                            allowsSessions: supportsSessionReferences,
                            picked: onMenuPicked,
                            mentions: MentionOptions.make(workbench: workbench, session: session),
                            extraCommands: extraCommands,
                            slash: $slash
                        )
                        .riffetFloatingShadow()
                        .transition(.opacity)
                    }
                    if let blockage = notice?.blockage {
                        ConversationBlockageNotice(
                            workbench: workbench, sessionID: session.id,
                            blockage: blockage, openTerminal: openTerminal
                        )
                        .id(blockage.id)
                        .background(palette.bg, in: shape)
                        .riffetFloatingShadow()
                        .riffetTypeBoundary()
                        .transition(.opacity)
                    } else if let notice {
                        RiffetNotice(kind: notice.kind, message: notice.message, actionTitle: notice.actionTitle,
                                     action: notice.action, boxed: true)
                            .background(palette.bg, in: shape)
                            .riffetFloatingShadow()
                            .transition(.opacity)
                    }
                }
                .padding(.horizontal, RiffetMetrics.groupGap)
                .padding(.bottom, RiffetMetrics.floatingGap)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { floatingAbove.value = $0 }
        .onDisappear { floatingAbove.value = 0 }
        .riffetAnimation(RiffetMotion.release, value: menu != nil)
        .riffetAnimation(RiffetMotion.release, value: notice?.id)
    }
}

/// Trailing floating controls anchored above the persistent dock and any floating above-dock overlay.
/// Reading `floatingAbove` here keeps height changes from invalidating `ConversationView.body`.
struct ConversationFloatingControls: View {
    let interactionOffscreen: Bool
    let showJumpToLatest: Bool
    let unread: Bool
    let floatingAbove: ConversationComposerHeight
    let onScrollToInteraction: () -> Void
    let onJumpToLatest: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: RiffetMetrics.floatingGap) {
            if interactionOffscreen {
                PendingInteractionPill(action: onScrollToInteraction)
                    .transition(.opacity)
            }
            if showJumpToLatest {
                JumpToLatestButton(
                    label: unread
                        ? String(localized: "有新内容，回到最新", bundle: .riffet)
                        : String(localized: "回到最新", bundle: .riffet),
                    unread: unread,
                    action: onJumpToLatest
                )
                .accessibilityIdentifier("latestContent")
                .transition(.opacity)
            }
        }
        .padding(.trailing, RiffetMetrics.pageInset)
        .padding(.bottom, RiffetMetrics.floatingGap + floatingAbove.value)
        .riffetAnimation(RiffetMotion.effects, value: interactionOffscreen)
        .riffetAnimation(RiffetMotion.effects, value: showJumpToLatest)
        .riffetAnimation(RiffetMotion.release, value: floatingAbove.value)
    }
}

/// Warning-accent pill shown when the trailing interaction card is scrolled offscreen.
struct PendingInteractionPill: View {
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let label = String(localized: "等待你处理 · 查看", bundle: .riffet)
        Button(action: action) {
            HStack(spacing: RiffetMetrics.floatingGap * 0.75) {
                Image(systemName: "hand.raised")
                    .riffetFont(.caption, weight: .semibold)
                    .foregroundStyle(palette.warning)
                    .accessibilityHidden(true)
                Text(label)
                    .riffetFont(.caption, weight: .medium)
                    .foregroundStyle(palette.warning)
                    .lineLimit(1)
            }
            .padding(.horizontal, RiffetMetrics.chipInset)
            .frame(minHeight: RiffetMetrics.chipHeight)
            .background(palette.warningSoft, in: Capsule())
            .riffetGlass(in: Capsule(), interactive: true)
            .overlay(Capsule().strokeBorder(palette.warning.opacity(0.45), lineWidth: 1))
            .frame(minHeight: RiffetMetrics.hitTarget)
            .contentShape(Capsule())
        }
        .buttonStyle(RiffetDimPressStyle())
        .accessibilityLabel(label)
        .accessibilityIdentifier("pendingApprovalLink")
    }
}

/// One docked card: a one-line header that is also its collapse control, and a body while it is open. The header
/// is told whether the card is open, so a preview of the body shows only while the body does not.
private struct DockCard<Header: View, Content: View>: View {
    @State private var expanded: Bool
    let label: String
    @ViewBuilder let header: (_ expanded: Bool) -> Header
    @ViewBuilder let content: () -> Content
    @Environment(\.palette) private var palette

    init(expanded: Bool = false, label: String, @ViewBuilder header: @escaping (_ expanded: Bool) -> Header, @ViewBuilder content: @escaping () -> Content) {
        _expanded = State(initialValue: expanded)
        self.label = label
        self.header = header
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { expanded.toggle() } label: {
                HStack(spacing: 8) {
                    header(expanded).lineLimit(1)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.down").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg4)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                        .riffetAnimation(RiffetMotion.chevron, value: expanded)
                }
                .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(label).accessibilityValue(expanded ? String(localized: "已展开", bundle: .riffet) : "")
            if expanded { content().padding(.bottom, RiffetMetrics.pageInset) }
        }
        .padding(.horizontal, RiffetMetrics.groupInset)
        .dockSurface()
    }
}

/// A card's body: as tall as its rows up to `maxHeight`, scrolling past it. A `ScrollView` under
/// `.frame(maxHeight:)` takes all of `maxHeight` however few rows it holds, and so does the frame itself.
struct DockScroll<Content: View>: View {
    let maxHeight: CGFloat
    @ViewBuilder let content: () -> Content
    var body: some View {
        HeightCap(maxHeight: maxHeight) {
            ViewThatFits(in: .vertical) {
                content()
                ScrollView { content() }.scrollIndicators(.hidden)
            }
        }
    }
}

/// Offers its one subview at most `maxHeight` and takes the height the subview chose, not the height offered.
private struct HeightCap: Layout {
    let maxHeight: CGFloat
    private func capped(_ proposal: ProposedViewSize) -> ProposedViewSize {
        ProposedViewSize(width: proposal.width, height: min(proposal.height ?? maxHeight, maxHeight))
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(capped(proposal)) ?? .zero
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: capped(ProposedViewSize(bounds.size)))
    }
}

extension View {
    /// What a docked card or menu rests on: opaque, so the transcript passing behind it does not show through.
    func dockSurface() -> ModifiedContent<Self, DockSurface> {
        modifier(DockSurface())
    }
}

struct DockSurface: ViewModifier {
    @Environment(\.palette) private var palette
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.bgSubtle, in: shape)
            .background(palette.bg, in: shape)
            .clipShape(shape)
    }
}

private struct GoalDockCard: View {
    let goal: SessionGoal
    @Environment(\.palette) private var palette
    var body: some View {
        DockCard(label: String(localized: "目标", bundle: .riffet)) { expanded in
            Label("目标 · \(goalStatusLabel(goal: goal))", systemImage: "target").riffetFont(.label, weight: .regular).foregroundStyle(palette.fg)
            if !expanded { Text(goal.objective).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg3) }
        } content: {
            GoalDetail(goal: goal)
        }
    }
}

private struct GoalDetail: View {
    let goal: SessionGoal
    @Environment(\.palette) private var palette
    var body: some View {
        VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap) {
            Text(goal.objective)
            if goal.status == "blocked", let reason = goal.reason { Text(reason).foregroundStyle(palette.warning) }
        }
        .riffetFont(.label, weight: .regular).foregroundStyle(palette.fg).frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct TodosDockCard: View {
    let entries: [TodoEntry]
    @Environment(\.palette) private var palette
    var body: some View {
        DockCard(label: String(localized: "待办", bundle: .riffet)) { _ in
            Label(todoProgress(entries: entries), systemImage: "checklist").riffetFont(.label, weight: .regular).foregroundStyle(palette.fg)
        } content: {
            DockScroll(maxHeight: RiffetMetrics.rowMinHeight * 2) { ConversationTodoList(entries: entries).frame(maxWidth: .infinity, alignment: .leading) }
        }
    }
}

/// Messages waiting to be sent, aligned with Android/Web's `QueueDock`: one compact row for a single
/// message (no header), or collapsed by default under "N 条排队消息" when several wait.
private struct QueueDockCard: View {
    let workbench: Workbench
    let draft: MessageDraft
    var capabilities: NativeBackendCapabilities? = nil
    var slash: NativeSlashCatalog? = nil
    var supportsSteer = false
    var supportsTargetedStop = false
    @State private var expanded = false
    @Environment(\.palette) private var palette
    private var canSteer: Bool {
        if let control = workbench.control {
            return workbench.isConnected && control.activeTurn?.canSteer == true && workbench.uncertain.isEmpty && !workbench.sendState.sending && !workbench.sendState.interrupting
        }
        return workbench.isConnected && workbench.status?.phase == .busy && workbench.interaction == nil && workbench.uncertain.isEmpty && !workbench.sendState.sending && !workbench.sendState.interrupting
    }
    private func allows(_ action: String, _ run: Run) -> Bool {
        guard let control = workbench.control else { return false }
        return SessionStoreStateKt.allowsQueuedAction(control: control, runId: run.id, commandId: run.commandId, action: action)
    }

    var body: some View {
        let expandable = workbench.queued.count > 1
        let unconfirmed = (workbench.control?.held ?? workbench.status?.queue?.held)?.reason == .unconfirmed
        VStack(alignment: .leading, spacing: 0) {
            if expandable {
                let title = String(localized: "\(workbench.queued.count) 条排队消息", bundle: .riffet)
                Button { expanded.toggle() } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "bubble.left").riffetFont(.caption).foregroundStyle(palette.fg4)
                        Text(title).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg).lineLimit(1)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.down").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg4)
                            .rotationEffect(.degrees(expanded ? 180 : 0))
                            .riffetAnimation(RiffetMotion.chevron, value: expanded)
                    }
                    .frame(minHeight: RiffetMetrics.hitTarget)
                    .padding(.horizontal, RiffetMetrics.groupInset)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(title).accessibilityValue(expanded ? String(localized: "已展开", bundle: .riffet) : "")
                if expanded {
                    DockScroll(maxHeight: RiffetMetrics.hitTarget * 4) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(workbench.queued, id: \.id) { run in queuedRun(run, showLead: false) }
                        }
                    }
                }
            } else if let first = workbench.queued.first {
                queuedRun(first, showLead: true)
            }
            if unconfirmed && workbench.control?.blockage == nil {
                Text("等待上一条消息确认").riffetFont(.caption).foregroundStyle(palette.fg3)
                    .padding(.horizontal, RiffetMetrics.groupInset)
                    .padding(.bottom, RiffetMetrics.floatingGap)
            }
        }
        .dockSurface()
        .onChange(of: expandable) { _, isExpandable in if !isExpandable { expanded = false } }
    }

    private func queuedRun(_ run: Run, showLead: Bool) -> some View {
        let governed = workbench.control != nil
        let showsSteer = governed
            ? allows("steer", run)
            : (supportsSteer && workbench.status?.activeTurn != nil
               && SteerRulesKt.canSteerQueuedRun(run: run, capabilities: capabilities, slash: slash))
        let showSendNow = governed ? allows("send_now", run) && workbench.control?.activeTurn?.canStop == true && supportsTargetedStop : supportsTargetedStop
        let showEdit = !governed || allows("edit", run)
        let showCancel = !governed || allows("cancel", run)
        let usesSteer = showsSteer && canSteer
        let showMenu = (usesSteer && showSendNow) || (showsSteer && !usesSteer) || showEdit || showCancel
        let hasActions = usesSteer || showSendNow || showMenu
        return HStack(spacing: 0) {
            HStack(spacing: 8) {
                if showLead { Image(systemName: "bubble.left").riffetFont(.caption).foregroundStyle(palette.fg4) }
                VStack(alignment: .leading, spacing: 0) {
                    Text(run.prompt).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2).lineLimit(1)
                    if let blockage = workbench.control?.blockage, blockage.target?.runId == nil || blockage.target?.runId == run.id,
                       blockage.reason == "config_pending" || blockage.reason == "send_waiting_for_config" {
                        Text(L10n.shared.blockageQueueLabel()).riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
                if let label = TimelineFormatKt.steerFallbackLabel(run: run) {
                    Text(label).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            .padding(.leading, RiffetMetrics.groupInset)
            .padding(.trailing, hasActions ? RiffetMetrics.floatingGap : RiffetMetrics.groupInset)
            if usesSteer {
                Button { steer(run) } label: { Image(systemName: "arrow.turn.up.right").frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget) }
                    .disabled(!canSteer).accessibilityLabel("补充到当前任务")
            } else if showSendNow {
                Button { sendNow(run) } label: { Image(systemName: "arrow.up").frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget) }
                    .accessibilityLabel("停止并发送")
            }
            if showMenu {
                Menu {
                    if usesSteer && showSendNow {
                        Button("停止并发送", systemImage: "arrow.up") { sendNow(run) }
                    } else if showsSteer {
                        Button("补充到当前任务", systemImage: "arrow.turn.up.right") { steer(run) }.disabled(!canSteer)
                    }
                    if showEdit {
                        Button("移回输入框", systemImage: "square.and.pencil") { Task { await workbench.perform {
                            if let taken = try await workbench.store.takeBackQueued(run: run) {
                                if draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { draft.text = taken.text } else { draft.text += "\n\n" + taken.text }
                                let ids = Set(draft.attachments.map(\.id)); draft.attachments.append(contentsOf: taken.attachments.filter { !ids.contains($0.id) })
                                draft.references = mergeRestoredReferences(current: draft.references, restored: taken.context)
                            }
                        } } }
                    }
                    if showCancel {
                        Button("取消", systemImage: "trash", role: .destructive) { Task { await workbench.perform { _ = try await workbench.store.cancelRun(run: run) } } }
                    }
                } label: { Image(systemName: "ellipsis").frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget) }
                    .accessibilityLabel("更多操作")
            }
        }
        .frame(minHeight: RiffetMetrics.hitTarget)
        .riffetFont(.caption).foregroundStyle(palette.fg3)
        .disabled(workbench.sendState.interrupting || workbench.sendState.pendingRunIds.contains(run.id) || !SendPhaseKt.inQueue(run: run, control: workbench.control))
    }

    private func steer(_ run: Run) {
        let target = workbench.status?.activeTurn?.target() ?? workbench.control?.activeTurn.flatMap { turn in
            guard let nativeSessionId = turn.nativeSessionId, let turnId = turn.nativeTurnId ?? turn.turnId else { return nil }
            return NativeTurnTarget(nativeSessionId: nativeSessionId, turnId: turnId)
        }
        guard let target else { return }
        Task { await workbench.perform { _ = try await workbench.store.steerQueued(run: run, target: target) } }
    }
    private func sendNow(_ run: Run) {
        Task { await workbench.perform { _ = try await workbench.store.sendQueuedNow(run: run) } }
    }
}
