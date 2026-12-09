import SwiftUI
import RiffetKit

/// Native scroll rows, with process children at the same lazy-layout level as their header.
/// Entries retain immutable DTO references; generating a plan never parses or copies message text.
enum ConversationRenderPlan {
    enum Content {
        case row(any TimelineRow)
        case processHeader(TimelineRowProcess, open: Bool)
        case item(any TimelineItem, process: TimelineRowProcess)
        /// Adjacent completed tool calls sharing a `mergeKey`, drawn as one `×N` row.
        case mergedTools(ToolRunGroupEntryMerged, process: TimelineRowProcess)
        case footer(TimelineRowProcess)
    }

    struct Entry: Identifiable {
        let id: String
        let rowKey: String
        let topSpacing: CGFloat
        var isLastInRow: Bool
        let content: Content
    }

    @MainActor
    static func entries(rows: [any TimelineRow], compactAbove: [Bool], expanded: [String: Bool], focusedRow: String?, root: String? = nil) -> [Entry] {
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
                if open { appendChildren(of: process, key: key, root: root, to: &result) }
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

    /// The process's items, one cell each, straight under its header: on the phone a run of calls has no line
    /// of its own (DECISIONS 2026-12-09); adjacent calls sharing a `mergeKey` still read as one `×N` row.
    @MainActor
    private static func appendChildren(of process: TimelineRowProcess, key: String, root: String?, to result: inout [Entry]) {
        let items = Array(process.items)
        let stale = !process.turnActive
        var previous: (any TimelineItem)?
        var index = 0
        func child(_ item: any TimelineItem) {
            result.append(Entry(id: childID(role: "item", row: key, item: item.key), rowKey: key, topSpacing: spacing(for: item, after: previous),
                                isLastInRow: false, content: .item(item, process: process)))
            previous = item
        }
        while index < items.count {
            let end = toolRunEnd(items, from: index)
            guard end > index else { child(items[index]); index += 1; continue }
            let members = Array(items[index..<end])
            let tools = members.compactMap { $0 as? TimelineItemTool }
            let presentations = Dictionary(tools.map { ($0.key, ConversationToolPresentations.value(item: $0, root: root, stale: stale)) }, uniquingKeysWith: { first, _ in first })
            for entry in groupAdjacentToolRunEntries(entries: members, root: root, stale: stale, presentationsByKey: presentations) {
                switch onEnum(of: entry) {
                case let .single(single): child(single.item)
                case let .merged(merged):
                    result.append(Entry(id: childID(role: "merged", row: key, item: merged.key), rowKey: key, topSpacing: spacing(for: merged.items[0], after: previous),
                                        isLastInRow: false, content: .mergedTools(merged, process: process)))
                    previous = merged.items.last
                }
            }
            index = end
        }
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
        if row is TimelineRowProcess || previous is TimelineRowProcess { return RiffetTranscript.blockGap }
        if isReply(row) && isReply(previous) { return RiffetTranscript.paragraphGap }
        return RiffetTranscript.blockGap
    }
    private static func isUser(_ row: any TimelineRow) -> Bool { (row as? TimelineRowSingle)?.item is TimelineItemUser }
    private static func isReply(_ row: any TimelineRow) -> Bool { (row as? TimelineRowSingle)?.item is TimelineItemAssistant }

    /// One-line rows sit flush (each carries its half of the row pitch); prose keeps a block gap around it.
    private static func spacing(for item: any TimelineItem, after previous: (any TimelineItem)?) -> CGFloat {
        // The first child follows the process header, itself a one-line row.
        guard let previous else { return isCompactRow(item) ? 0 : RiffetTranscript.blockGap }
        return isCompactRow(item) && isCompactRow(previous) ? 0 : RiffetTranscript.blockGap
    }
    private static func isCompactRow(_ item: any TimelineItem) -> Bool {
        switch onEnum(of: item) {
        case .tool: true
        case let .thought(thought): thought.channel != .narration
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
        case let .item(item, _): [item.key]
        case let .mergedTools(group, _): group.items.map(\.key)
        case .processHeader, .footer: []
        }
    }

    /// Whether this cell marks find's words in its own text: a message, an answer or a thought.
    /// Elsewhere (a tool, whose match may be in a command it does not show folded; a notice) it is tinted.
    var marksFindWords: Bool {
        let item: (any TimelineItem)?
        switch content {
        case let .item(value, _): item = value
        case let .row(row): item = (row as? TimelineRowSingle)?.item
        default: item = nil
        }
        return item is TimelineItemUser || item is TimelineItemAssistant || item is TimelineItemThought
    }

    /// The item at the top of this cell, a real timeline row key (find starts there); a header reads its first item.
    var readingKey: String? {
        if case let .processHeader(process, _) = content { return process.items.first?.key }
        return itemKeys.first
    }
}

extension ConversationRenderPlan {
    /// What can change an entry's rendering without its identity changing.
    static func revision(_ entry: Entry, speed: SpeedTag?) -> AnyHashable {
        var hasher = Hasher()
        switch entry.content {
        case let .row(row):
            hasher.combine(ObjectIdentifier(row as AnyObject))
            // Only a terminal result's footer draws the speed. Speeds arrive with the runs, after the
            // rows: in every row's revision, they reconfigured and refitted each answer once per open.
            if let single = row as? TimelineRowSingle, single.item is TimelineItemStatus, single.footer == .shown {
                hasher.combine(speed?.label ?? ""); hasher.combine(speed?.estimated ?? false)
            }
        case let .processHeader(process, open): hasher.combine(ObjectIdentifier(process)); hasher.combine(open)
        case let .item(item, process): hasher.combine(ObjectIdentifier(item as AnyObject)); hasher.combine(process.turnActive)
        case let .mergedTools(group, _): hasher.combine(group.key); hasher.combine(group.items.count); hasher.combine(group.failed); for item in group.items { hasher.combine(ObjectIdentifier(item as AnyObject)) }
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
        case let .item(item, process):
            ConversationTimelineItem(item: item, workbench: workbench, projectID: projectID, active: process.turnActive, parentItems: parentItems, showsFooter: false)
        case let .mergedTools(group, _):
            ConversationMergedTool(group: group, workbench: workbench, projectID: projectID)
        case let .footer(process):
            if let answer = process.answerText { ConversationCopyActions(text: answer, endedAt: ServerTime.date(process.endedAt), speed: speed) }
        }
    }

}
