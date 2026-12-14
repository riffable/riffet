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
        VStack(alignment: .leading, spacing: 0) {
            if let activity = currentToolActivity(item: item) {
                TimelineView(.periodic(from: .now, by: activity.status.active ? 1 : 3600)) { context in
                    let view = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: Int64(context.date.timeIntervalSince1970 * 1000))
                    header(tool, activityState: view)
                }
            } else {
                header(tool)
            }
            // One surface under the row, the transcript's full width; it unfolds with the row's height.
            if !tool.opensSubagent && opens(tool) {
                TranscriptReveal(open: isExpanded) {
                    details(tool).padding(.bottom, RiffetTranscript.detailBelow - (RiffetTranscript.rowPitch - RiffetTranscript.rowLine) / 2)
                }
                // An opened call sent as a preview loads the rest of itself: the diffs a long one left out.
                .task(id: isExpanded) { if isExpanded { _ = await workbench.expand(row: item.key) } }
            }
            ForEach(Array(tool.images.enumerated()), id: \.offset) { _, image in
                ConversationToolImage(image: image, workbench: workbench, projectID: projectID, sessionID: item.event.sessionId)
                    .padding(.bottom, RiffetTranscript.detailAbove)
            }
        }.frame(maxWidth: .infinity, alignment: .leading).multilineTextAlignment(.leading)
    }
    /// Something to open: details, or a background task's state.
    private func opens(_ tool: ToolPresentation) -> Bool {
        tool.hasDetails || currentToolActivity(item: item)?.kind == .backgroundTask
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
                let route = ConversationSubagentRoute(sessionID: item.event.sessionId, projectID: projectID, toolCallID: item.subagent?.lane ?? tool.id,
                                                      title: tool.title, parentItems: parentItems)
                if let openInlineSubagent {
                    Button { openInlineSubagent(route) } label: {
                        ConversationToolHeader(tool: tool, activityStats: stats)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("tool.\(tool.id)")
                } else {
                    NavigationLink { route.page(workbench: workbench) } label: { ConversationToolHeader(tool: tool, activityStats: stats) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("tool.\(tool.id)")
                }
            } else {
                let opens = opens(tool)
                Button { readAction(); isExpanded.toggle() } label: {
                    ConversationToolHeader(tool: tool, expanded: opens && isExpanded, activityStats: stats)
                }.buttonStyle(.plain).disabled(!opens)
                    .accessibilityValue(opens ? (isExpanded ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet)) : "")
                    .accessibilityIdentifier("tool.\(tool.id)")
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

/// What a call did, on one surface: the command with its output, the file it read, the change it made. The
/// title is not repeated; an edit's success message is left out, its error kept.
private struct ConversationToolDetails: View {
    let item: TimelineItemTool
    let tool: ToolPresentation
    let workbench: Workbench
    let projectID: String
    var imagesAlreadyShown = false
    @Environment(\.palette) private var palette
    private var side: CGFloat { RiffetTranscript.detailSide }
    private var changes: Bool { tool.blocks.contains { if case .diff = onEnum(of: $0) { true } else { false } } }
    /// A diff runs to the surface's bottom edge; everything else keeps the surface's inset.
    private var endsWithDiff: Bool { tool.blocks.last.map { if case .diff = onEnum(of: $0) { true } else { false } } ?? false }

    var body: some View {
        VStack(alignment: .leading, spacing: RiffetTranscript.detailTop) {
            if let activity = currentToolActivity(item: item), activity.kind == .backgroundTask {
                Group {
                    if activity.status.active {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            if let stats = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: Int64(context.date.timeIntervalSince1970 * 1000)).stats { Text(stats).riffetFont(.caption).foregroundStyle(palette.fg4) }
                        }
                    } else if let stats = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: 0).stats { Text(stats).riffetFont(.caption).foregroundStyle(palette.fg4) }
                    if let date = ServerTime.date(activity.endedAt ?? activity.startedAt) { Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale))).riffetFont(.caption).foregroundStyle(palette.fg4) }
                }.padding(.horizontal, side)
            }
            if let command = tool.command { shell(command) }
            ForEach(Array(tool.locations.enumerated()), id: \.offset) { _, location in
                ToolPathLink(workbench: workbench, projectID: projectID, path: location.path, line: location.line.map { Int($0.int64Value) }).padding(.horizontal, side)
            }
            ForEach(Array(tool.blocks.enumerated()), id: \.offset) { blockIndex, block in
                switch onEnum(of: block) {
                case let .text(text):
                    // An edit's "updated" message says nothing the diff does not; an error does.
                    if !changes || tool.failed {
                        output(text.text, index: blockIndex).accessibilityIdentifier("toolOutput.\(tool.id).\(blockIndex)")
                    }
                case let .questionAnswer(answer):
                    VStack(alignment: .leading, spacing: RiffetTranscript.listItemGap) {
                        if let question = answer.question { Text(question).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg3) }
                        Text(answer.answers.isEmpty ? String(localized: "已跳过", bundle: .riffet) : answer.answers.joined(separator: String(localized: "、", bundle: .riffet))).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2)
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, side)
                case let .diff(diff):
                    ConversationToolDiff(diff: diff, workbench: workbench, projectID: projectID, stateID: "tool.\(tool.id).block.\(blockIndex).diff").accessibilityIdentifier("toolDiff.\(tool.id).\(blockIndex)")
                case let .terminal(terminal):
                    NavigationLink { TerminalPage(workbench: workbench, projectID: projectID, terminalID: terminal.terminalId) } label: { Label("打开终端输出", systemImage: "terminal").riffetFont(.caption).foregroundStyle(palette.fg2) }
                        .padding(.horizontal, side)
                case let .image(image):
                    if !imagesAlreadyShown {
                        ConversationToolImage(image: image.image, workbench: workbench, projectID: projectID, sessionID: item.event.sessionId).padding(.horizontal, side)
                    }
                }
            }
            if !tool.hasDetails && currentToolActivity(item: item)?.kind != .backgroundTask {
                Text("没有更多详情").riffetFont(.caption).foregroundStyle(palette.fg4).padding(.horizontal, side)
            }
        }
        .padding(.top, RiffetTranscript.detailTop)
        .padding(.bottom, endsWithDiff ? RiffetTranscript.detailBottom / 2 : RiffetTranscript.detailBottom)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetTranscript.detailRadius, style: .continuous))
    }

    /// `$` and the command, wrapped under itself, with a copy button.
    private func shell(_ command: String) -> some View {
        let lines = command.components(separatedBy: "\n").enumerated().map { index, line in
            ToolMonoLine(gutter: index == 0 ? "$" : "", gap: 1, hang: 0, text: line, color: palette.uiColor(\.fg))
        }
        return ToolMonoText(lines: lines, key: command, insets: UIEdgeInsets(top: 0, left: side, bottom: 0, right: RiffetMetrics.hitTarget - RiffetTranscript.listItemGap))
            .overlay(alignment: .topTrailing) {
                RiffetCopyButton(text: command, label: String(localized: "复制命令", bundle: .riffet), height: RiffetTranscript.rowPitch)
                    .padding(.top, -RiffetTranscript.detailTop / 2)
            }
            .accessibilityIdentifier("toolCommand.\(tool.id)")
    }

    /// The output's first lines, faded, and a link to all of it. Line-numbered file text keeps its numbers in a gutter.
    private func output(_ text: String, index: Int) -> some View {
        let (lines, total) = ToolMono.lines(text, limit: 64)
        return ToolClampLayout(cap: RiffetTranscript.outputLines * ToolMono.lineHeight(), gap: RiffetTranscript.listItemGap) {
            ToolMonoText(lines: ToolMono.outputLines(lines, palette: palette), key: text.hashValue, insets: UIEdgeInsets(top: 0, left: side, bottom: 0, right: side))
            NavigationLink {
                ToolOutputPage(title: tool.title, text: text)
            } label: {
                HStack(spacing: RiffetTranscript.chevronGap) {
                    Text("全部 \(total) 行").riffetFont(.caption).foregroundStyle(palette.fg2)
                    TranscriptChevron(open: false)
                }
                .frame(minHeight: RiffetTranscript.rowLine + RiffetTranscript.listItemGap)
                .padding(.horizontal, side)
                .contentShape(Rectangle())
            }.buttonStyle(.plain)
        }
    }
}

/// A file a call touched: the path in the code face, underlined faintly, opening the file.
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

/// Adjacent tool calls sharing the same `mergeKey`, collapsed into one `×N` row.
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

    var body: some View {
        let root = workbench.projectRoot(projectID)
        VStack(alignment: .leading, spacing: 0) {
            Button { readAction(); isExpanded.toggle() } label: {
                ConversationToolRowHeader(
                    row: group.presentation,
                    secondaryOverride: group.presentation.mergedSecondary ?? group.presentation.secondary,
                    running: group.running,
                    failed: group.failed,
                    mergedCount: group.items.count,
                    showsDiffStats: group.showsDiffStats,
                    added: group.added,
                    removed: group.removed,
                    files: group.files,
                    expanded: isExpanded
                )
            }.buttonStyle(.plain).accessibilityValue(isExpanded ? "已展开" : "已折叠").accessibilityIdentifier("mergedTool.\(group.key)")
            // One surface per call, in the order they ran.
            TranscriptReveal(open: isExpanded) {
                VStack(alignment: .leading, spacing: RiffetTranscript.detailBelow) {
                    ForEach(Array(group.items.enumerated()), id: \.offset) { _, sub in
                        ConversationToolDetails(
                            item: sub,
                            tool: ConversationToolPresentations.value(item: sub, root: root, stale: false),
                            workbench: workbench,
                            projectID: projectID
                        )
                    }
                }
                .padding(.bottom, RiffetTranscript.detailBelow - (RiffetTranscript.rowPitch - RiffetTranscript.rowLine) / 2)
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
    private var context = ""

    func begin(root: String?) {
        let context = "\(root ?? "")|\(AppLocalization.shared.language)"
        if context != self.context { self.context = context; kept.removeAll() }
        reached.removeAll(keepingCapacity: true)
    }

    func value(item: TimelineItemTool, root: String?, stale: Bool) -> ToolPresentation {
        let key = Key(item: ObjectIdentifier(item), stale: stale)
        reached.insert(key)
        if let hit = kept[key] { return hit.value }
        let value = ConversationToolPresentations.value(item: item, root: root, stale: stale)
        kept[key] = Kept(item: item, value: value)
        return value
    }

    func end() {
        guard kept.count > reached.count + reached.count / 4 + 16 else { return }
        kept = kept.filter { reached.contains($0.key) }
    }
}

/// A call's row (DECISIONS 2026-12-09): a faint glyph in its lane, then the verb and its object as one run of
/// text in one quiet ink, the counts right after it. No chevron: the whole row is the control, and an open row
/// lifts its ink a step. Code (a pattern, a command) is in the code face; a file is named in the text face.
/// Folded it is one line that truncates its object; open, the title wraps in full. Shared by calls, background
/// jobs and merged repeats.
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
    var expanded: Bool = false
    @Environment(\.palette) private var palette
    // The runs of one `Text` take fonts, not roles: the tokens' sizes, scaled alike.
    @ScaledMetric(relativeTo: .subheadline) private var textSize = RiffetTranscript.rowText
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = RiffetTranscript.rowIcon
    @ScaledMetric(relativeTo: .footnote) private var codeSize = RiffetText.monoSmall.baseSize
    @ScaledMetric(relativeTo: .caption) private var metaSize = RiffetText.monoMeta.baseSize
    @ScaledMetric(relativeTo: .subheadline) private var line = RiffetTranscript.rowLine
    @ScaledMetric(relativeTo: .subheadline) private var pitch = RiffetTranscript.rowPitch

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            icon.frame(width: RiffetTranscript.rowIconSlot, height: line, alignment: .leading)
            if expanded { wrapped } else { oneLine }
        }
        .padding(.vertical, (pitch - line) / 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder private var icon: some View {
        if running { ProgressView().controlSize(.mini) }
        else {
            Image(systemName: ConversationToolHeader.symbol(kind: row.icon))
                .font(.system(size: iconSize)).foregroundStyle(palette.fg4)
        }
    }

    private var oneLine: some View {
        HStack(alignment: .center, spacing: 0) {
            title.lineLimit(1).truncationMode(.tail)
            if let meta { meta.lineLimit(1).fixedSize().padding(.leading, RiffetTranscript.metaGap) }
        }
        .frame(height: line)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Open: the title as running text, its counts after the last word.
    private var wrapped: some View {
        var text = title
        if let meta { text = text + Text(verbatim: "  ") + meta }
        let lineHeight = UIFont.systemFont(ofSize: textSize).lineHeight
        return text.lineSpacing(max(0, line - lineHeight))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, max(0, line - lineHeight) / 2)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var ink: Color { expanded ? palette.fg2 : palette.fg3 }
    private var textFont: Font { .system(size: textSize) }
    private var verbFont: Font { .system(size: textSize, weight: .medium) }
    private var codeFont: Font { RiffetMono.font(size: codeSize) }

    /// The verb, then the object. A title that already begins with the verb (`Run tests`) does not say it twice.
    private var title: Text {
        let verbColor = failed ? palette.danger : ink
        let words = row.primary.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
        let leads = row.primaryKind == "prose" && words.count > 1 && words[0].lowercased() == row.verb.lowercased()
        var result = Text(verbatim: "")
        // An en space after the verb: a word space at 15 left the object pressed against it.
        if !leads && !row.verb.isEmpty { result = Text(verbatim: row.verb + "\u{2002}").font(verbFont).foregroundColor(verbColor) }
        if let prefix = row.prefix, !prefix.isEmpty { result = result + Text(verbatim: prefix + " ").font(codeFont).foregroundColor(palette.fg4) }
        let code = row.primaryKind != "prose" && row.primaryKind != "path"
        switch row.primaryKind {
        case "path": result = result + Text(verbatim: splitToolPath(path: row.primary).name).font(textFont).foregroundColor(ink)
        case "prose" where leads:
            result = result + Text(verbatim: String(words[0]) + "\u{2002}").font(verbFont).foregroundColor(verbColor) + Text(verbatim: String(words[1])).font(textFont).foregroundColor(ink)
        case "prose": result = result + Text(verbatim: row.primary).font(textFont).foregroundColor(ink)
        default: result = result + Text(verbatim: row.primary).font(codeFont).foregroundColor(ink)
        }
        if let secondary = secondaryOverride ?? row.secondary, !secondary.isEmpty {
            result = result + Text(verbatim: "  " + secondary).font(code ? codeFont : textFont).foregroundColor(palette.fg4)
        }
        return result
    }

    /// The counts after the title, in one faint ink: lines, more files or commands, `×N`, `+added −removed`;
    /// the task's state.
    private var meta: Text? {
        let merged = mergedCount > 1
        let mono = RiffetMono.font(size: metaSize), sans = Font.system(size: metaSize)
        var parts: [Text] = []
        if !merged {
            if let range = row.lineRange { parts.append(Text(verbatim: range).font(mono)) }
            if let count = row.lineCount { parts.append(Text(String(localized: "\(count.intValue) 行", bundle: .riffet)).font(sans)) }
        }
        if let extra = row.extraFiles?.intValue, extra > 0 { parts.append(Text(verbatim: "+\(extra)").font(mono)) }
        if let extra = row.extraCommands?.intValue, extra > 0 { parts.append(Text(verbatim: "+\(extra)").font(mono)) }
        if merged { parts.append(Text(verbatim: "×\(mergedCount)").font(mono)) }
        if showsDiffStats {
            if files > 1, row.extraFiles == nil { parts.append(Text(String(localized: "\(Int(files)) 个文件", bundle: .riffet)).font(sans)) }
            if added > 0 { parts.append(Text(verbatim: "+\(added)").font(mono)) }
            if removed > 0 { parts.append(Text(verbatim: "−\(removed)").font(mono)) }
        }
        if let activityStats { parts.append(Text(verbatim: activityStats).font(sans).monospacedDigit()) }
        else if dangling { parts.append(Text(String(localized: "未完成", bundle: .riffet)).font(sans)) }
        guard var result = parts.first else { return nil }
        for part in parts.dropFirst() { result = result + Text(verbatim: " ") + part }
        return result.foregroundColor(palette.fg4)
    }
}

/// A call's row from its presentation; a subagent's names the subagent.
struct ConversationToolHeader: View {
    let tool: ToolPresentation
    var expanded: Bool = false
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
            expanded: expanded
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

/// A file's changes in the call: the path, then its hunks' lines with one gutter (the new line's number, a removed
/// line's old one), added and removed lines on the palette's diff fills. Wrapped lines hang under their text.
private struct ConversationToolDiff: View {
    let diff: ToolBlockDiff
    let workbench: Workbench
    let projectID: String
    let stateID: String
    @State private var expanded = false
    @Environment(\.palette) private var palette
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.conversationDisclosureState) private var disclosureState
    private static let shownLines = 80
    private var isExpanded: Bool {
        get { disclosureState?[stateID + ".expanded"] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState[stateID + ".expanded"] = newValue }
            else { expanded = newValue }
        }
    }
    var body: some View {
        let side = RiffetTranscript.detailSide
        VStack(alignment: .leading, spacing: RiffetTranscript.detailAbove * 2) {
            if let path = diff.path { ToolPathLink(workbench: workbench, projectID: projectID, path: path).padding(.horizontal, side) }
            if let lines = diff.diff?.lines {
                let count = isExpanded ? lines.count : min(Self.shownLines, lines.count)
                ToolMonoText(lines: lines.prefix(count).map(monoLine), key: "\(stateID)|\(count)", insets: UIEdgeInsets(top: 0, left: side, bottom: 0, right: side))
                if lines.count > Self.shownLines {
                    Button(isExpanded ? String(localized: "收起变更", bundle: .riffet) : String(localized: "展开全部 \(lines.count) 行变更", bundle: .riffet)) { readAction(); isExpanded.toggle() }
                        .riffetFont(.caption).foregroundStyle(palette.fg2).buttonStyle(.plain)
                        .frame(minHeight: RiffetTranscript.rowPitch).padding(.horizontal, side)
                }
            } else if diff.binary || diff.file.counted != nil {
                // The file came with counts but no text.
                Text(diff.binary ? String(localized: "二进制文件", bundle: .riffet) : String(localized: "改动过大，未保留内容", bundle: .riffet))
                    .riffetFont(.caption).foregroundStyle(palette.fg3).padding(.horizontal, side)
            }
        }.accessibilityElement(children: .contain)
    }
    private func monoLine(_ line: DiffLine) -> ToolMonoLine {
        let number = { (value: KotlinLong?) in value.map { "\($0)" } ?? "" }
        switch line.type {
        case .add: return ToolMonoLine(gutter: number(line.newNo), marker: "+ ", markerColor: palette.uiColor(\.diffAddMarker), text: line.text, color: palette.uiColor(\.fg), fill: palette.uiColor(\.diffAdd))
        case .del: return ToolMonoLine(gutter: number(line.oldNo), marker: "− ", markerColor: palette.uiColor(\.diffDelMarker), text: line.text, color: palette.uiColor(\.fg2), fill: palette.uiColor(\.diffDel))
        // Unchanged lines fold to a mark; what the preview left out is said.
        case .gap: return ToolMonoLine(marker: "  ", text: line.count == nil && line.text != "⋯" ? line.text : "⋯", color: palette.uiColor(\.fg4))
        default: return ToolMonoLine(gutter: number(line.newNo), marker: "  ", text: line.text, color: palette.uiColor(\.fg))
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
                    onReady: {},
                    onScrollInteraction: { refresh.setScrolling($0) },
                    criticalRefreshRevision: current.map {
                        "\($0.criticalRefreshRevision)|\($0.error ?? "")|\($0.olderError ?? "")|\($0.newerError ?? "")|\($0.loadingOlder)|\($0.loadingNewer)"
                    },
                    requestedRefreshRevision: current?.requestedRefreshRevision
                )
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
        let entries = ConversationRenderPlan.entries(rows: current?.grouping.rows ?? [], compactAbove: [], expanded: processExpansion, focusedRow: nil,
                                                     scope: workbench.baseURL.absoluteString + "|subagent:" + laneID, root: workbench.projectRoot(projectID),
                                                     tools: toolPresentations)
        for entry in entries {
            append(entry.id, revision: ConversationRenderPlan.revision(entry, speed: nil), top: entry.topSpacing,
                   ConversationEntryView(entry: entry, workbench: workbench, projectID: projectID, parentItems: items) { process, open in
                followsTail = false; processExpansion[process.key] = !open
            })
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
