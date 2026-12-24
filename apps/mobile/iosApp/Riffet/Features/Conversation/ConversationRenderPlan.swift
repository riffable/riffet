import SwiftUI
import RiffetKit

/// The reader's own fold choice for each run of tool calls. It lives outside the list cells (they are
/// reused) and outside the view that builds the plan, because the plan itself needs it: an open run
/// lists its calls as cells of their own. Keys carry the server and session, since row keys are only
/// unique within one transcript. Small flags only, cleared when they pile up.
@MainActor @Observable
final class ConversationToolRunChoices {
    static let shared = ConversationToolRunChoices()
    private var flags: [String: Bool] = [:]
    private(set) var version = 0
    /// Runs drawn open by default. Not observed: planning records into it while the page draws.
    @ObservationIgnored private var seenOpen: Set<String> = []
    subscript(key: String) -> Bool? {
        get { flags[key] }
        set {
            if flags.count > 4_096 { flags.removeAll(keepingCapacity: true) }
            if flags[key] != newValue {
                flags[key] = newValue
                version &+= 1
            }
        }
    }
    /// The run's fold when the reader has not chosen. A run the reader saw open stays open while they
    /// read above the bottom, so the rows they are looking at do not slide when it settles. One way
    /// only: a run already folded at the bottom stays folded when they leave it.
    func open(_ key: String, byDefault open: Bool, readingAbove: Bool) -> Bool {
        if open {
            if seenOpen.count > 4_096 { seenOpen.removeAll(keepingCapacity: true) }
            seenOpen.insert(key)
            return true
        }
        guard readingAbove else { seenOpen.remove(key); return false }
        return seenOpen.contains(key)
    }
}

/// Native scroll rows, with process children at the same lazy-layout level as their header.
/// Entries retain immutable DTO references; generating a plan never parses or copies message text.
enum ConversationRenderPlan {
    /// A stretch of tool calls (and the reasoning between them) under one line that counts them
    /// (`Run 5 · Read 1`), as on Android (`ToolRun.kt`).
    struct ToolRun {
        let id: String
        /// Where the reader's fold choice is kept (`ConversationToolRunChoices`).
        let choiceKey: String
        let items: [any TimelineItem]
        let summary: ToolRunSummary
        let open: Bool
    }

    enum Content {
        case row(any TimelineRow)
        case processHeader(TimelineRowProcess, open: Bool)
        case toolRun(ToolRun)
        /// `nested`: a member of an open tool run, drawn under its hairline.
        case item(any TimelineItem, process: TimelineRowProcess, nested: Bool)
        /// Expanded detail body for a tool or background shell job, split into its own cell so the
        /// UIKit header cell never reloads or jumps when toggled.
        case toolDetail(TimelineItemTool, process: TimelineRowProcess, nested: Bool)
        /// Adjacent completed tool calls sharing a `mergeKey`, drawn as one `×N` row.
        case mergedTools(ToolRunGroupEntryMerged, process: TimelineRowProcess, nested: Bool)
        /// Expanded detail body for a merged `×N` tool group.
        case mergedDetail(ToolRunGroupEntryMerged, process: TimelineRowProcess, nested: Bool)
        case footer(TimelineRowProcess)
    }

    struct Entry: Identifiable {
        let id: String
        let rowKey: String
        let topSpacing: CGFloat
        var isLastInRow: Bool
        let content: Content
    }

    /// `scope` names the transcript (server and session) for tool-run fold choices; `readingAbove`: the
    /// reader is not at the bottom; `tools` keeps the calls' presentations from one pass to the next.
    @MainActor
    static func entries(rows: [any TimelineRow], compactAbove: [Bool], expanded: [String: Bool], focusedRow: String?,
                        scope: String, readingAbove: Bool = false, disclosureState: ConversationDisclosureState? = nil, root: String? = nil,
                        tools: ConversationToolPresentationMemo) -> [Entry] {
        tools.begin(root: root)
        defer { tools.end() }
        var result: [Entry] = []
        result.reserveCapacity(rows.count)
        for (index, row) in rows.enumerated() {
            // One-line rows carry their half of the row pitch, so adjacent ones sit flush.
            let spacing: CGFloat = index == 0 ? 0 : index < compactAbove.count && compactAbove[index] ? 0 : rowSpacing(row, after: rows[index - 1])
            switch onEnum(of: row) {
            case let .process(process):
                let key = nativeKey(process.key)
                let open = expanded[key] ?? (focusedRow == key || !process.canAutoFold)
                result.append(Entry(id: key, rowKey: key, topSpacing: spacing, isLastInRow: false, content: .processHeader(process, open: open)))
                if open { appendChildren(of: process, key: key, scope: scope, readingAbove: readingAbove, disclosureState: disclosureState, root: root, tools: tools, to: &result) }
                if process.settled, process.endsTurn, let answer = process.answerText, !answer.isEmpty {
                    result.append(Entry(id: childID(role: "footer", row: key), rowKey: key, topSpacing: 4, isLastInRow: false, content: .footer(process)))
                }
                result[result.count - 1].isLastInRow = true
            case .single, .trigger:
                let key = nativeKey(row.key)
                result.append(Entry(id: key, rowKey: key, topSpacing: spacing, isLastInRow: true, content: .row(row)))
            }
        }
        return result
    }

    /// The process's items under its header. A run of calls has a line of its own that counts them, and its calls
    /// hang under it while it is open; adjacent calls sharing a `mergeKey` read as one `×N` row.
    @MainActor
    private static func appendChildren(of process: TimelineRowProcess, key: String, scope: String, readingAbove: Bool,
                                       disclosureState: ConversationDisclosureState?, root: String?, tools memo: ConversationToolPresentationMemo,
                                       to result: inout [Entry]) {
        let items = Array(process.items)
        let stale = !process.turnActive
        var previous: (any TimelineItem)?
        var index = 0
        func appendToolDetailIfOpen(_ item: any TimelineItem, nested: Bool) {
            guard let disclosureState, let tool = item as? TimelineItemTool else { return }
            if let job = tool.job {
                guard disclosureState["job." + job.toolCallId] == true else { return }
                result.append(Entry(id: childID(role: "detail", row: key, item: tool.key), rowKey: key, topSpacing: 0,
                                    isLastInRow: false, content: .toolDetail(tool, process: process, nested: nested)))
                return
            }
            guard disclosureState["tool.\(tool.key).expanded"] == true else { return }
            let pres = memo.value(item: tool, root: root, stale: stale)
            let opens = !pres.opensSubagent && (pres.hasDetails || currentToolActivity(item: tool)?.kind == .backgroundTask)
            guard opens else { return }
            result.append(Entry(id: childID(role: "detail", row: key, item: tool.key), rowKey: key, topSpacing: 0,
                                isLastInRow: false, content: .toolDetail(tool, process: process, nested: nested)))
        }
        func child(_ item: any TimelineItem) {
            result.append(Entry(id: childID(role: "item", row: key, item: item.key), rowKey: key, topSpacing: spacing(for: item, after: previous),
                                isLastInRow: false, content: .item(item, process: process, nested: false)))
            appendToolDetailIfOpen(item, nested: false)
            previous = item
        }
        while index < items.count {
            let end = toolRunEnd(items, from: index)
            guard end > index else { child(items[index]); index += 1; continue }
            let members = Array(items[index..<end])
            let id = "toolrun:" + members[0].key
            let followed = process.canAutoFold || end < items.count
            let tools = members.compactMap { $0 as? TimelineItemTool }
            let presentations = tools.map { memo.value(item: $0, root: root, stale: stale) }
            let summary = toolRunSummary(items: tools, root: root, stale: stale, presentations: presentations)
            let choiceKey = scope + "|" + id
            let choices = ConversationToolRunChoices.shared
            let open = choices[choiceKey] ?? choices.open(choiceKey, byDefault: defaultOpen(members, followed: followed, disclosureState: disclosureState), readingAbove: readingAbove)
            result.append(Entry(id: childID(role: "run", row: key, item: id), rowKey: key, topSpacing: spacing(for: members[0], after: previous),
                                isLastInRow: false, content: .toolRun(.init(id: id, choiceKey: choiceKey, items: members, summary: summary, open: open))))
            if open {
                let byKey = Dictionary(zip(tools, presentations).map { ($0.key, $1) }, uniquingKeysWith: { first, _ in first })
                for entry in groupAdjacentToolRunEntries(entries: members, root: root, stale: stale, presentationsByKey: byKey) {
                    switch onEnum(of: entry) {
                    case let .single(single):
                        result.append(Entry(id: childID(role: "item", row: key, item: single.item.key), rowKey: key, topSpacing: 0,
                                            isLastInRow: false, content: .item(single.item, process: process, nested: true)))
                        appendToolDetailIfOpen(single.item, nested: true)
                    case let .merged(merged):
                        result.append(Entry(id: childID(role: "merged", row: key, item: merged.key), rowKey: key, topSpacing: 0,
                                            isLastInRow: false, content: .mergedTools(merged, process: process, nested: true)))
                        if disclosureState?["merged.\(merged.key).expanded"] == true {
                            result.append(Entry(id: childID(role: "mergedDetail", row: key, item: merged.key), rowKey: key, topSpacing: 0,
                                                isLastInRow: false, content: .mergedDetail(merged, process: process, nested: true)))
                        }
                    }
                }
            }
            previous = members.last
            index = end
        }
    }

    /// Open while nothing follows the run or one of its calls is open; the reader's choice wins.
    @MainActor
    private static func defaultOpen(_ members: [any TimelineItem], followed: Bool, disclosureState: ConversationDisclosureState?) -> Bool {
        if !followed { return true }
        if let disclosureState, members.contains(where: { disclosureState.isItemOpen($0) }) { return true }
        return false
    }

    /// Where a run of calls that may merge ends, or `start` when none starts there: a run needs a call in it
    /// and two items. Prose, delegations and anything else end it.
    static func toolRunEnd(_ items: [any TimelineItem], from start: Int) -> Int {
        var end = start
        while end < items.count, joinsToolRun(items[end]) { end += 1 }
        return end - start > 1 && items[start..<end].contains(where: { isToolRunItem(item: $0) }) ? end : start
    }
    private static func joinsToolRun(_ item: any TimelineItem) -> Bool {
        isToolRunItem(item: item) || (item as? TimelineItemThought)?.channel == .thinking
    }

    /// The air above a top-level row: a turn starts a turn gap below the last, a fold keeps one block gap on
    /// both sides, and two replies in a row read as paragraphs.
    private static func rowSpacing(_ row: any TimelineRow, after previous: any TimelineRow) -> CGFloat {
        let user = isUser(row), userAbove = isUser(previous)
        if user && userAbove { return RiffetTranscript.paragraphGap }
        if user || userAbove { return RiffetTranscript.turnGap }
        if isAgentCallRow(row) && isAgentCallRow(previous) { return 6 }
        if row is TimelineRowProcess || previous is TimelineRowProcess { return RiffetTranscript.blockGap }
        if isReply(row) && isReply(previous) { return RiffetTranscript.paragraphGap }
        return RiffetTranscript.blockGap
    }
    private static func isUser(_ row: any TimelineRow) -> Bool { (row as? TimelineRowSingle)?.item is TimelineItemUser }
    private static func isReply(_ row: any TimelineRow) -> Bool { (row as? TimelineRowSingle)?.item is TimelineItemAssistant }
    private static func isAgentCallRow(_ row: any TimelineRow) -> Bool {
        ((row as? TimelineRowSingle)?.item as? TimelineItemTool).map { AgentCallPresentationKt.isAgentCallToolItem(item: $0) } ?? false
    }
    private static func isAgentCallCard(_ item: any TimelineItem) -> Bool {
        (item as? TimelineItemTool).map { AgentCallPresentationKt.isAgentCallToolItem(item: $0) } ?? false
    }

    /// One-line rows sit flush (each carries its half of the row pitch); boxed cards keep a breathing gap; prose keeps a block gap around it.
    private static func spacing(for item: any TimelineItem, after previous: (any TimelineItem)?) -> CGFloat {
        // The first child follows the process header, itself a one-line row.
        guard let previous else { return isCompactRow(item) ? 0 : isAgentCallCard(item) ? 6 : RiffetTranscript.blockGap }
        if isCompactRow(item) && isCompactRow(previous) { return 0 }
        if isAgentCallCard(item) && isAgentCallCard(previous) { return 6 }
        return RiffetTranscript.blockGap
    }
    private static func isCompactRow(_ item: any TimelineItem) -> Bool {
        switch onEnum(of: item) {
        case let .tool(tool): !AgentCallPresentationKt.isAgentCallToolItem(item: tool)
        case let .thought(thought): thought.channel != .narration
        case let .activity(activity): activity.activity.kind == .backgroundTask || activity.activity.kind == .compaction
        default: false
        }
    }

    /// A Kotlin string reaches Swift as a bridged NSString, and hashing or comparing one walks it a
    /// character at a time through Unicode normalisation. Every pass hashes each entry's id several
    /// times (row cache, speeds, records), so the key is copied to native UTF-8 once per row
    /// (ios-performance.md §2.13). `utf8String` copies the bridged string in bulk; `makeContiguousUTF8`
    /// would copy it a scalar at a time.
    static func nativeKey(_ key: String) -> String {
        if key.utf8.withContiguousStorageIfAvailable({ _ in true }) == true { return key }
        if let utf8 = (key as NSString).utf8String { return String(cString: utf8) }
        var key = key
        key.makeContiguousUTF8()
        return key
    }

    /// Length prefixes keep arbitrary item keys containing separators unambiguous.
    private static func childID(role: String, row: String, item: String = "") -> String {
        "render.\(role):\(row.utf8.count):\(row):\(item.utf8.count):\(item)"
    }
}

extension ConversationRenderPlan.Entry {
    /// The timeline items this cell draws, by key: one for a single row or a process child, every
    /// member of a folded tool run or a batch of notices, none for a process header or footer.
    var itemKeys: [String] {
        switch content {
        case let .row(row): (row as? TimelineRowTrigger)?.notices.map(\.key) ?? [row.key]
        case let .toolRun(run): run.open ? [] : run.items.map(\.key)
        case let .item(item, _, _): [item.key]
        case let .mergedTools(group, _, _): group.items.map(\.key)
        case .toolDetail, .mergedDetail, .processHeader, .footer: []
        }
    }

    /// Whether this cell marks find's words in its own text: a message, an answer or a thought.
    /// Elsewhere (a tool, whose match may be in a command it does not show folded; a notice) it is tinted.
    var marksFindWords: Bool {
        let item: (any TimelineItem)?
        switch content {
        case let .item(value, _, _): item = value
        case let .row(row): item = (row as? TimelineRowSingle)?.item
        default: item = nil
        }
        return item is TimelineItemUser || item is TimelineItemAssistant || item is TimelineItemThought
    }

    /// The item at the top of this cell, a real timeline row key (find starts there); a header reads its first item.
    var readingKey: String? {
        if case let .processHeader(process, _) = content { return process.items.first?.key }
        if case let .toolRun(run) = content { return run.items.first?.key }
        return itemKeys.first
    }
}

extension ConversationRenderPlan {
    /// What can change an entry's rendering without its identity changing.
    @MainActor
    static func revision(_ entry: Entry, speed: SpeedTag?, disclosureState: ConversationDisclosureState? = nil) -> AnyHashable {
        var hasher = Hasher()
        hasher.combine(entry.topSpacing)
        switch entry.content {
        case let .row(row):
            hasher.combine(ObjectIdentifier(row as AnyObject))
            // Assistant, standalone tool, and terminal status rows display speed in their footer once settled.
            if let single = row as? TimelineRowSingle,
               (single.item is TimelineItemAssistant || single.item is TimelineItemStatus || single.item is TimelineItemTool),
               single.footer == .shown {
                hasher.combine(speed?.label ?? ""); hasher.combine(speed?.estimated ?? false)
            }
        case let .processHeader(process, open): hasher.combine(ObjectIdentifier(process)); hasher.combine(open)
        case let .toolRun(run): hasher.combine(run.open); for item in run.items { hasher.combine(ObjectIdentifier(item as AnyObject)) }
        case let .item(item, process, nested):
            hasher.combine(ObjectIdentifier(item as AnyObject))
            hasher.combine(process.turnActive)
            hasher.combine(nested)
            if item is TimelineItemTool {
                hasher.combine(disclosureState?.isItemOpen(item) ?? false)
            }
        case let .toolDetail(tool, process, nested):
            hasher.combine(ObjectIdentifier(tool))
            hasher.combine(process.turnActive)
            hasher.combine(nested)
        case let .mergedTools(group, _, nested):
            hasher.combine(nested)
            hasher.combine(group.key)
            hasher.combine(group.items.count)
            hasher.combine(group.failed)
            hasher.combine(group.running)
            hasher.combine(disclosureState?["merged.\(group.key).expanded"] == true)
            for item in group.items { hasher.combine(ObjectIdentifier(item as AnyObject)) }
        case let .mergedDetail(group, process, nested):
            hasher.combine(nested)
            hasher.combine(process.turnActive)
            hasher.combine(group.key)
            hasher.combine(group.items.count)
            hasher.combine(group.failed)
            for item in group.items { hasher.combine(ObjectIdentifier(item as AnyObject)) }
        case let .footer(process): hasher.combine(ObjectIdentifier(process)); hasher.combine(speed?.label ?? ""); hasher.combine(speed?.estimated ?? false)
        }
        return hasher.finalize()
    }
}

/// One transcript entry, as the session page and a subagent's page both draw it.
struct ConversationEntryView: View {
    let entry: ConversationRenderPlan.Entry
    let workbench: Workbench
    let projectID: String
    /// The spawning transcript when this is a subagent's page, so nested subagents resolve.
    var parentItems: [any TimelineItem]? = nil
    var speed: SpeedTag? = nil
    let toggleProcess: (TimelineRowProcess, Bool) -> Void
    var body: some View {
        switch entry.content {
        case let .row(row):
            ConversationTimelineRow(row: row, workbench: workbench, projectID: projectID, parentItems: parentItems, speed: speed).equatable()
        case let .processHeader(process, open):
            ConversationProcessHeader(row: process, workbench: workbench, open: open) { toggleProcess(process, open) }
        case let .toolRun(run):
            ConversationToolRunHeader(run: run)
        case let .item(item, process, nested):
            ConversationTimelineItem(item: item, workbench: workbench, projectID: projectID, active: process.turnActive, parentItems: parentItems, showsFooter: false, inlineToolDetail: false)
                .modifier(ConversationRunNesting(nested: nested))
        case let .toolDetail(tool, process, nested):
            ConversationToolDetailEntry(item: tool, workbench: workbench, projectID: projectID, active: process.turnActive)
                .modifier(ConversationRunNesting(nested: nested))
        case let .mergedTools(group, process, nested):
            ConversationMergedTool(group: group, workbench: workbench, projectID: projectID, active: process.turnActive, inlineDetail: false)
                .modifier(ConversationRunNesting(nested: nested))
        case let .mergedDetail(group, process, nested):
            ConversationMergedToolDetailEntry(group: group, workbench: workbench, projectID: projectID, active: process.turnActive)
                .modifier(ConversationRunNesting(nested: nested))
        case let .footer(process):
            if let answer = process.answerText { ConversationCopyActions(text: answer, endedAt: ServerTime.date(process.endedAt), speed: speed) }
        }
    }

}

/// One line naming what a run of calls did (`Run 5 · Read 1  +12 −4`), on the unified 32pt disclosure pitch
/// with its 14pt icon centred in the 16pt slot; the calls open beneath it (Android `ToolRun.kt`).
struct ConversationToolRunHeader: View {
    let run: ConversationRenderPlan.ToolRun
    @Environment(\.palette) private var palette
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight = TranscriptRowMetrics.rowHeight
    var body: some View {
        Button {
            readAction()
            withAnimation(RiffetMotion.unlessReduced(RiffetMotion.spatial, reduceMotion)) { ConversationToolRunChoices.shared[run.choiceKey] = !run.open }
        } label: {
            HStack(spacing: 0) {
                Image(systemName: ConversationToolHeader.symbol(kind: run.summary.primaryIcon))
                    .font(.system(size: iconSize)).foregroundStyle(palette.fg4)
                    .frame(width: TranscriptRowMetrics.iconSlot, height: rowHeight, alignment: .center)
                Spacer().frame(width: TranscriptRowMetrics.iconGap)
                Text(run.summary.title).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg3).lineLimit(1)
                if run.summary.totalAdded > 0 {
                    Text(verbatim: "+\(run.summary.totalAdded)").riffetFont(.monoSmall).foregroundStyle(palette.success).fixedSize()
                        .padding(.leading, TranscriptRowMetrics.badgeGap)
                }
                if run.summary.totalRemoved > 0 {
                    Text(verbatim: "−\(run.summary.totalRemoved)").riffetFont(.monoSmall).foregroundStyle(palette.danger).fixedSize()
                        .padding(.leading, TranscriptRowMetrics.badgeGap)
                }
                TranscriptChevron(open: run.open).padding(.leading, TranscriptRowMetrics.chevronGap)
                Spacer(minLength: 0)
            }
            .frame(minHeight: rowHeight).contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
        .accessibilityLabel(run.summary.title)
        .accessibilityValue(run.open ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet))
    }
}

/// A call inside an open run: it hangs off a hairline centred under the run's 16pt icon, its own icon
/// aligned to the run's 24pt text column (Android `NestedDetail`).
struct ConversationRunNesting: ViewModifier {
    let nested: Bool
    @Environment(\.palette) private var palette
    func body(content: Content) -> some View {
        if nested {
            content.padding(.leading, TranscriptRowMetrics.textColumn)
                .background(alignment: .leading) {
                    Rectangle()
                        .fill(palette.line)
                        .frame(width: TranscriptRowMetrics.hairlineWidth)
                        .padding(.leading, TranscriptRowMetrics.hairlineOffset)
                }
        } else {
            content
        }
    }
}
