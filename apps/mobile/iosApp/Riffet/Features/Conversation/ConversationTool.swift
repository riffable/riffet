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
    @Entry var openInlineSubagent: ((ConversationSubagentRoute) -> Void)? = nil
}

struct ConversationTool: View {
    let item: TimelineItemTool
    let workbench: Workbench
    let projectID: String
    let active: Bool
    var parentItems: [any TimelineItem]? = nil
    @State private var expanded: Bool?
    @Environment(\.palette) private var palette
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.openInlineSubagent) private var openInlineSubagent
    @Environment(\.conversationDisclosureState) private var disclosureState
    private var presentation: ToolPresentation { ConversationToolPresentations.value(item: item, root: workbench.projectRoot(projectID), stale: !active) }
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
        let tool = presentation
        VStack(alignment: .leading, spacing: 6) {
            if let activity = currentToolActivity(item: item) {
                TimelineView(.periodic(from: .now, by: activity.status.active ? 1 : 3600)) { context in
                    let view = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: Int64(context.date.timeIntervalSince1970 * 1000))
                    header(tool, activityState: view)
                }
            } else {
                header(tool)
            }
            // Details sit under the title, past the 16pt icon slot, and fade in as the row opens.
            if !tool.opensSubagent && isExpanded { details(tool).padding(.leading, 24).padding(.bottom, 6).transition(.asymmetric(insertion: .opacity.animation(RiffetMotion.release), removal: .identity)) }
            ForEach(Array(tool.images.enumerated()), id: \.offset) { _, image in
                ConversationToolImage(image: image, workbench: workbench, projectID: projectID, sessionID: item.event.sessionId)
            }
        }.frame(maxWidth: .infinity, alignment: .leading).multilineTextAlignment(.leading)
    }
    private func header(_ tool: ToolPresentation, activityState: ActivityView? = nil) -> some View {
        let activity = currentToolActivity(item: item)
        let stats: String?
        if let activity, activity.kind == .backgroundTask, let activityState {
            stats = ActivityPresentationKt.activityFailed(activity: activity) ? nil : conversationActivityStatus(activity, view: activityState)
        } else {
            stats = activityState?.stats
        }
        return HStack(spacing: 8) {
            if tool.opensSubagent {
                let route = ConversationSubagentRoute(sessionID: item.event.sessionId, projectID: projectID, toolCallID: tool.id,
                                                      title: tool.title, parentItems: parentItems)
                if let openInlineSubagent {
                    Button { openInlineSubagent(route) } label: {
                        ConversationToolHeader(tool: tool, activityStats: stats)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("tool.\(tool.id)")
                } else {
                    NavigationLink { route.page(workbench: workbench) } label: { ConversationToolHeader(tool: tool, activityStats: stats) }
                        .accessibilityIdentifier("tool.\(tool.id)")
                }
            } else {
                Button { readAction(); isExpanded.toggle() } label: {
                    ConversationToolHeader(tool: tool, chevronExpanded: isExpanded, activityStats: stats)
                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityValue(isExpanded ? "已展开" : "已折叠").accessibilityIdentifier("tool.\(tool.id)")
            }
            if let activity = currentToolActivity(item: item), activityState?.canStop == true {
                ConversationActivityStopButton(workbench: workbench, task: activity)
            }
        }
    }
    private func details(_ tool: ToolPresentation) -> some View {
        ConversationToolDetails(item: item, tool: tool, workbench: workbench, projectID: projectID, imagesAlreadyShown: !tool.failed)
    }
}

private struct ConversationToolDetails: View {
    let item: TimelineItemTool
    let tool: ToolPresentation
    let workbench: Workbench
    let projectID: String
    var imagesAlreadyShown = false
    @Environment(\.palette) private var palette
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let activity = currentToolActivity(item: item), activity.kind == .backgroundTask {
                if activity.status.active {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        if let stats = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: Int64(context.date.timeIntervalSince1970 * 1000)).stats { Text(stats).riffetFont(.caption).foregroundStyle(palette.fg4) }
                    }
                } else if let stats = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: 0).stats { Text(stats).riffetFont(.caption).foregroundStyle(palette.fg4) }
                if let date = ServerTime.date(activity.endedAt ?? activity.startedAt) { Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale))).riffetFont(.caption).foregroundStyle(palette.fg4) }
            }
            // The full title in the code face; a command title is already the shell block below.
            if !(tool.isCommand && tool.command != nil) {
                ConversationCodeViewport(maximumHeight: 180, estimatedHeight: 44, memoKey: "tool.\(tool.id).summary") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(tool.title).riffetFont(.monoSmall).foregroundStyle(palette.fg).frame(maxWidth: .infinity, alignment: .leading)
                        if let detail = tool.detail { Text(detail).riffetFont(.monoSmall).foregroundStyle(palette.fg4).frame(maxWidth: .infinity, alignment: .leading) }
                    }.fixedSize(horizontal: false, vertical: true).padding(12).textSelection(.enabled)
                }
                .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: 10))
                .accessibilityIdentifier("toolSummary.\(tool.id)")
            }
            if let command = tool.command { ConversationCode(text: command, language: "shell", output: true, stateID: "tool.\(tool.id).command") }
            ForEach(Array(tool.locations.enumerated()), id: \.offset) { _, location in
                NavigationLink { ConversationFilePage(workbench: workbench, projectID: projectID, path: location.path, targetLine: location.line.map { Int($0.int64Value) }) } label: { Label(location.path + (location.line.map { ":\($0)" } ?? ""), systemImage: "doc.text").riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(2).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading) }
            }
            ForEach(Array(tool.blocks.enumerated()), id: \.offset) { blockIndex, block in
                switch onEnum(of: block) {
                case let .text(text): ConversationCode(text: text.text, language: "output", output: true, stateID: "tool.\(tool.id).block.\(blockIndex).text").accessibilityIdentifier("toolOutput.\(tool.id).\(blockIndex)")
                case let .questionAnswer(answer): VStack(alignment: .leading, spacing: 6) { if let question = answer.question { Text(question).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg3) }; Text(answer.answers.isEmpty ? String(localized: "已跳过", bundle: .riffet) : answer.answers.joined(separator: String(localized: "、", bundle: .riffet))).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2) }.frame(maxWidth: .infinity, alignment: .leading)
                case let .diff(diff): ConversationToolDiff(diff: diff, workbench: workbench, projectID: projectID, stateID: "tool.\(tool.id).block.\(blockIndex).diff").accessibilityIdentifier("toolDiff.\(tool.id).\(blockIndex)")
                case let .terminal(terminal): NavigationLink { TerminalPage(workbench: workbench, projectID: projectID, terminalID: terminal.terminalId) } label: { Label("打开终端输出", systemImage: "terminal").riffetFont(.caption).foregroundStyle(palette.fg3) }
                case let .image(image):
                    if !imagesAlreadyShown {
                        ConversationToolImage(image: image.image, workbench: workbench, projectID: projectID, sessionID: item.event.sessionId)
                    }
                }
            }
            if !tool.hasDetails { Text("没有更多详情").riffetFont(.caption).foregroundStyle(palette.fg4) }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ConversationToolImage: View {
    let image: ToolImage
    let workbench: Workbench
    let projectID: String
    let sessionID: String
    @Environment(\.palette) private var palette
    private var source: String? {
        if let snapshot = image.snapshotPath(sessionId: sessionID) {
            return workbench.resources.serverURL(for: snapshot)?.absoluteString
        }
        return image.path ?? image.dataUrl
    }
    var body: some View {
        if let source {
            ConversationImage(workbench: workbench, projectID: projectID, source: source, label: image.caption, pixelSize: conversationPixelSize(image.width?.doubleValue, image.height?.doubleValue))
        } else if image.omitted {
            Label(image.placeholder, systemImage: "photo").riffetFont(.caption).foregroundStyle(palette.fg4)
        }
    }
}

/// Adjacent completed tool calls sharing the same `mergeKey`, collapsed into one `×N` row.
struct ConversationMergedTool: View {
    let group: ToolRunGroupEntryMerged
    let workbench: Workbench
    let projectID: String
    @State private var expanded = false
    @Environment(\.palette) private var palette
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.conversationDisclosureState) private var disclosureState
    private var isExpanded: Bool {
        get { disclosureState?["merged.\(group.key).expanded"] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState["merged.\(group.key).expanded"] = newValue }
            else { expanded = newValue }
        }
    }
    private static let detailIndent: CGFloat = 24
    private static let detailBottomGap: CGFloat = 6

    var body: some View {
        let root = workbench.projectRoot(projectID)
        VStack(alignment: .leading, spacing: 6) {
            Button { readAction(); isExpanded.toggle() } label: {
                ConversationToolRowHeader(
                    row: group.presentation,
                    secondaryOverride: group.presentation.mergedSecondary ?? group.presentation.secondary,
                    failed: group.failed,
                    mergedCount: group.items.count,
                    showsDiffStats: group.showsDiffStats,
                    added: group.added,
                    removed: group.removed,
                    files: group.files,
                    chevronExpanded: isExpanded
                )
                .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityValue(isExpanded ? "已展开" : "已折叠").accessibilityIdentifier("mergedTool.\(group.key)")
            if isExpanded {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(group.items.enumerated()), id: \.offset) { index, sub in
                        if index > 0 { Divider().overlay(palette.line) }
                        Text("#\(index + 1)").riffetFont(.monoSmall).foregroundStyle(palette.fg4)
                        ConversationToolDetails(
                            item: sub,
                            tool: ConversationToolPresentations.value(item: sub, root: root, stale: true),
                            workbench: workbench,
                            projectID: projectID
                        )
                    }
                }
                .padding(.leading, Self.detailIndent).padding(.bottom, Self.detailBottomGap)
                .transition(.asymmetric(insertion: .opacity.animation(RiffetMotion.release), removal: .identity))
            }
        }.frame(maxWidth: .infinity, alignment: .leading).multilineTextAlignment(.leading)
    }
}

/// ToolPresentation parses JSON and eagerly computes lineDiff for every diff block. Keep it once
/// per immutable timeline item rather than repeating that work for scrolling/expansion/footer ticks.
@MainActor
enum ConversationToolPresentations {
    private final class Entry {
        let item: TimelineItemTool // Retain identity while its cache key exists.
        let value: ToolPresentation
        init(item: TimelineItemTool, value: ToolPresentation) { self.item = item; self.value = value }
    }
    private static let cache: NSCache<NSString, Entry> = CacheRegistry.cache("conversation.toolPresentations", bytes: CacheRegistry.Budget.toolPresentations, count: 96)
    static func value(item: TimelineItemTool, root: String?, stale: Bool) -> ToolPresentation {
        // The shared layer words titles in the app language, so a switch needs fresh entries.
        let key = "\(ObjectIdentifier(item))|\(root ?? "")|\(stale)|\(AppLocalization.shared.language)" as NSString
        if let cached = cache.object(forKey: key) { return cached.value }
        let value = toolPresentation(item: item, root: root, stale: stale)
        var cost = (value.command?.utf16.count ?? 0) * 2 + 1_024
        for block in value.blocks {
            switch onEnum(of: block) {
            case let .text(text): cost += text.text.utf16.count * 4
            case let .diff(diff): cost += (diff.before.utf16.count + diff.after.utf16.count) * 8
            case let .image(image): cost += (image.image.dataUrl?.utf16.count ?? 0) * 2
            default: break
            }
        }
        cache.setObject(Entry(item: item, value: value), forKey: key, cost: cost)
        return value
    }
}

/// Unified 4-slot tool row header shared by regular tool calls, background jobs, and merged repeats.
struct ConversationToolRowHeader: View {
    let row: ToolRowPresentation
    var secondaryOverride: String? = nil
    var running: Bool = false
    var failed: Bool = false
    var dangling: Bool = false
    var mergedCount: Int = 1
    var showsDiffStats: Bool = false
    var added: Int32 = 0
    var removed: Int32 = 0
    var files: Int32 = 0
    var activityStats: String? = nil
    var chevronExpanded: Bool? = nil
    @Environment(\.palette) private var palette
    // Text runs are concatenated in `objectText`, so the scale's sizes are applied here as fonts (label 15 Regular, monoSmall 13).
    @ScaledMetric(relativeTo: .subheadline) private var labelSize = 15.0
    @ScaledMetric(relativeTo: .footnote) private var smallSize = 13.0
    private var proseFont: Font { .system(size: labelSize, weight: .regular) }
    private var monoFont: Font { .system(size: smallSize, design: .monospaced) }

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Group {
                if running { ProgressView().controlSize(.mini) }
                else { Image(systemName: ConversationToolHeader.symbol(kind: row.icon)).font(.system(size: 12)) }
            }.foregroundStyle(failed ? palette.danger : palette.fg4).frame(width: 16, height: 16)
            Text(row.verb)
                .riffetFont(.monoSmall, weight: .medium)
                .foregroundStyle(palette.fg3)
                .lineLimit(1)
                .fixedSize()
                .frame(minWidth: 48, alignment: .leading)
            objectText.lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 0)
            if hasMeta { metaBadges.fixedSize().layoutPriority(1) }
            if let activityStats {
                Text(activityStats).riffetFont(.caption).monospacedDigit().foregroundStyle(palette.fg4).lineLimit(1).fixedSize().layoutPriority(1)
            } else if dangling {
                Text("未完成").riffetFont(.caption).foregroundStyle(palette.fg4).fixedSize().layoutPriority(1)
            }
            if let chevronExpanded {
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(palette.fg4)
                    .rotationEffect(.degrees(chevronExpanded ? 90 : 0)).fixedSize()
                    .riffetAnimation(RiffetMotion.chevron, value: chevronExpanded)
            }
        }.frame(maxWidth: .infinity, minHeight: 34, alignment: .leading).contentShape(Rectangle())
    }

    private var objectText: Text {
        let secondary = secondaryOverride ?? row.secondary
        var result = Text("")
        if let prefix = row.prefix, !prefix.isEmpty {
            result = result + Text(prefix + " ").font(monoFont).foregroundColor(palette.fg4)
        }
        switch row.primaryKind {
        case "path":
            let parts = splitToolPath(path: row.primary)
            result = result + Text(parts.name).font(monoFont).foregroundColor(palette.fg2)
        case "prose":
            result = result + Text(row.primary).font(proseFont).foregroundColor(palette.fg2)
        default:
            result = result + Text(row.primary).font(monoFont).foregroundColor(palette.fg2)
        }
        if let secondary, !secondary.isEmpty {
            result = result + Text("  " + secondary).font(monoFont).foregroundColor(palette.fg4)
        }
        return result
    }

    private var hasMeta: Bool {
        let isMerged = mergedCount > 1
        return (!isMerged && (row.lineRange != nil || row.lineCount != nil)) ||
            (row.extraFiles?.intValue ?? 0) > 0 ||
            (row.extraCommands?.intValue ?? 0) > 0 ||
            isMerged ||
            (showsDiffStats && (added > 0 || removed > 0 || (files > 1 && row.extraFiles == nil)))
    }

    private var metaBadges: some View {
        let isMerged = mergedCount > 1
        return HStack(spacing: 6) {
            if !isMerged {
                if let range = row.lineRange { Text(range).riffetFont(.monoSmall).foregroundStyle(palette.fg4) }
                if let count = row.lineCount { Text(String(localized: "\(count.intValue) 行", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg4) }
            }
            if let extraFiles = row.extraFiles, extraFiles.intValue > 0 { Text("+\(extraFiles.intValue)").riffetFont(.monoSmall).foregroundStyle(palette.fg4) }
            if let extraCommands = row.extraCommands, extraCommands.intValue > 0 { Text("+\(extraCommands.intValue)").riffetFont(.monoSmall).foregroundStyle(palette.fg4) }
            if isMerged { Text("×\(mergedCount)").riffetFont(.monoSmall, weight: .medium).foregroundStyle(palette.fg3) }
            if showsDiffStats {
                if files > 1, row.extraFiles == nil { Text(String(localized: "\(Int(files)) 个文件", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg4) }
                if added > 0 { Text("+\(added)").riffetFont(.monoSmall).foregroundStyle(palette.success) }
                if removed > 0 { Text("−\(removed)").riffetFont(.monoSmall).foregroundStyle(palette.danger) }
            }
        }.lineLimit(1)
    }
}

/// The symbol is a faint 12pt hint in a 16pt slot even at accessibility text sizes.
/// Only the object slot truncates. The metadata, diff counts, row state and chevron keep their size.
struct ConversationToolHeader: View {
    let tool: ToolPresentation
    /// Non-nil for a folding row: the chevron at the trailing edge, rotated while expanded.
    var chevronExpanded: Bool? = nil
    var activityStats: String? = nil
    var body: some View {
        let row: ToolRowPresentation = if tool.opensSubagent {
            ToolRowPresentation(icon: "agent", verb: "Agent", prefix: nil, primary: tool.title, primaryKind: "prose", secondary: tool.detail, lineRange: nil, lineCount: nil, extraCommands: nil, extraFiles: nil, mergeKey: nil, mergedSecondary: nil)
        } else {
            tool.row
        }
        ConversationToolRowHeader(
            row: row,
            running: tool.running,
            failed: tool.failed,
            dangling: tool.dangling,
            showsDiffStats: tool.showsDiffStats,
            added: tool.added,
            removed: tool.removed,
            files: tool.files,
            activityStats: activityStats,
            chevronExpanded: chevronExpanded
        )
    }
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
        case "message": return "paperplane"
        case "question": return "questionmark.bubble"
        case "goal": return "target"
        case "plan": return "checklist"
        default: return "wrench.and.screwdriver"
        }
    }
}

private struct ConversationToolDiff: View {
    let diff: ToolBlockDiff
    let workbench: Workbench
    let projectID: String
    let stateID: String
    @State private var expanded = false
    @Environment(\.palette) private var palette
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.conversationDisclosureState) private var disclosureState
    private var isExpanded: Bool {
        get { disclosureState?[stateID + ".expanded"] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState[stateID + ".expanded"] = newValue }
            else { expanded = newValue }
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let path = diff.path { NavigationLink(path) { ConversationFilePage(workbench: workbench, projectID: projectID, path: path) }.riffetFont(.caption) }
            if let lines = diff.diff?.lines {
                HStack(spacing: 12) {
                    Text("变更").riffetFont(.caption).foregroundStyle(palette.fg4)
                    Spacer(minLength: 0)
                    RiffetCopyButton(text: diff.before, label: String(localized: "复制修改前源码", bundle: .riffet))
                    RiffetCopyButton(text: diff.after, label: String(localized: "复制修改后源码", bundle: .riffet), symbol: "doc.on.doc.fill")
                }
                let count = isExpanded ? lines.count : min(80, lines.count)
                ConversationCodeViewport(maximumHeight: 300, estimatedHeight: CGFloat(count) * 20 + 16, axes: [.vertical, .horizontal], memoKey: stateID + "|\(isExpanded)") {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(0..<count, id: \.self) { index in
                            diffLine(lines[index])
                        }
                    }.fixedSize(horizontal: true, vertical: false).padding(8)
                }.background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius)).textSelection(.enabled)
                if lines.count > 80 { Button(isExpanded ? "收起变更" : "展开全部 \(lines.count) 行变更") { readAction(); isExpanded.toggle() }.riffetFont(.caption).foregroundStyle(palette.fg3).frame(minHeight: 44) }
            } else {
                ConversationCode(text: diff.before, language: String(localized: "修改前", bundle: .riffet), output: true, stateID: stateID + ".before")
                ConversationCode(text: diff.after, language: String(localized: "修改后", bundle: .riffet), output: true, stateID: stateID + ".after")
            }
        }.accessibilityElement(children: .contain)
    }
    private func diffLine(_ line: DiffLine) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(line.oldNo.map { "\($0)" } ?? "").foregroundStyle(palette.fg4).frame(width: 34, alignment: .trailing)
            Text(line.newNo.map { "\($0)" } ?? "").foregroundStyle(palette.fg4).frame(width: 34, alignment: .trailing)
            Text((line.type == .add ? "+ " : line.type == .del ? "− " : line.type == .gap ? "⋯ " : "  ") + line.text).foregroundStyle(palette.fg)
        }.riffetFont(.monoSmall).fixedSize(horizontal: true, vertical: true).padding(.vertical, 2)
            .background(line.type == .add ? palette.success.opacity(0.1) : line.type == .del ? palette.danger.opacity(0.1) : Color.clear)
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
    @State private var refresh = ScrollRefreshGate()
    @State private var processExpansion: [String: Bool] = [:]
    @State private var historyPrefetch = TranscriptHistoryPrefetch()
    @State private var followsTail = false
    @State private var disclosureState = ConversationDisclosureState()
    @State private var selection: ConversationSelection?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.palette) private var palette
    @Environment(\.conversationReturnToMain) private var returnToMain
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    private var current: SubagentPresentation? { page?.toolCallId == toolCallID ? page : nil }
    private var transcript: SubagentTranscript? { current?.transcript ?? workbench.subagents.first { $0.toolCallId == toolCallID }?.transcript }
    private var running: Bool { transcript?.running?.boolValue == true }
    private var items: [any TimelineItem] { current?.items ?? [] }
    private var olderPageKey: String? {
        historyPrefetch.next(firstKey: current?.grouping.rows.first?.key, canLoad: current?.hasBefore == true
            && workbench.loadingSubagent == nil && workbench.subagentError == nil)
    }
    private var subtitle: String {
        if let error = current?.error { return AppModel.connectionMessage(error) }
        return [current?.info?.type, current?.info?.model, running ? String(localized: "运行中", bundle: .riffet) : String(localized: "已结束", bundle: .riffet)].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        Group {
            if transcript != nil {
                ConversationTranscriptList(
                    rows: rows, request: nil, followsTail: followsTail, accessibilityValue: subtitle, currentApprovalID: nil,
                    topKey: current?.grouping.rows.first?.key,
                    onPosition: { _, _, _, topKey in
                        if historyPrefetch.settledFirstKey != topKey { historyPrefetch.settledFirstKey = topKey }
                    },
                    onBeginDragging: { followsTail = false },
                    onEndDragging: { followsTail = $0 },
                    onReady: {},
                    onScrollInteraction: { refresh.setScrolling($0) },
                    criticalRefreshRevision: current.map { "\($0.criticalRefreshRevision)|\($0.error ?? "")|\(workbench.subagentError ?? "")" },
                    requestedRefreshRevision: current?.requestedRefreshRevision
                )
                .environment(\.conversationDisclosureState, disclosureState)
                .environment(\.conversationSelectText, { selection = ConversationSelection(text: $0) })
            } else {
                ContentUnavailableView("正在等待子 Agent 会话", systemImage: "person.crop.circle.badge.clock")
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
                    Text(subtitle).riffetFont(.caption).foregroundStyle(current?.error != nil ? palette.danger : running ? palette.accent : palette.fg3).lineLimit(1)
                }
            }
        }
        .onChange(of: olderPageKey) { _, key in
            guard let key else { return }
            historyPrefetch.didRequest(key)
            workbench.store.loadOlderSubagent(toolCallId: toolCallID)
        }
        .onChange(of: scenePhase) { _, phase in if phase != .active { refresh.finish() } }
        .onDisappear { refresh.cancel() }
        .sheet(item: $selection) { ConversationSelectionSheet(selection: $0) }
        .task(id: toolCallID) {
            guard workbench.selected?.id == sessionID, let presenter = workbench.host.presenter else { return }
            for await next in presenter.subagent(toolCallId: toolCallID, parent: parentItems) {
                if Task.isCancelled { return }
                publish(next)
            }
        }
    }

    private func publish(_ next: SubagentPresentation) {
        let previous = current
        let immediate = previous?.loaded != next.loaded || previous?.error != next.error || previous?.running != next.running
            || previous?.criticalRefreshRevision != next.criticalRefreshRevision
        let target = $page
        refresh.submit(immediate: immediate, requestedRevision: next.requestedRefreshRevision) { target.wrappedValue = next }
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
        if let error = workbench.subagentError {
            append("meta.history", revision: error, top: 8, Button {
                workbench.store.clearSubagentError(); workbench.store.loadOlderSubagent(toolCallId: toolCallID)
            } label: { Label("更早的消息加载失败", systemImage: "arrow.clockwise").riffetFont(.caption) }
                .buttonStyle(.plain).foregroundStyle(palette.fg3).frame(maxWidth: .infinity))
        }
        let entries = ConversationRenderPlan.entries(rows: current?.grouping.rows ?? [], compactAbove: [], expanded: processExpansion, focusedRow: nil,
                                                     scope: workbench.baseURL.absoluteString + "|subagent:" + toolCallID, readingAbove: false, root: workbench.projectRoot(projectID))
        for entry in entries {
            append(entry.id, revision: ConversationRenderPlan.revision(entry, speed: nil), top: entry.topSpacing,
                   ConversationEntryView(entry: entry, workbench: workbench, projectID: projectID, parentItems: items) { process, open in
                followsTail = false; processExpansion[process.key] = !open
            })
        }
        if current != nil && items.isEmpty {
            append("meta.empty", revision: 0, top: 20, ContentUnavailableView("还没有子 Agent 输出", systemImage: "person.crop.circle.badge.clock"))
        }
        append("transcriptEnd", revision: 0, top: 0, Color.clear.frame(height: 18).accessibilityHidden(true))
        return result
    }
}
