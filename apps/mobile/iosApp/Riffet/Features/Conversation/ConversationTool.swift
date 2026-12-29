import SwiftUI
import RiffetKit

private struct ConversationReturnToMainKey: EnvironmentKey { static let defaultValue: (() -> Void)? = nil }
extension EnvironmentValues {
    var conversationReturnToMain: (() -> Void)? {
        get { self[ConversationReturnToMainKey.self] }
        set { self[ConversationReturnToMainKey.self] = newValue }
    }
}

struct ConversationSubagentRoute {
    let sessionID: String
    let projectID: String
    let toolCallID: String
    let title: String
    var parentItems: [any TimelineItem]?

    func page(workbench: Workbench) -> ConversationSubagentPage {
        ConversationSubagentPage(workbench: workbench, sessionID: sessionID, projectID: projectID,
                                 toolCallID: toolCallID, title: title, parentItems: parentItems)
    }
}

extension EnvironmentValues {
    @Entry var transcriptToolLaneID: String? = nil
    @Entry var openInlineSubagent: ((ConversationSubagentRoute) -> Void)? = nil
}

struct ConversationTool: View {
    let item: TimelineItemTool
    let workbench: Workbench
    let projectID: String
    let active: Bool
    var parentItems: [any TimelineItem]? = nil
    /// False when `ConversationRenderPlan` emits a separate `.toolDetail` entry below this header.
    var inlineDetail: Bool = true
    @State private var expanded: Bool?
    @Environment(\.palette) private var palette
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.openInlineSubagent) private var openInlineSubagent
    @Environment(\.conversationDisclosureState) private var disclosureState
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight = TranscriptRowMetrics.rowHeight

    private var presentation: ToolPresentation { toolHeaderPresentation(item: item, root: workbench.projectRoot(projectID), stale: !active) }
    private var isExpanded: Bool {
        // Failures stay folded like everything else: bursting open with raw output is what made long turns
        // unreadable. The error is one tap away, preserved per tool.
        get { disclosureState?["tool.\(item.key).expanded"] ?? expanded ?? false }
        nonmutating set {
            if let disclosureState { disclosureState["tool.\(item.key).expanded"] = newValue }
            else { expanded = newValue }
        }
    }

    var body: some View {
        if AgentCallPresentationKt.isAgentCallToolItem(item: item) {
            AgentCallCardView(item: item, workbench: workbench, stale: !active)
        } else {
            let tool = presentation
            VStack(alignment: .leading, spacing: 0) {
                if let activity = currentToolActivity(item: item) {
                    let state = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: 0)
                    toolRow(tool, activity: activity, activityState: state)
                } else {
                    toolRow(tool, activity: nil, activityState: nil)
                }
                // A screenshot is the point of the call, so a folded row still shows it aligned to the text column.
                if !tool.images.isEmpty && !isExpanded {
                    VStack(alignment: .leading, spacing: TranscriptRowMetrics.blockGap) {
                        ForEach(Array(tool.images.enumerated()), id: \.offset) { _, image in
                            ConversationToolImage(
                                image: image,
                                workbench: workbench,
                                projectID: projectID,
                                sessionID: item.event.sessionId,
                                maxHeight: TranscriptRowMetrics.foldedImageMaxHeight
                            )
                        }
                    }
                    .padding(.top, TranscriptRowMetrics.detailTopPad + 2)
                    .padding(.leading, TranscriptRowMetrics.imageIndent)
                    .padding(.bottom, TranscriptRowMetrics.detailBottomPad)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .multilineTextAlignment(.leading)
        }
    }

    /// Something to open: details, or a background task's state.
    private func opens(_ tool: ToolPresentation) -> Bool {
        tool.hasDetails || currentToolActivity(item: item)?.kind == .backgroundTask
    }

    @ViewBuilder
    private func toolRow(_ tool: ToolPresentation, activity: NativeActivity?, activityState: ActivityView?) -> some View {
        let stopping = tool.running && activityState?.stopping == true
        let canStop = activityState?.canStop == true
        let outcome: Bool? = if let activity, activity.kind == .backgroundTask {
            conversationBackgroundOutcome(activity) == false ? false : nil
        } else if tool.dangling {
            false
        } else {
            nil
        }

        if tool.opensSubagent {
            let agentRow = ToolRowPresentation(
                icon: "agent",
                verb: "Agent",
                prefix: nil,
                primary: tool.title,
                primaryKind: "prose",
                secondary: tool.detail,
                lineRange: nil,
                lineCount: nil,
                extraCommands: nil,
                extraFiles: nil,
                mergeKey: nil,
                mergedSecondary: nil
            )
            let route = ConversationSubagentRoute(
                sessionID: item.event.sessionId,
                projectID: projectID,
                toolCallID: item.subagent?.lane ?? tool.id,
                title: tool.title,
                parentItems: parentItems
            )
            HStack(spacing: 0) {
                if let openInlineSubagent {
                    Button {
                        readAction()
                        openInlineSubagent(route)
                    } label: {
                        ConversationToolRowHeader(
                            row: agentRow,
                            running: tool.running,
                            failed: tool.failed,
                            outcome: outcome,
                            open: false,
                            expandable: true,
                            rotatesChevron: false
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("tool.\(tool.id)")
                } else {
                    NavigationLink {
                        route.page(workbench: workbench)
                    } label: {
                        ConversationToolRowHeader(
                            row: agentRow,
                            running: tool.running,
                            failed: tool.failed,
                            outcome: outcome,
                            open: false,
                            expandable: true,
                            rotatesChevron: false
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("tool.\(tool.id)")
                }
                rowStatus(activity: activity, stopping: stopping, canStop: canStop)
            }
        } else {
            let canOpen = opens(tool)
            TranscriptDisclosure(
                open: canOpen && isExpanded,
                onToggle: { isExpanded.toggle() },
                expandable: canOpen,
                hasBody: inlineDetail && canOpen,
                danger: tool.failed,
                accessibilityID: "tool.\(tool.id)"
            ) {
                TranscriptRunningMark(running: tool.running) {
                    Image(systemName: ConversationToolHeader.symbol(kind: tool.row.icon))
                        .font(.system(size: iconSize))
                        .foregroundStyle(tool.failed ? palette.danger : palette.fg4)
                }
            } title: {
                ConversationToolRowTitle(row: tool.row)
            } inline: {
                ConversationToolMetaBadges(
                    row: tool.row,
                    showDiffStats: tool.showsDiffStats,
                    added: tool.added,
                    removed: tool.removed,
                    files: tool.files,
                    outcome: outcome
                )
            } status: {
                rowStatus(activity: activity, stopping: stopping, canStop: canStop)
            } content: {
                ConversationToolBody(item: item, header: tool, workbench: workbench, projectID: projectID, active: active, hasToolHeader: true)
                    .modifier(ExpandedToolReader(item: item, workbench: workbench, expanded: isExpanded))
            }
        }
    }

    @ViewBuilder
    private func rowStatus(activity: NativeActivity?, stopping: Bool, canStop: Bool) -> some View {
        if stopping || (canStop && activity != nil) {
            HStack(spacing: TranscriptRowMetrics.badgeGap) {
                if stopping {
                    ConversationStoppingLabel()
                }
                if let activity, canStop {
                    ConversationActivityStopButton(workbench: workbench, task: activity)
                }
            }
            .padding(.leading, TranscriptRowMetrics.statusGap)
        }
    }
}

/// Scrolling delays new readers. An admitted detail keeps its full row until it leaves the
/// screen or the visit ends. SessionSync follows changes of the same row's blob.
private struct ExpandedToolReader: ViewModifier {
    let item: TimelineItemTool
    let workbench: Workbench
    var expanded = true
    @Environment(\.transcriptToolLaneID) private var laneID
    @Environment(\.transcriptLoadState) private var loads
    @Environment(\.scenePhase) private var scenePhase

    private struct Visit: Equatable {
        let sessionID: String
        let epoch: Int32
        let laneID: String?
        let key: String
    }

    @State private var admitted: Visit?

    func body(content: Content) -> some View {
        let visit = workbench.transcriptEpoch.map {
            Visit(sessionID: item.event.sessionId, epoch: $0, laneID: laneID, key: item.key)
        }
        let allowed = loads?.allowed ?? true
        let visible = expanded && scenePhase == .active && (loads?.visible ?? true)
        let reader = visible && (allowed || admitted == visit) ? visit : nil
        content
            .task(id: reader) {
                guard !Task.isCancelled else { return }
                guard let reader else { admitted = nil; return }
                let opened = workbench.store.openSession.value
                guard opened.sessionId == reader.sessionID, opened.epoch == reader.epoch else { return }
                admitted = reader
                await workbench.holdExpandedRow(reader.key, laneID: reader.laneID)
            }
            .onDisappear { admitted = nil }
    }
}

/// Separate transcript entry for an expanded tool call or background shell job inside a process block.
struct ConversationToolDetailEntry: View {
    let item: TimelineItemTool
    let workbench: Workbench
    let projectID: String
    let active: Bool
    var mergedIndex: Int? = nil
    @Environment(\.palette) private var palette

    var body: some View {
        if let job = item.job {
            TranscriptNestedDetail(danger: job.status == .failed) {
                ConversationJobDetails(job: job, workbench: workbench, projectID: projectID)
            }
        } else {
            let tool = toolHeaderPresentation(item: item, root: workbench.projectRoot(projectID), stale: !active)
            TranscriptNestedDetail(danger: tool.failed) {
                if let mergedIndex {
                    if mergedIndex > 0 {
                        Rectangle().fill(palette.line).frame(height: 0.5)
                    }
                    Text(verbatim: "#\(mergedIndex + 1)")
                        .riffetFont(.monoSmall)
                        .foregroundStyle(palette.fg4)
                        .lineLimit(1)
                }
                ConversationToolBody(item: item, header: tool, workbench: workbench, projectID: projectID, active: active, hasToolHeader: mergedIndex == nil)
            }
            .modifier(ExpandedToolReader(item: item, workbench: workbench))
        }
    }
}

/// What a call did inside `TranscriptNestedDetail`: command block, path chips, file diff cards, output and images
/// (Android `ToolContents`). Output keeps iOS's clamped fade + full-page viewer to avoid nested vertical scroll capture.
struct ConversationToolDetails: View {
    let item: TimelineItemTool
    let tool: ToolPresentation
    let workbench: Workbench
    let projectID: String
    var hasToolHeader = false
    @Environment(\.palette) private var palette

    var body: some View {
        let blocks = tool.blocks
        let diffs = blocks.compactMap { $0 as? ToolBlockDiff }
        let pathsByName = Dictionary(grouping: diffs.compactMap(\.path)) { splitToolPath(path: $0).name }
        let headerCounts = hasToolHeader && tool.showsDiffStats && diffs.count == 1 ? (tool.added, tool.removed) : nil
        VStack(alignment: .leading, spacing: TranscriptRowMetrics.blockGap) {
            if let activity = currentToolActivity(item: item), activity.kind == .backgroundTask {
                if activity.status.active {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        if let stats = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: Int64(context.date.timeIntervalSince1970 * 1000)).stats {
                            Text(stats).riffetFont(.caption).foregroundStyle(palette.fg3)
                        }
                    }
                } else if let stats = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: 0).stats {
                    Text(stats).riffetFont(.caption).foregroundStyle(palette.fg3)
                }
                if let date = ServerTime.date(activity.endedAt ?? activity.startedAt) {
                    Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale)))
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                }
            }
            if let command = tool.command { shell(command) }
            if !tool.locations.isEmpty {
                ToolChipFlowLayout {
                    ForEach(Array(tool.locations.enumerated()), id: \.offset) { _, location in
                        ToolPathChip(
                            workbench: workbench,
                            projectID: projectID,
                            path: location.path,
                            line: location.line.map { Int($0.int64Value) }
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(Array(blocks.enumerated()), id: \.offset) { blockIndex, block in
                switch onEnum(of: block) {
                case let .text(text):
                    if diffs.isEmpty || tool.failed {
                        output(text.text, index: blockIndex)
                            .accessibilityIdentifier("toolOutput.\(tool.id).\(blockIndex)")
                    }
                case let .questionAnswer(answer):
                    VStack(alignment: .leading, spacing: TranscriptRowMetrics.chipGap) {
                        if let question = answer.question {
                            Text(question).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg3)
                        }
                        if !answer.options.isEmpty {
                            let sep = String(localized: "、", bundle: .riffet)
                            Text(String(localized: "选项：\(answer.options.joined(separator: sep))", bundle: .riffet))
                                .riffetFont(.caption)
                                .foregroundStyle(palette.fg3)
                        }
                        Text(answer.answers.isEmpty ? String(localized: "已跳过", bundle: .riffet) : answer.answers.joined(separator: String(localized: "、", bundle: .riffet)))
                            .riffetFont(.label, weight: .regular)
                            .foregroundStyle(palette.fg)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                case let .diff(diff):
                    let label = diff.path.map { path in
                        let name = splitToolPath(path: path).name
                        return pathsByName[name]?.count == 1 ? name : path
                    }
                    ConversationToolDiff(
                        diff: diff,
                        workbench: workbench,
                        projectID: projectID,
                        stateID: "tool.\(tool.id).block.\(blockIndex).diff",
                        pathLabel: label,
                        headerCounts: headerCounts
                    )
                    .accessibilityIdentifier("toolDiff.\(tool.id).\(blockIndex)")
                case let .terminal(terminal):
                    NavigationLink {
                        TerminalPage(workbench: workbench, projectID: projectID, terminalID: terminal.terminalId)
                    } label: {
                        Label(String(localized: "打开终端输出", bundle: .riffet), systemImage: "terminal")
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg3)
                    }
                case let .image(image):
                    ConversationToolImage(
                        image: image.image,
                        workbench: workbench,
                        projectID: projectID,
                        sessionID: item.event.sessionId,
                        maxHeight: TranscriptRowMetrics.openImageMaxHeight
                    )
                }
            }
            if tool.truncated {
                Text(String(localized: "输出已截断", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3)
            } else if !tool.hasDetails && currentToolActivity(item: item)?.kind != .backgroundTask {
                Text(String(localized: "没有更多详情", bundle: .riffet))
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// `$` and the command inside its own rounded code surface, with a copy button.
    private func shell(_ command: String) -> some View {
        let lines = command.components(separatedBy: "\n").enumerated().map { index, line in
            ToolMonoLine(gutter: index == 0 ? "$" : "", gap: 1, hang: 0, text: line, color: palette.uiColor(\.fg))
        }
        return ToolMonoText(
            lines: lines,
            key: command,
            insets: UIEdgeInsets(top: TranscriptRowMetrics.codeBlockPadV, left: TranscriptRowMetrics.codeBlockPadH, bottom: TranscriptRowMetrics.codeBlockPadV, right: RiffetMetrics.hitTarget)
        )
        .overlay(alignment: .topTrailing) {
            RiffetCopyButton(text: command, label: String(localized: "复制命令", bundle: .riffet), height: TranscriptRowMetrics.rowHeight)
        }
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
        .accessibilityIdentifier("toolCommand.\(tool.id)")
    }

    /// Output inside its own rounded code surface: first lines shown with fade + full-page link when longer.
    private func output(_ text: String, index: Int) -> some View {
        let (lines, total) = ToolMono.lines(text, limit: 64)
        return ToolClampLayout(cap: RiffetTranscript.outputLines * ToolMono.lineHeight() + TranscriptRowMetrics.codeBlockPadV * 2, gap: RiffetTranscript.listItemGap) {
            ToolMonoText(
                lines: ToolMono.outputLines(lines, palette: palette),
                key: text.hashValue,
                insets: UIEdgeInsets(top: TranscriptRowMetrics.codeBlockPadV, left: TranscriptRowMetrics.codeBlockPadH, bottom: TranscriptRowMetrics.codeBlockPadV, right: TranscriptRowMetrics.codeBlockPadH)
            )
            NavigationLink {
                ToolOutputPage(title: tool.title, text: text)
            } label: {
                HStack(spacing: TranscriptRowMetrics.chevronGap) {
                    Text(String(localized: "全部 \(total) 行", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg2)
                    TranscriptChevron(open: false)
                }
                .frame(minHeight: TranscriptRowMetrics.rowHeight)
                .padding(.horizontal, TranscriptRowMetrics.codeBlockPadH)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
    }
}

/// A file a call touched: kept for any non-chip links.
struct ToolPathLink: View {
    let workbench: Workbench
    let projectID: String
    let path: String
    var line: Int? = nil
    @Environment(\.palette) private var palette
    var body: some View {
        NavigationLink { ConversationFilePage(workbench: workbench, projectID: projectID, path: path, targetLine: line) } label: {
            Text(verbatim: path + (line.map { ":\($0)" } ?? ""))
                .riffetFont(.monoSmall).foregroundStyle(palette.fg2)
                .underline(color: palette.fg4)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
        }.buttonStyle(.plain)
    }
}

private struct ConversationToolImage: View {
    let image: ToolImage
    let workbench: Workbench
    let projectID: String
    let sessionID: String
    var maxHeight: CGFloat = TranscriptRowMetrics.openImageMaxHeight
    @Environment(\.palette) private var palette
    private var source: String? {
        if let snapshot = image.snapshotPath(sessionId: sessionID) {
            return workbench.resources.serverURL(for: snapshot)?.absoluteString
        }
        return image.path ?? image.dataUrl
    }
    var body: some View {
        if let source {
            ConversationImage(
                workbench: workbench,
                projectID: projectID,
                source: source,
                label: image.caption,
                pixelSize: conversationPixelSize(image.width?.doubleValue, image.height?.doubleValue),
                alignment: .leading,
                maxHeight: maxHeight
            )
        } else if image.omitted {
            Label(image.placeholder, systemImage: "photo").riffetFont(.caption).foregroundStyle(palette.fg3)
        }
    }
}

/// Adjacent tool calls sharing the same `mergeKey`, collapsed into one `×N` row (Android `MergedToolRow`).
struct ConversationMergedTool: View {
    let group: ToolRunGroupEntryMerged
    @State private var expanded = false
    @Environment(\.palette) private var palette
    @Environment(\.conversationDisclosureState) private var disclosureState
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    private var isExpanded: Bool {
        get { disclosureState?["merged.\(group.key).expanded"] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState["merged.\(group.key).expanded"] = newValue }
            else { expanded = newValue }
        }
    }

    var body: some View {
        let secondary = group.presentation.mergedSecondary ?? group.presentation.secondary
        TranscriptDisclosure(
            open: isExpanded,
            onToggle: { isExpanded.toggle() },
            hasBody: false,
            danger: group.failed,
            accessibilityID: "mergedTool.\(group.key)"
        ) {
            TranscriptRunningMark(running: group.running) {
                Image(systemName: ConversationToolHeader.symbol(kind: group.presentation.icon))
                    .font(.system(size: iconSize))
                    .foregroundStyle(group.failed ? palette.danger : palette.fg4)
            }
        } title: {
            ConversationToolRowTitle(row: group.presentation, secondaryOverride: secondary)
        } inline: {
            ConversationToolMetaBadges(
                row: group.presentation,
                mergedCount: group.items.count,
                showDiffStats: group.showsDiffStats,
                added: group.added,
                removed: group.removed,
                files: group.files
            )
        } status: {
            EmptyView()
        } content: {
            EmptyView()
        }
    }
}

/// One transcript's presentations for every call its plan reaches. Each pass of the plan asks for all calls in
/// the open runs, in order; a bounded LRU smaller than that (the cache above keeps 96) misses on every pass and
/// rebuilt the whole turn on each update (ios-performance.md §2.4). Owned by the page that builds the plan, like
/// its row cache: an entry stays while the last pass reached it and is let go with the page.
@MainActor
final class ConversationToolPresentationMemo {
    private struct Key: Hashable { let item: ObjectIdentifier; let stale: Bool }
    private struct Kept { let item: TimelineItemTool; let value: ToolPresentation } // `item` keeps the identity valid.
    private var kept: [Key: Kept] = [:]
    private var reached: Set<Key> = []
    struct Run {
        let members: [any TimelineItem]
        let stale: Bool
        let summary: ToolRunSummary
        let groups: [any ToolRunGroupEntry]?
    }
    private var runs: [String: Run] = [:]
    private var previousRuns: [String: Run] = [:]
    private var context = ""

    func begin(root: String?) {
        let context = "\(root ?? "")|\(AppLocalization.shared.language)"
        // Native headers also consult this memo after entries() returns. Trim only once
        // both passes have finished, keeping standalone headers warm between updates.
        if context != self.context {
            self.context = context
            kept.removeAll()
            runs.removeAll()
        } else if kept.count > reached.count {
            kept = kept.filter { reached.contains($0.key) }
        }
        reached.removeAll(keepingCapacity: true)
        previousRuns = runs
        runs = [:]
    }

    func end() { previousRuns.removeAll() }

    /// A new answer chunk leaves earlier runs intact. Reuse their KMP summary and groups
    /// together, as long as the run has exactly the same immutable members in order.
    func run(_ key: String, members: [any TimelineItem], root: String?, stale: Bool, open: Bool) -> Run {
        if let prior = previousRuns[key], prior.stale == stale, !open || prior.groups != nil,
           prior.members.count == members.count,
           members.indices.allSatisfy({ (members[$0] as AnyObject) === (prior.members[$0] as AnyObject) }) {
            for item in members where item is TimelineItemTool {
                reached.insert(Key(item: ObjectIdentifier(item as AnyObject), stale: stale))
            }
            runs[key] = prior
            return prior
        }
        let tools = members.compactMap { $0 as? TimelineItemTool }
        let presentations = tools.map { value(item: $0, root: root, stale: stale) }
        let summary = toolRunSummary(items: tools, root: root, stale: stale, presentations: presentations)
        var groups: [any ToolRunGroupEntry]?
        if open {
            let byKey = Dictionary(zip(tools, presentations).map { ($0.key, $1) }, uniquingKeysWith: { first, _ in first })
            groups = groupAdjacentToolRunEntries(entries: members, root: root, stale: stale, presentationsByKey: byKey)
        }
        let run = Run(members: members, stale: stale, summary: summary, groups: groups)
        runs[key] = run
        return run
    }

    func value(item: TimelineItemTool, root: String?, stale: Bool) -> ToolPresentation {
        let key = Key(item: ObjectIdentifier(item), stale: stale)
        reached.insert(key)
        if let hit = kept[key] { return hit.value }
        let value = toolHeaderPresentation(item: item, root: root, stale: stale)
        kept[key] = Kept(item: item, value: value)
        return value
    }
}

/// Shared 4-slot tool row title (Android `ToolRowHeaderContent`):
/// fixed-width monospace verb (`minWidth: 48pt`, Medium, `fg3`) + left-dark primary (`fg2`) + muted secondary (`fg4`).
struct ConversationToolRowTitle: View {
    let row: ToolRowPresentation
    var secondaryOverride: String? = nil
    @Environment(\.palette) private var palette
    @ScaledMetric(relativeTo: .footnote) private var verbMinWidth = TranscriptRowMetrics.verbMinWidth
    @ScaledMetric(relativeTo: .footnote) private var codeSize = RiffetText.monoSmall.baseSize
    @ScaledMetric(relativeTo: .subheadline) private var proseSize = RiffetText.rowDetail.baseSize

    var body: some View {
        HStack(spacing: TranscriptRowMetrics.verbGap) {
            Text(verbatim: row.verb)
                .riffetFont(.monoSmall, weight: .medium)
                .foregroundStyle(palette.fg3)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .frame(minWidth: verbMinWidth, alignment: .leading)
            objectText
                .lineLimit(1)
                .truncationMode(.tail)
        }
    }

    private var codeFont: Font { RiffetMono.font(size: codeSize) }
    private var proseFont: Font { RiffetSans.font(size: proseSize) }

    private var objectText: Text {
        var result = Text(verbatim: "")
        if let prefix = row.prefix, !prefix.isEmpty {
            result = result + Text(verbatim: prefix + " ").font(codeFont).foregroundColor(palette.fg4)
        }
        switch row.primaryKind {
        case "path":
            result = result + Text(verbatim: splitToolPath(path: row.primary).name).font(codeFont).foregroundColor(palette.fg2)
        case "prose":
            result = result + Text(verbatim: row.primary).font(proseFont).foregroundColor(palette.fg2)
        default:
            result = result + Text(verbatim: row.primary).font(codeFont).foregroundColor(palette.fg2)
        }
        if let secondary = secondaryOverride ?? row.secondary, !secondary.isEmpty {
            result = result + Text(verbatim: "  " + secondary).font(codeFont).foregroundColor(palette.fg4)
        }
        return result
    }
}

/// Inline metadata badges after the tool object and ahead of the chevron (Android `ToolMetaBadges`).
struct ConversationToolMetaBadges: View {
    let row: ToolRowPresentation
    var mergedCount: Int = 1
    var showDiffStats: Bool = false
    var added: Int32 = 0
    var removed: Int32 = 0
    var files: Int32 = 0
    /// `true` = 失败 (danger), `false` = 未完成 (muted), `nil` = none.
    var outcome: Bool? = nil
    @Environment(\.palette) private var palette

    private var isMerged: Bool { mergedCount > 1 }
    private var extraFiles: Int { row.extraFiles?.intValue ?? 0 }
    private var extraCommands: Int { row.extraCommands?.intValue ?? 0 }
    private var hasAny: Bool {
        (!isMerged && (row.lineRange != nil || row.lineCount != nil)) ||
            extraFiles > 0 ||
            extraCommands > 0 ||
            isMerged ||
            outcome != nil ||
            (showDiffStats && (added > 0 || removed > 0 || (files > 1 && row.extraFiles == nil)))
    }

    var body: some View {
        if hasAny {
            HStack(spacing: TranscriptRowMetrics.badgeGap) {
                if !isMerged {
                    if let range = row.lineRange {
                        Text(verbatim: range).riffetFont(.monoSmall).foregroundStyle(palette.fg4).lineLimit(1)
                    }
                    if let count = row.lineCount {
                        Text(String(localized: "\(count.intValue) 行", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg4).lineLimit(1)
                    }
                }
                if extraFiles > 0 {
                    Text(verbatim: "+\(extraFiles)").riffetFont(.monoSmall).foregroundStyle(palette.fg4).lineLimit(1)
                }
                if extraCommands > 0 {
                    Text(verbatim: "+\(extraCommands)").riffetFont(.monoSmall).foregroundStyle(palette.fg4).lineLimit(1)
                }
                if isMerged {
                    Text(verbatim: "×\(mergedCount)").riffetFont(.monoSmall, weight: .medium).foregroundStyle(palette.fg3).lineLimit(1)
                }
                if showDiffStats {
                    if files > 1 && row.extraFiles == nil {
                        Text(String(localized: "\(Int(files)) 个文件", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                    }
                    if added > 0 {
                        Text(verbatim: "+\(added)").riffetFont(.monoSmall).foregroundStyle(palette.success).lineLimit(1)
                    }
                    if removed > 0 {
                        Text(verbatim: "−\(removed)").riffetFont(.monoSmall).foregroundStyle(palette.danger).lineLimit(1)
                    }
                }
                if let outcome {
                    TranscriptRowOutcome(failed: outcome)
                }
            }
            .padding(.leading, TranscriptRowMetrics.metaGap)
        }
    }
}

/// Unified 4-slot tool row header matching UIKit `TranscriptSingleLineNativeCell` and Android `ToolRow.kt` pixel-for-pixel.
struct ConversationToolRowHeader: View {
    let row: ToolRowPresentation
    var secondaryOverride: String? = nil
    var running: Bool = false
    var failed: Bool = false
    var mergedCount: Int = 1
    var showsDiffStats: Bool = false
    var added: Int32 = 0
    var removed: Int32 = 0
    var files: Int32 = 0
    var outcome: Bool? = nil
    var open: Bool = false
    var expandable: Bool = true
    var rotatesChevron: Bool = true
    @Environment(\.palette) private var palette
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight = TranscriptRowMetrics.rowHeight

    var body: some View {
        HStack(spacing: 0) {
            TranscriptRunningMark(running: running) {
                Image(systemName: ConversationToolHeader.symbol(kind: row.icon))
                    .font(.system(size: iconSize))
                    .foregroundStyle(failed ? palette.danger : palette.fg4)
            }
            .frame(width: TranscriptRowMetrics.iconSlot, height: rowHeight, alignment: .center)
            Spacer().frame(width: TranscriptRowMetrics.iconGap)
            ConversationToolRowTitle(row: row, secondaryOverride: secondaryOverride)
                .layoutPriority(0)
            ConversationToolMetaBadges(
                row: row,
                mergedCount: mergedCount,
                showDiffStats: showsDiffStats,
                added: added,
                removed: removed,
                files: files,
                outcome: outcome
            )
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(1)
            if expandable {
                TranscriptChevron(open: rotatesChevron && open)
                    .padding(.leading, TranscriptRowMetrics.chevronGap)
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: rowHeight)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// Shared SF Symbol mapping for `ToolRowPresentation.icon` kinds.
enum ConversationToolHeader {
    static func symbol(kind: String) -> String {
        switch kind {
        case "read": return "doc.text"
        case "edit": return "square.and.pencil"
        case "delete": return "trash"
        case "move": return "arrow.left.arrow.right"
        case "search": return "magnifyingglass"
        case "execute": return "terminal"
        case "git": return "arrow.triangle.branch"
        case "think": return "brain"
        case "fetch": return "globe"
        case "switch_mode": return "arrow.2.squarepath"
        case "image": return "photo"
        case "agent": return "person.crop.circle"
        case "skill": return "sparkles"
        case "message": return "paperplane"
        case "question": return "questionmark.bubble"
        case "goal": return "target"
        case "plan": return "checklist"
        default: return "wrench.and.screwdriver"
        }
    }
}

/// A subagent's own conversation: the same transcript as the session page — rows, folds,
/// paging, selection — over the child's events, opening on the prompt it was given.
struct ConversationSubagentPage: View {
    let workbench: Workbench
    let sessionID: String
    let projectID: String
    let toolCallID: String
    let title: String
    /// The spawning transcript when it is itself a subagent's; nil reads the open session's live timeline.
    let parentItems: [any TimelineItem]?
    /// The child's projection, info and grouping, computed off the main thread by the shared presenter.
    @State private var page: SubagentPresentation?
    @State private var openEpoch: Int32?
    @State private var retryNumber = 0
    @State private var refresh = ScrollRefreshGate()
    @State private var processExpansion: [String: Bool] = [:]
    @State private var toolPresentations = ConversationToolPresentationMemo()
    @State private var historyPrefetch = TranscriptHistoryPrefetch()
    @State private var followsTail = true
    @State private var scrollRequest: ConversationTranscriptList.Request?
    @State private var disclosureState = ConversationDisclosureState()
    @State private var selection: ConversationSelection?
    @State private var proseActions = TranscriptProseActions()
    @State private var linkTarget: ConversationLinkTarget?
    @Environment(ThemeStore.self) private var themeStore
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.palette) private var palette
    @Environment(\.conversationReturnToMain) private var returnToMain
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    private var laneID: String {
        if toolCallID.hasPrefix("sub:") { return String(toolCallID.dropFirst("sub:".count)) }
        if toolCallID.hasPrefix("subagent-activity:") { return String(toolCallID.dropFirst("subagent-activity:".count)) }
        return toolCallID
    }
    private var ownsLane: Bool {
        let opened = workbench.store.openSession.value
        return opened.sessionId == sessionID && opened.epoch == openEpoch
    }
    private var current: SubagentPresentation? { openEpoch != nil && page?.toolCallId == laneID ? page : nil }
    private var running: Bool { current?.running == true }
    private var items: [any TimelineItem] { current?.items ?? [] }
    private var olderPageKey: String? {
        historyPrefetch.next(firstKey: current?.grouping.rows.first?.key, canLoad: current?.hasBefore == true
            && current?.loadingOlder == false && current?.olderError == nil && current?.error == nil)
    }
    private var subtitle: String {
        guard current?.loaded == true else { return "" }
        return [current?.info?.type, current?.info?.model, running ? String(localized: "运行中", bundle: .riffet) : String(localized: "已结束", bundle: .riffet)].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        Group {
            if !items.isEmpty || current?.loaded == true && current?.error == nil {
                ConversationTranscriptList(
                    rows: rows, request: scrollRequest, followsTail: followsTail && current?.hasAfter != true,
                    accessibilityValue: subtitle, currentApprovalID: nil,
                    topKey: current?.grouping.rows.first?.key,
                    onPosition: { _, atEnd, _, topKey in
                        guard ownsLane else { return }
                        workbench.store.setSubagentReaderAtEnd(toolCallId: laneID, atEnd: atEnd)
                        if historyPrefetch.settledFirstKey != topKey { historyPrefetch.settledFirstKey = topKey }
                    },
                    onBeginDragging: { followsTail = false },
                    onEndDragging: { followsTail = $0 },
                    onScrollInteraction: { refresh.setScrolling($0) },
                    criticalRefreshRevision: current.map {
                        "\($0.criticalRefreshRevision)|\($0.error ?? "")|\($0.olderError ?? "")|\($0.newerError ?? "")|\($0.loadingOlder)|\($0.loadingNewer)"
                    },
                    requestedRefreshRevision: current?.requestedRefreshRevision,
                    proseActions: configuredProseActions,
                    origin: workbench.baseURL,
                    codeTheme: themeStore.codeTheme
                )
                .environment(\.transcriptToolLaneID, laneID)
                .environment(\.conversationDisclosureState, disclosureState)
                .environment(\.conversationSelectText, { selection = ConversationSelection(text: $0) })
            } else if let error = current?.error {
                ContentUnavailableView {
                    Label(String(localized: "会话连接失败", bundle: .riffet), systemImage: "exclamationmark.bubble")
                        .riffetFont(.headline)
                } description: {
                    Text(AppModel.connectionMessage(error)).riffetFont(.caption).foregroundStyle(palette.fg3)
                } actions: {
                    Button(String(localized: "重试", bundle: .riffet), action: retryStream).riffetFont(.label)
                }
            } else {
                ProgressView().tint(palette.accent).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        // Nested children return through the first child's dismissal, reaching the main session in one step.
        .environment(\.conversationReturnToMain, returnToMain ?? { dismiss() })
        .background(palette.bg)
        .navigationTitle(current?.info?.title ?? title).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if workbench.waitingSessionID == sessionID {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("待确认", systemImage: "exclamationmark.circle", action: returnToMain ?? { dismiss() })
                        .accessibilityLabel("主会话有待处理的确认")
                }
            }
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(current?.info?.title ?? title).riffetFont(.label, weight: .semibold).lineLimit(1)
                    if !subtitle.isEmpty {
                        Text(subtitle).riffetFont(.caption).foregroundStyle(running ? palette.accent : palette.fg3).lineLimit(1)
                    }
                }
            }
        }
        .onChange(of: olderPageKey) { _, key in
            guard let key, ownsLane else { return }
            historyPrefetch.didRequest(key)
            workbench.store.loadOlderSubagent(toolCallId: laneID)
        }
        .onChange(of: scenePhase) { _, phase in if phase != .active { refresh.finish() } }
        .onDisappear { refresh.cancel() }
        .sheet(item: $selection) { ConversationSelectionSheet(selection: $0) }
        .modifier(ConversationLinkSheets(target: $linkTarget, workbench: workbench, projectID: projectID))
        .task(id: sessionID) {
            let flow = workbench.store.openSession
            for await _ in flow {
                guard !Task.isCancelled else { return }
                let opened = flow.value
                let epoch = opened.sessionId == sessionID ? opened.epoch : nil
                if openEpoch != epoch { openEpoch = epoch }
            }
        }
        .task(id: "\(sessionID)|\(laneID)|\(openEpoch ?? -1)|\(retryNumber)") {
            guard !Task.isCancelled else { return }
            refresh.cancel()
            historyPrefetch = TranscriptHistoryPrefetch()
            page = nil
            guard let openEpoch, let presenter = workbench.host.presenter else { return }
            for await next in presenter.subagent(toolCallId: laneID, parent: parentItems) {
                if Task.isCancelled { return }
                let opened = workbench.store.openSession.value
                guard opened.sessionId == sessionID, opened.epoch == openEpoch else { return }
                publish(next)
                // Releasing this failed collection lets the next retry open a fresh child stream.
                if next.error != nil { return }
            }
        }
    }

    private func publish(_ next: SubagentPresentation) {
        let previous = current
        let immediate = previous?.loaded != next.loaded || previous?.error != next.error || previous?.running != next.running
            || previous?.criticalRefreshRevision != next.criticalRefreshRevision
            || previous?.loadingOlder != next.loadingOlder || previous?.loadingNewer != next.loadingNewer
            || previous?.olderError != next.olderError || previous?.newerError != next.newerError
        let target = $page
        refresh.submit(immediate: immediate, requestedRevision: next.requestedRefreshRevision) { target.wrappedValue = next }
    }

    private func retryStream() {
        guard ownsLane else { return }
        workbench.store.clearSubagentError(toolCallId: laneID)
        retryNumber += 1
    }

    private var configuredProseActions: TranscriptProseActions {
        proseActions.configure(workbench: workbench, projectID: projectID, linkTarget: $linkTarget, selection: $selection)
        return proseActions
    }

    private var rows: [ConversationTranscriptList.Row] {
        var result: [ConversationTranscriptList.Row] = []
        func append<V: View>(_ id: String, revision: AnyHashable, top: CGFloat, _ content: V) {
            var hasher = Hasher()
            hasher.combine(revision); hasher.combine(colorScheme); hasher.combine(dynamicTypeSize)
            result.append(.init(id: id, revision: hasher.finalize(), content: AnyView(content
                .environment(\.colorScheme, colorScheme).environment(\.dynamicTypeSize, dynamicTypeSize)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.top, top))))
        }
        if let error = current?.error {
            append("meta.connection", revision: error, top: RiffetMetrics.floatingGap, Button(action: retryStream) {
                Label(String(localized: "会话连接失败", bundle: .riffet), systemImage: "arrow.clockwise").riffetFont(.caption)
            }.buttonStyle(.plain).foregroundStyle(palette.danger).frame(maxWidth: .infinity))
        } else if let error = current?.olderError {
            append("meta.history", revision: error, top: 8, Button {
                guard ownsLane else { return }
                workbench.store.clearSubagentError(toolCallId: laneID)
                workbench.store.loadOlderSubagent(toolCallId: laneID)
            } label: { Label(String(localized: "更早的消息加载失败", bundle: .riffet), systemImage: "arrow.clockwise").riffetFont(.caption) }
                .buttonStyle(.plain).foregroundStyle(palette.fg3).frame(maxWidth: .infinity))
        }
        func appendNative(_ id: String, revision: AnyHashable, content: TranscriptNativeRow) {
            var hasher = Hasher()
            hasher.combine(revision); hasher.combine(colorScheme); hasher.combine(dynamicTypeSize); hasher.combine(content.kindTag)
            result.append(.init(id: id, revision: hasher.finalize(), content: AnyView(EmptyView()), native: content))
        }
        let entries = ConversationRenderPlan.entries(rows: current?.grouping.rows ?? [], compactAbove: [], expanded: processExpansion, focusedRow: nil,
                                                     scope: workbench.baseURL.absoluteString + "|subagent:" + laneID, disclosureState: disclosureState,
                                                     root: workbench.projectRoot(projectID), tools: toolPresentations)
        for entry in entries {
            let revision = ConversationRenderPlan.revision(entry, speed: nil, disclosureState: disclosureState)
            if let prose = TranscriptNativeRow.proseContent(entry, speed: nil, highlight: nil) {
                var hasher = Hasher()
                hasher.combine(revision); hasher.combine(colorScheme); hasher.combine(dynamicTypeSize); hasher.combine(themeStore.codeThemeId)
                result.append(.init(id: entry.id, revision: hasher.finalize(), content: AnyView(EmptyView()), prose: prose))
            } else if let native = TranscriptNativeRow.make(
                entry: entry,
                projectID: projectID,
                workbench: workbench,
                disclosureState: disclosureState,
                toolPresentations: toolPresentations,
                toggleProcess: { process, open in followsTail = false; processExpansion[process.key] = !open },
                toggleDisclosure: { key in followsTail = false; disclosureState[key] = !(disclosureState[key] ?? false) },
                selectText: { selection = ConversationSelection(text: $0) }
            ) {
                appendNative(entry.id, revision: revision, content: native)
            } else {
                append(entry.id, revision: revision, top: entry.topSpacing,
                       ConversationEntryView(entry: entry, workbench: workbench, projectID: projectID, parentItems: items) { process, open in
                    followsTail = false; processExpansion[process.key] = !open
                })
            }
        }
        if current?.loaded == true && items.isEmpty {
            append("meta.empty", revision: 0, top: RiffetMetrics.groupInset, ContentUnavailableView {
                Label(String(localized: "还没有子 Agent 输出", bundle: .riffet), systemImage: "person.crop.circle.badge.clock")
                    .riffetFont(.headline)
            })
        }
        if let current, current.hasAfter, current.error == nil {
            append("meta.newerHistory", revision: "\(current.loadingNewer)|\(current.newerError ?? "")",
                   top: RiffetMetrics.floatingGap, newerHistoryActions(current))
        }
        append("transcriptEnd", revision: 0, top: 0, Color.clear.frame(height: 18).accessibilityHidden(true))
        return result
    }

    private func newerHistoryActions(_ current: SubagentPresentation) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: RiffetMetrics.floatingGap) { newerHistoryButtons(current) }
            VStack(spacing: RiffetMetrics.floatingGap) { newerHistoryButtons(current) }
        }.frame(maxWidth: .infinity)
    }

    @ViewBuilder private func newerHistoryButtons(_ current: SubagentPresentation) -> some View {
        if current.loadingNewer {
            ProgressView().tint(palette.accent)
        } else {
            Button {
                guard ownsLane else { return }
                followsTail = false
                workbench.store.setSubagentReaderAtEnd(toolCallId: laneID, atEnd: true)
                if current.newerError != nil { workbench.store.clearSubagentError(toolCallId: laneID) }
                workbench.store.loadNewerSubagent(toolCallId: laneID)
            } label: {
                if current.newerError != nil {
                    Label(String(localized: "更新的消息加载失败", bundle: .riffet), systemImage: "arrow.clockwise")
                } else {
                    Text("加载更新的消息", bundle: .riffet)
                }
            }.buttonStyle(.bordered).riffetFont(.caption).tint(palette.accent)
            Button(String(localized: "回到最新", bundle: .riffet)) {
                guard ownsLane else { return }
                followsTail = true
                scrollRequest = .init(target: nil, anchor: .bottom)
                workbench.store.jumpToLatestSubagent(toolCallId: laneID)
            }.buttonStyle(.bordered).riffetFont(.caption).tint(palette.accent)
        }
    }
}
