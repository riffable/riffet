import AppKit
import SwiftUI
import RiffetKit

/// Width bounds for the subagent split column, matching Web (`uiStore.ts` / `sessionLayout.tsx`).
enum SubagentSplitMetrics {
    static let minWidth: Double = 400
    static let maxWidth: Double = 760
    static let defaultWidth: Double = 480
    static let conversationMinWidth: Double = 560
    static let splitMinContainerWidth: Double = conversationMinWidth + minWidth

    static func maxWidth(in containerWidth: CGFloat) -> Double {
        max(minWidth, min(maxWidth, Double(containerWidth) - conversationMinWidth))
    }

    static func clampedWidth(_ width: Double, in containerWidth: CGFloat) -> Double {
        min(max(width, minWidth), maxWidth(in: containerWidth))
    }
}

enum SubagentPresentationMode: Equatable {
    /// Side-by-side column beside the main conversation.
    case split
    /// Full-width reading surface over the conversation (user choice or narrow window).
    case page
}

/// A subagent's own read-only transcript, shown beside the main conversation on wide windows or as a
/// full-width page when preferred or when the window is too narrow for both. Keeps one place in the
/// view hierarchy across presentation changes so scroll position and streaming never reset.
struct SubagentSplitPane: View {
    let workbench: Workbench
    let session: Session
    let pages: SubagentPages
    @Binding var stack: [SubagentTarget]
    let presentation: SubagentPresentationMode
    /// True when the conversation container is wide enough for side-by-side presentation.
    let canSplit: Bool
    let onTogglePresentation: () -> Void
    @Binding var width: Double
    let maxWidth: () -> Double
    let onResetWidth: () -> Void

    @Environment(\.palette) private var palette
    @State private var subscriptions = FlowSubscriptions()
    @State private var loadingSubagent: String?
    @State private var subagentError: String?

    private static let switcherLimit = 20

    private var target: SubagentTarget? { stack.last }
    private var parentTarget: SubagentTarget? { stack.count > 1 ? stack[stack.count - 2] : nil }
    private var activePage: SubagentPresentation? { target.flatMap { pages.page($0.id) } }
    private var activeTitle: String { stack.isEmpty ? String(localized: "子 Agent") : title(for: stack.count - 1) }
    private var parentTitle: String? { stack.count > 1 ? title(for: stack.count - 2) : nil }
    private var headerHeight: CGFloat { DisplayPreferences.shared.style.layout.header }

    private var roleLabel: String? {
        let role = activePage?.info?.type ?? activePage?.transcript?.subagentType
        return role.flatMap { $0.isEmpty || $0 == activeTitle ? nil : $0 }
    }

    private var modelLabel: String? {
        let model = activePage?.info?.model ?? activePage?.transcript?.model
        return model.flatMap { $0.isEmpty ? nil : $0 }
    }

    private var isFailed: Bool { activePage?.transcript?.status == .failed }

    private var statusLabel: String {
        guard let page = activePage, page.loaded else { return String(localized: "同步中") }
        if page.running { return String(localized: "运行中") }
        return isFailed ? String(localized: "失败") : String(localized: "已结束")
    }

    private var statusColor: Color {
        guard let page = activePage, page.loaded else { return palette.fg4 }
        if page.running { return palette.mark }
        return isFailed ? palette.danger : palette.success
    }

    private var switchableEntries: [SubagentEntry] {
        guard parentTarget == nil else { return [] }
        return Array(workbench.subagentEntries.prefix(Self.switcherLimit))
    }

    var body: some View {
        HStack(spacing: 0) {
            if presentation == .split {
                SubagentResizeHandle(
                    width: $width,
                    minimum: SubagentSplitMetrics.minWidth,
                    maximum: maxWidth,
                    onReset: onResetWidth
                )
            }
            VStack(spacing: 0) {
                header
                PanelRule()
                transcriptBody
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.bg)
        }
        .environment(\.conversationProjectId, session.projectId)
        .onAppear {
            subscriptions.observe(workbench.store.loadingSubagent) { loadingSubagent = $0 }
            subscriptions.observe(workbench.store.subagentError) { subagentError = $0 }
            pages.follow(stack.map(\.id), presenter: workbench.presenter)
        }
        .onChange(of: stack.map(\.id)) { _, ids in
            pages.follow(ids, presenter: workbench.presenter)
        }
        .onChange(of: target?.id) { _, _ in
            workbench.store.clearSubagentError()
        }
        .onDisappear {
            subscriptions.cancelAll()
            pages.follow([], presenter: nil)
        }
    }

    // MARK: Header

    @ViewBuilder
    private var header: some View {
        if presentation == .split {
            splitHeader
        } else {
            pageHeader
        }
    }

    private var splitHeader: some View {
        HStack(spacing: Space.xs) {
            if parentTarget != nil {
                Button { popOne() } label: { Image(icon: "chevron.left") }
                    .buttonStyle(IconButtonStyle())
                    .tip("返回上一级子 Agent")
                    .accessibilityLabel("返回上一级子 Agent")
            }
            subagentSwitcher(showStatusLead: true)
            Spacer(minLength: Space.xs)
            durationView
            Button(action: onTogglePresentation) {
                Image(icon: "arrow.up.left.and.arrow.down.right")
            }
            .buttonStyle(IconButtonStyle())
            .tip("整页显示")
            .accessibilityLabel("整页显示")
            Button { stack = [] } label: {
                Image(icon: "xmark")
            }
            .buttonStyle(IconButtonStyle())
            .tip("关闭")
            .accessibilityLabel("关闭")
        }
        .padding(.horizontal, Space.sm)
        .frame(height: headerHeight)
    }

    private var pageHeader: some View {
        HStack(spacing: Space.xs) {
            Button { popOne() } label: { Image(icon: "chevron.left") }
                .buttonStyle(IconButtonStyle())
                .tip(parentTarget != nil ? "返回上一级子 Agent" : "返回主会话")
                .accessibilityLabel(parentTarget != nil ? "返回上一级子 Agent" : "返回主会话")

            Button { stack = [] } label: {
                Text(verbatim: session.shownTitle)
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .buttonStyle(.plain)
            .frame(maxWidth: 180, alignment: .leading)

            if stack.count > 2 {
                breadcrumbChevron
                Text(verbatim: "…")
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg4)
            }

            if let parentTitle {
                breadcrumbChevron
                Button { popOne() } label: {
                    Text(verbatim: parentTitle)
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .buttonStyle(.plain)
                .frame(maxWidth: 160, alignment: .leading)
            }

            breadcrumbChevron
            subagentSwitcher(showStatusLead: false)

            Spacer(minLength: Space.sm)

            HStack(spacing: Space.sm) {
                if let roleLabel {
                    Text(verbatim: roleLabel)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                }
                if let modelLabel {
                    Text(verbatim: modelLabel)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                }
                durationView
                HStack(spacing: Space.xs) {
                    statusGlyph
                    Text(statusLabel)
                        .font(RiffetFont.caption)
                        .foregroundStyle(statusColor)
                }
            }

            if canSplit {
                Button(action: onTogglePresentation) {
                    Image(icon: "square.split.2x1")
                }
                .buttonStyle(IconButtonStyle())
                .tip("并排显示")
                .accessibilityLabel("并排显示")
            }

            if workbench.interaction != nil {
                Button { stack = [] } label: {
                    HStack(spacing: Space.xs) {
                        Circle()
                            .fill(palette.warning)
                            .frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                        Text("等待确认")
                            .foregroundStyle(palette.warning)
                    }
                }
                .buttonStyle(ChipButtonStyle())
                .tip("返回主会话")
            }
        }
        .padding(.horizontal, Space.md)
        .frame(height: headerHeight)
    }

    private var breadcrumbChevron: some View {
        Image(icon: "chevron.right")
            .font(RiffetFont.footnote)
            .foregroundStyle(palette.fg4)
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var statusGlyph: some View {
        if activePage?.loaded == true && activePage?.running == true {
            Spinner(size: .mini)
        } else {
            Circle()
                .fill(statusColor)
                .frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private func subagentSwitcher(showStatusLead: Bool) -> some View {
        let entries = switchableEntries
        let currentId = target?.id
        if entries.count >= 2 {
            SubagentSwitcherMenu(
                entries: entries,
                currentId: currentId,
                title: activeTitle,
                showStatusLead: showStatusLead,
                statusGlyph: { statusGlyph },
                statusLabel: statusLabel,
                onSelect: { entry in
                    stack = [SubagentTarget(id: entry.toolCallId, title: entry.name)]
                }
            )
        } else {
            HStack(spacing: Space.sm) {
                if showStatusLead { statusGlyph }
                Text(verbatim: activeTitle)
                    .font(RiffetFont.barTitle)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.horizontal, Space.xs)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(activeTitle)，\(statusLabel)")
        }
    }

    @ViewBuilder
    private var durationView: some View {
        if let started = activePage?.transcript?.startedAt.flatMap(ServerTime.date) {
            if activePage?.running == true {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let ms = max(0, Int64(context.date.timeIntervalSince(started) * 1000))
                    if ms >= 1000 {
                        Text(verbatim: formatDurationMs(millis: ms))
                            .font(RiffetFont.caption.monospacedDigit())
                            .foregroundStyle(palette.fg3)
                    }
                }
            } else if let ended = activePage?.transcript?.endedAt.flatMap(ServerTime.date) {
                let ms = max(0, Int64(ended.timeIntervalSince(started) * 1000))
                if ms >= 1000 {
                    Text(verbatim: formatDurationMs(millis: ms))
                        .font(RiffetFont.caption.monospacedDigit())
                        .foregroundStyle(palette.fg3)
                }
            }
        }
    }

    // MARK: Body

    @ViewBuilder
    private var transcriptBody: some View {
        VStack(spacing: 0) {
            if let target, let page = activePage, page.loaded {
                if page.hasBefore {
                    HStack {
                        Spacer()
                        olderRecordButton(toolCallId: target.id)
                        Spacer()
                    }
                    .padding(.vertical, Space.sm)
                }
                SubagentTranscriptPane(
                    workbench: workbench,
                    pages: pages,
                    toolCallId: target.id,
                    projectId: session.projectId,
                    running: page.running,
                    openNested: { id, title in openNested(id: id, title: title) }
                )
                .id(target.id)
            } else if let target, let error = activePage?.error {
                VStack(spacing: Space.sm) {
                    Image(icon: "exclamationmark.triangle")
                        .font(RiffetFont.dialogTitle)
                        .foregroundStyle(palette.fg4)
                    Text("无法加载子 Agent 执行记录")
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg3)
                    Text(verbatim: error)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg4)
                        .lineLimit(3)
                        .multilineTextAlignment(.center)
                    Button("重试") {
                        pages.reopen(target.id, stack: stack.map(\.id), presenter: workbench.presenter)
                    }
                    .buttonStyle(ChipButtonStyle())
                }
                .padding(.horizontal, Space.lg)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: Space.sm) {
                    Spinner(size: .mini)
                    Text("正在同步子 Agent 执行记录…")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func olderRecordButton(toolCallId: String) -> some View {
        if loadingSubagent == toolCallId {
            HStack(spacing: Space.xs) {
                Spinner(size: .mini)
                Text("加载更早的执行记录…")
            }
            .font(RiffetFont.caption)
            .foregroundStyle(palette.fg3)
        } else if let subagentError {
            HStack(spacing: Space.sm) {
                Text("加载失败")
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .tip(subagentError)
                Button("重试") {
                    workbench.store.clearSubagentError()
                    workbench.store.loadOlderSubagent(toolCallId: toolCallId)
                }
                .buttonStyle(ChipButtonStyle())
            }
        } else {
            Button("加载更早的执行记录") {
                workbench.store.loadOlderSubagent(toolCallId: toolCallId)
            }
            .buttonStyle(ChipButtonStyle())
        }
    }

    private func title(for level: Int) -> String {
        guard stack.indices.contains(level) else { return String(localized: "子 Agent") }
        let target = stack[level]
        return pages.page(target.id)?.info?.title ?? target.title
    }

    private func popOne() {
        if stack.count > 1 { stack.removeLast() } else { stack = [] }
    }

    private func openNested(id: String, title: String) {
        if stack.last?.id != id {
            stack = Array((stack + [SubagentTarget(id: id, title: title)]).suffix(8))
        }
    }
}

/// Title-style `DrawnMenu` switcher among the conversation's subagents (newest first).
private struct SubagentSwitcherMenu<Lead: View>: View {
    let entries: [SubagentEntry]
    let currentId: String?
    let title: String
    let showStatusLead: Bool
    @ViewBuilder let statusGlyph: () -> Lead
    let statusLabel: String
    let onSelect: (SubagentEntry) -> Void

    @Environment(\.palette) private var palette
    @State private var anchor = MenuAnchor()
    @State private var hovering = false

    var body: some View {
        Button { openMenu() } label: {
            HStack(spacing: Space.xs) {
                if showStatusLead { statusGlyph() }
                Text(verbatim: title)
                    .font(RiffetFont.barTitle)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Image(icon: "chevron.down")
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.fg4)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, Space.sm)
            .padding(.vertical, Space.xs)
            .background(
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .fill(hovering ? palette.bgHover : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .background(MenuAnchorView(anchor: anchor))
        .tip("切换子 Agent")
        .accessibilityLabel("\(title)，\(statusLabel)")
    }

    private func openMenu() {
        let menuEntries: [NativeMenuEntry] = entries.map { entry in
            let symbol: String = switch entry.state {
            case .running: "circle.dotted.circle"
            case .failed: "exclamationmark.circle"
            case .done: "checkmark.circle"
            default: "circle"
            }
            let subtitle: String? = switch entry.state {
            case .running: String(localized: "运行中")
            case .failed: String(localized: "失败")
            default: entry.detail
            }
            return .item(entry.name, subtitle: subtitle, symbol: symbol, checked: entry.toolCallId == currentId) {
                onSelect(entry)
            }
        }
        anchor.popUp(entries: menuEntries)
    }
}

/// Leading vertical resize handle for the subagent split column; double-click resets to the default width.
private struct SubagentResizeHandle: View {
    @Binding var width: Double
    let minimum: Double
    let maximum: () -> Double
    let onReset: () -> Void

    @Environment(\.palette) private var palette
    @State private var start: Double?
    @State private var hovering = false

    var body: some View {
        Rectangle()
            .fill(hovering || start != nil ? palette.lineStrong : palette.line)
            .frame(width: 1)
            .overlay(
                Color.clear
                    .frame(width: Space.sm)
                    .contentShape(Rectangle())
                    .pointerStyle(.columnResize)
            )
            .onHover { hovering = $0 }
            .onTapGesture(count: 2) { onReset() }
            .gesture(
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .onChanged { value in
                        let upper = max(minimum, maximum())
                        let origin = start ?? min(max(width, minimum), upper)
                        start = origin
                        width = min(max(origin - value.translation.width, minimum), upper)
                    }
                    .onEnded { _ in start = nil }
            )
            .accessibilityElement()
            .accessibilityLabel("调整子 Agent 宽度")
            .accessibilityAdjustableAction { direction in
                let upper = max(minimum, maximum())
                width = min(max(width + (direction == .increment ? 20 : -20), minimum), upper)
            }
    }
}

/// The open levels of a subagent view, each the shared presenter's page of its child's lane
/// (`TimelinePresenter.subagent`, as on iPhone and Android). A lane streams while its level is open.
@MainActor
@Observable
final class SubagentPages {
    private var pages: [String: SubagentPresentation] = [:]
    @ObservationIgnored private var tasks: [String: Task<Void, Never>] = [:]

    func page(_ toolCallId: String) -> SubagentPresentation? { pages[toolCallId] }

    /// Follows the levels in [stack] and stops the rest. A nested child is spawned in the level
    /// below it, so that level's rows are its parent transcript; the first level reads the conversation's.
    func follow(_ stack: [String], presenter: TimelinePresenter?) {
        for id in Array(tasks.keys) where !stack.contains(id) {
            tasks.removeValue(forKey: id)?.cancel()
            pages.removeValue(forKey: id)
        }
        guard let presenter else { return }
        for (level, id) in stack.enumerated() where tasks[id] == nil {
            let parent: [any TimelineItem]? = level == 0 ? nil : pages[stack[level - 1]]?.items
            tasks[id] = Task { @MainActor [weak self] in
                for await next in presenter.subagent(toolCallId: id, parent: parent) {
                    if Task.isCancelled { return }
                    self?.pages[id] = next
                }
            }
        }
    }

    /// Opens [toolCallId]'s lane again after its stream failed.
    func reopen(_ toolCallId: String, stack: [String], presenter: TimelinePresenter?) {
        tasks.removeValue(forKey: toolCallId)?.cancel()
        pages.removeValue(forKey: toolCallId)
        follow(stack, presenter: presenter)
    }
}

/// One subagent's transcript in the same AppKit list as the conversation; its lane is grouped by the
/// shared presenter, and completed tool work starts open.
private struct SubagentTranscriptPane: View {
    let workbench: Workbench
    let pages: SubagentPages
    let toolCallId: String
    let projectId: String
    let running: Bool
    let openNested: (String, String) -> Void
    @State private var scroll = TranscriptScrollState()
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            SubagentTranscriptHost(
                workbench: workbench,
                pages: pages,
                toolCallId: toolCallId,
                projectId: projectId,
                scroll: scroll,
                openNested: openNested
            )
            .overlay {
                if !scroll.loaded {
                    Spinner(size: .small)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if !scroll.hasRows {
                    VStack(spacing: Space.md) {
                        Image(icon: "sparkle.magnifyingglass")
                            .font(RiffetFont.dialogTitle)
                            .foregroundStyle(palette.fg4)
                        Text(running ? "子 Agent 正在启动…" : "这个子 Agent 暂时没有执行记录。")
                            .font(RiffetFont.label)
                            .foregroundStyle(palette.fg3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(palette.bg)
                }
            }
        }
    }
}

private struct SubagentTranscriptHost: NSViewControllerRepresentable {
    let workbench: Workbench
    let pages: SubagentPages
    let toolCallId: String
    let projectId: String
    let scroll: TranscriptScrollState
    let openNested: (String, String) -> Void

    func makeNSViewController(context: Context) -> TranscriptController {
        let workbench = workbench, pages = pages, toolCallId = toolCallId, projectId = projectId
        let controller = TranscriptController(
            ui: TranscriptUIStore(completedProcessesOpen: true),
            scrollState: scroll,
            feed: { Self.feed(workbench, pages: pages, toolCallId: toolCallId, projectId: projectId) }
        )
        controller.showsChrome = false
        controller.actions = TranscriptActions(openSubagent: openNested, openFile: { path, line in
            FileOpener.activate(path: path, line: line, projectId: projectId, workbench: workbench)
        }, fileMenu: { path in
            FileOpener.menuItems(path: path, projectId: projectId, workbench: workbench)
        }, resolveFile: { path in
            let items = pages.page(toolCallId)?.items ?? []
            return FileMentionsKt.resolveFileMention(
                path: path,
                files: FileMentionsKt.conversationFiles(items: items, root: workbench.project(projectId)?.cwd)
            )
        })
        return controller
    }

    func updateNSViewController(_ controller: TranscriptController, context: Context) {
        controller.actions.openSubagent = openNested
    }

    @MainActor
    static func feed(_ workbench: Workbench, pages: SubagentPages, toolCallId: String, projectId: String) -> TranscriptFeed? {
        guard let page = pages.page(toolCallId), page.loaded else { return nil }
        let compactionShowsProgress = page.running && page.grouping.items.contains { item in
            guard let activity = item as? TimelineItemActivity else { return false }
            return activity.activity.kind == .compaction && activity.activity.status.active
        }
        let working: WorkingSpec? = page.running && !page.items.isEmpty && !compactionShowsProgress
            ? WorkingSpec(
                step: SessionActivityKt.currentStep(timeline: page.items),
                since: (page.transcript?.startedAt).flatMap { ServerTime.date($0) },
                speed: nil
            )
            : nil
        return TranscriptFeed(
            sessionId: toolCallId,
            identity: page,
            rows: {
                let prompted = page.items.contains { $0.event.base.type == "user_message_chunk" }
                return TranscriptRows(
                    rows: page.grouping.rows,
                    flags: prompted ? ["userPrompt"] : [],
                    heldFooter: TimelineRowsKt.heldFooterRow(rows: page.grouping.rows)
                )
            },
            older: nil,
            working: working,
            suppressesHeldFooter: compactionShowsProgress,
            sessionWorking: page.running,
            root: workbench.project(projectId)?.cwd,
            projectId: projectId,
            emptyText: false
        )
    }
}
