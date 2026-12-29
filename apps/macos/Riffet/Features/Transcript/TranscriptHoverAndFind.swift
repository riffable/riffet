import AppKit
import Foundation
import RiffetKit

extension TranscriptController {
    // MARK: Marks

    static func assistant(_ entry: Entry) -> TimelineItemAssistant? {
        guard case let .timeline(row, _, _) = entry.source, let single = row as? TimelineRowSingle else { return nil }
        return single.item as? TimelineItemAssistant
    }

    func rowMarks(_ entry: Entry, layout: RowLayout) -> RowMarks {
        var result = markIndex.isEmpty ? RowMarks.none : markIndex.rowMarks(key: entry.key, item: Self.assistant(entry), layout: layout)
        if let shown = findShown, shown.row == entry.key {
            let text = RowText(layout)
            if let range = Self.occurrence(shown.nth, of: shown.needle, in: text.text) {
                for (block, local) in text.pieces(range) {
                    result.highlights[block.fragment, default: [:]][block.cell, default: []].append(TextHighlight(range: local, color: .yellow, markId: "", find: true))
                }
            }
        }
        return result
    }

    // MARK: Find

    /// The item key of the topmost row on screen, in the key space of the hits; nil when none is shown.
    func topItemKey() -> String? {
        let visible = table.rows(in: scrollView.contentView.bounds)
        guard visible.location != NSNotFound, visible.location < entries.count else { return nil }
        // The viewport can start with an older-page control, above the first visible message.
        for row in visible.location..<min(NSMaxRange(visible), entries.count) {
            guard case let .timeline(source, _, _) = entries[row].source else { continue }
            if let process = source as? TimelineRowProcess { return process.items.first?.key }
            if let trigger = source as? TimelineRowTrigger { return trigger.notices.first?.key }
            return entries[row].key
        }
        return nil
    }

    private static func occurrence(_ nth: Int, of needle: String, in text: NSString) -> NSRange? {
        guard !needle.isEmpty else { return nil }
        var search = NSRange(location: 0, length: text.length)
        var count = 0
        while search.length > 0 {
            let found = text.range(of: needle, options: [.caseInsensitive], range: search)
            guard found.location != NSNotFound else { return nil }
            if count == nth { return found }
            count += 1
            let next = NSMaxRange(found)
            search = NSRange(location: next, length: text.length - next)
        }
        return nil
    }

    /// The words of the occurrence on show as a quote, so the scroll reuses [quoteRect].
    func findQuote(row index: Int, nth: Int, needle: String) -> MarkQuote? {
        guard let layout = entries[index].layout else { return nil }
        let text = RowText(layout)
        guard let range = Self.occurrence(nth, of: needle, in: text.text) else { return nil }
        return MarkQuote(exact: text.text.substring(with: range), prefix: "", suffix: "", start: KotlinInt(int: Int32(range.location)), end: KotlinInt(int: Int32(NSMaxRange(range))))
    }

    /// Takes what find asks of the transcript: a new target to scroll to, or the end of it.
    func applyFind(_ state: FindState?) {
        guard let state, state.open, !state.needle.isEmpty else {
            pendingFind = nil
            if findShown != nil || findHeld != nil {
                findShown = nil
                findHeld = nil
                refreshMarks()
            }
            return
        }
        if let shown = findShown, shown.needle != state.needle {
            findShown = nil
            findHeld = nil
            refreshMarks()
        }
        guard let target = state.target, target.request != findHandled else { return }
        findHandled = target.request
        pendingFind = target
        findNeedle = state.needle
        landFind()
    }

    /// Scrolls to the pending target once its row is among the rows held, then highlights it.
    func landFind() {
        guard let target = pendingFind, revealed, let found = findRow?(target.key),
              entries.contains(where: { $0.key == found.row }) else { return }
        pendingFind = nil
        let nth = Int(target.nth), needle = findNeedle
        // [nth] counts within the target item. A row holding several items (a process, a batch of
        // notices) runs their texts together, where that nth could be an earlier item's: the item
        // flashes instead of the wrong words being marked.
        guard found.item == nil else {
            findShown = nil
            findHeld = found.row
            refreshMarks()
            settle(on: found.row, item: found.item, quote: nil)
            return
        }
        findShown = (found.row, nth, needle)
        let index = entries.firstIndex(where: { $0.key == found.row })
        findHeld = index.flatMap { findQuote(row: $0, nth: nth, needle: needle) } == nil ? found.row : nil
        refreshMarks()
        settle(on: found.row, item: nil, quote: nil, find: (nth, needle))
    }

    /// The marks changed: every row view the table holds shows the new ones.
    func refreshMarks() {
        table.enumerateAvailableRowViews { rowView, row in
            guard row < entries.count, let layout = entries[row].layout,
                  let cell = rowView.view(atColumn: 0) as? TranscriptCell else { return }
            cell.applyMarks(rowMarks(entries[row], layout: layout))
            cell.holdTint(entries[row].key == findHeld)
        }
    }

    /// What the menu of fragment [index] of row [key] needs to save the picture or file its process
    /// item shows; nil outside a process item, or where the transcript does not mark.
    func assetContext(row key: String, fragment index: Int) -> (item: any TimelineItem, marks: [Mark], perform: (MarkCommand) -> Void)? {
        guard let perform = actions.mark, let entry = entries.first(where: { $0.key == key }), let layout = entry.layout,
              let span = layout.items.first(where: { $0.fragments.contains(index) }), MarksStore.markable(span.item) else { return nil }
        return (span.item, markIndex.marks(for: span.item), perform)
    }

    func markContext(row key: String) -> TranscriptMarkContext? {
        guard let perform = actions.mark, let entry = entries.first(where: { $0.key == key }),
              let item = Self.assistant(entry), MarksStore.markable(item) else { return nil }
        return TranscriptMarkContext(item: item, marks: markIndex.marks(for: item), perform: perform)
    }

    /// The finished answer of row [key] for 导出为图片, with the question that started its turn when
    /// that is loaded; nil for any other row, or where the transcript does not export.
    func shareAnswer(row key: String) -> ShareSource? {
        guard let entry = entries.first(where: { $0.key == key }) else { return nil }
        if let item = Self.assistant(entry), MarksStore.markable(item) {
            return shareSource(row: key, kind: .message, text: item.text)
        }
        // A turn without a final answer keeps its prose on the process or result carrying its footer.
        if case let .timeline(row, _, _) = entry.source,
           let answer = (row as? TimelineRowSingle)?.answerText ?? (row as? TimelineRowProcess)?.answerText, !answer.isEmpty {
            return shareSource(row: key, kind: .message, text: answer)
        }
        return nil
    }

    /// [text] of row [key] for 导出图片, dated by the row's message or, in a process block, by the
    /// turn it ended.
    func shareSource(row key: String, kind: ShareSource.Kind, text: String) -> ShareSource? {
        guard actions.exportImage != nil, let index = entries.firstIndex(where: { $0.key == key }) else { return nil }
        var at: Date?
        if case let .timeline(row, _, _) = entries[index].source {
            if let single = row as? TimelineRowSingle { at = ServerTime.date(single.item.event.createdAt) }
            else if let process = row as? TimelineRowProcess { at = process.endedAt.flatMap(ServerTime.date) }
        }
        var runId: String?
        var fullText: String?
        if case let .timeline(row, _, _) = entries[index].source {
            let turnKey = (row as? TimelineRowSingle)?.turnKey ?? (row as? TimelineRowProcess)?.turnKey
            runId = turnKey.flatMap { runIdFromTurnKey(turnKey: $0) }
            if kind == .span { fullText = Self.assistant(entries[index])?.text ?? Self.answer(of: row)?.text }
        }
        var question: String?
        if kind == .message {
            for entry in entries[..<index].reversed() {
                guard case let .timeline(row, _, _) = entry.source, let single = row as? TimelineRowSingle,
                      let user = single.item as? TimelineItemUser else { continue }
                question = user.text
                break
            }
        }
        var source = ShareSource(kind: kind, text: text, projectId: feed?.projectId, at: at, fullText: fullText, runId: runId, prompt: { [question] in (question, nil) })
        if kind == .message {
            source.messages = { [entries] in
                entries.compactMap { entry in
                    guard case let .timeline(row, _, _) = entry.source else { return nil }
                    if let user = (row as? TimelineRowSingle)?.item as? TimelineItemUser {
                        return ShareSource.Message(text: user.text, user: true, current: false)
                    }
                    if entry.key == key { return ShareSource.Message(text: text, user: false, current: true) }
                    guard let settled = Self.answer(of: row) else { return nil }
                    return ShareSource.Message(text: settled.text, user: false, current: false)
                }
            }
        }
        return source
    }

    /// The settled answer of [row] and its run: what a plugin command runs on and a result is matched by.
    nonisolated static func answer(of row: any TimelineRow) -> (text: String, runId: String?)? {
        switch onEnum(of: row) {
        case let .single(single):
            guard single.settled, !(single.item is TimelineItemUser) else { return nil }
            let text = single.answerText ?? (single.item as? TimelineItemAssistant)?.text
            return text.map { ($0, runIdFromTurnKey(turnKey: single.turnKey)) }
        case let .process(process):
            guard process.settled, let text = process.answerText else { return nil }
            return (text, runIdFromTurnKey(turnKey: process.turnKey))
        default:
            return nil
        }
    }

    /// Runs the message command [id] on the answer of row [key], when it has one a command can take.
    func runMessageCommand(_ id: String, row key: String) {
        guard let entry = entries.first(where: { $0.key == key }), case let .timeline(row, _, _) = entry.source,
              let answer = Self.answer(of: row) else { return }
        actions.runMessageCommand(id, answer.text, answer.runId)
    }

    /// Whether the answer of row [key] can take a message command: settled, not empty, within the budget.
    func takesMessageCommands(row key: String) -> Bool {
        guard !actions.messageCommands.isEmpty, let entry = entries.first(where: { $0.key == key }), case let .timeline(row, _, _) = entry.source,
              let answer = Self.answer(of: row) else { return false }
        return !answer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && answer.text.utf16.count <= Int(BudgetsKt.PLUGIN_COMMAND_BUDGET_MESSAGE_CHARS)
    }

    /// Opens 导出图片 once the menu that asked for it has closed.
    func exportImage(_ source: ShareSource) {
        DispatchQueue.main.async { [weak self] in self?.actions.exportImage?(source) }
    }

    func restoreInput(row key: String) -> (() -> Void)? {
        guard let restore = actions.restoreInput,
              let entry = entries.first(where: { $0.key == key }),
              case let .timeline(row, _, _) = entry.source,
              let single = row as? TimelineRowSingle, let user = single.item as? TimelineItemUser,
              let run = user.run, SessionComposerKt.canRestoreUnsentMessage(run: run),
              user.failureShown || TimelineFormatKt.presentSendFailure(run: run) == nil else { return nil }
        return { restore(run) }
    }

    // MARK: Hover and clock

    func handleMouseExited() {
        updateChapterEmphasis()
        setHoverTarget(nil)
        showTip(nil, for: nil)
        restFooter(on: nil, moved: true)
        if let shown = cursorShown, shown !== NSCursor.arrow { NSCursor.arrow.set() }
        cursorShown = nil
    }

    /// Hover for the fragment under the pointer, from the list's one tracking area.
    /// The cursor changes only when the pointer moves: setting it is expensive
    /// with a customised system pointer, and content scrolling under a still pointer needs none.
    func updateHover(_ location: NSPoint?, moved: Bool = false) {
        guard !covered else {
            setHoverTarget(nil)
            restFooter(on: nil, moved: true)
            showTip(nil, for: nil)
            cursorShown = nil
            return
        }
        updateChapterEmphasis(location)
        guard let window = view.window else { return setHoverTarget(nil) }
        let point = location ?? window.mouseLocationOutsideOfEventStream
        let localInView = view.convert(point, from: nil)
        guard scrollView.bounds.contains(scrollView.convert(point, from: nil)), let superview = table.superview else {
            setHoverTarget(nil)
            restFooter(on: nil, moved: true)
            return
        }
        // Floating overlays above the transcript (composer dock + anchored overlays at the bottom,
        // plus our own chrome subviews) own the pointer over their region. Check their bounds
        // directly instead of walking the full SwiftUI window tree on every scroll frame.
        let overlayTop = view.bounds.height - bottomInset - aboveOverlayHeight
        let overBottomOverlay = (bottomInset + aboveOverlayHeight) > 0 && localInView.y >= overlayTop
        let overChrome = showsChrome && (
            (back.shown && back.frame.contains(localInView))
                || (interactionPill.shown && interactionPill.frame.contains(localInView))
                || (!rail.isHidden && rail.alphaValue > 0.01 && rail.frame.contains(localInView))
                || (!handle.isHidden && handle.frame.contains(localInView))
                || (!chapters.isHidden && chapterClip.frame.contains(localInView) && chapters.bounds.contains(chapters.convert(point, from: nil)))
        )
        // Top floating notices / FindBar live near the top edge; only check window hit-test there on pointer move.
        let overTopOverlay = moved && (localInView.y < 140 || findProvider?() != nil) && {
            guard let contentView = window.contentView,
                  let topHit = contentView.hitTest(contentView.convert(point, from: nil)) else { return false }
            return !topHit.isDescendant(of: scrollView)
        }()
        if overBottomOverlay || overChrome || overTopOverlay {
            setHoverTarget(nil)
            restFooter(on: nil, moved: true)
            showTip(nil, for: nil)
            cursorShown = nil
            return
        }
        // Single table hit-test, walked once to detect the interaction host, hover target and tooltip.
        let hitView = table.hitTest(superview.convert(point, from: nil))
        if let host = interactionHost, let hitView, hitView.isDescendant(of: host) {
            setHoverTarget(nil)
            restFooter(on: nil, moved: true)
            showTip(nil, for: nil)
            cursorShown = nil
            return
        }
        restFooter(on: footerKey(at: point), moved: moved)
        var target: (NSView & HoverTarget)?
        var help: String?
        var helpView: NSView?
        var cursorView = hitView
        while let current = cursorView, current !== table {
            if target == nil, let candidate = current as? (NSView & HoverTarget) {
                target = candidate
            }
            if moved, help == nil, let fragmentHelp = (current as? FragmentView)?.help {
                help = fragmentHelp
                helpView = current
            }
            if target != nil && (!moved || help != nil) { break }
            cursorView = current.superview
        }
        setHoverTarget(target)
        guard moved else { return }
        // Only on pointer moves: changing the tooltip re-sets the cursor, too costly while scrolling.
        showTip(help, for: helpView)
        let cursor = target.map { $0.cursor(at: $0.convert(point, from: nil)) } ?? .arrow
        if cursor !== cursorShown {
            cursor.set()
            cursorShown = cursor
        }
    }

    /// A footer's invisible padding may cross into the next row's gap. Check only nearby,
    /// already materialised cells, keeping the current target when padded regions overlap.
    private func footerKey(at windowPoint: NSPoint) -> String? {
        let point = table.convert(windowPoint, from: nil)
        let above = style.rhythm.footerHoverPadding
        let below = style.rhythm.block
        let rows = table.rows(in: CGRect(x: table.bounds.minX, y: point.y - below, width: table.bounds.width, height: above + below))
        guard rows.location != NSNotFound, rows.length > 0, rows.location < entries.count else { return nil }
        let end = rows.location + min(rows.length, entries.count - rows.location)
        var first: String?
        var resting: String?
        for row in rows.location..<end {
            guard let cell = table.view(atColumn: 0, row: row, makeIfNecessary: false) as? TranscriptCell,
                  cell.showsFooter(at: windowPoint) else { continue }
            let key = entries[row].key
            if key == hoveredRow { return key }
            if key == restingRow { resting = key }
            if first == nil { first = key }
        }
        return resting ?? first
    }

    /// The prose, its navigation and their narrow connecting gutter are one hover region.
    func updateChapterEmphasis(_ location: NSPoint? = nil) {
        guard let window = view.window, let key = chapters.ownerKey, key == chapterRowKey,
              let index = chapterRowIndex, entries.indices.contains(index), entries[index].key == key,
              let body = entries[index].layout?.answerBody,
              let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TranscriptCell else {
            chapters.emphasized = false
            return
        }
        let prose = view.convert(body, from: cell)
        let navigation = view.convert(chapters.bounds, from: chapters)
        let region = prose.union(navigation).intersection(view.convert(scrollView.contentView.bounds, from: scrollView.contentView))
        let point = view.convert(location ?? window.mouseLocationOutsideOfEventStream, from: nil)
        chapters.emphasized = region.contains(point)
    }

    /// How long the pointer stays still on a footer's line before its time and actions appear.
    private static let footerRest: TimeInterval = 0.15

    /// A footer shows once the pointer has rested on its line for `footerRest`, and hides as soon
    /// as the pointer leaves it. Moving along the line starts the wait again; scrolling does not.
    private func restFooter(on key: String?, moved: Bool) {
        guard let key else {
            restTimer?.invalidate()
            restTimer = nil
            restingRow = nil
            setHoveredRow(nil)
            return
        }
        if key == hoveredRow { return }
        if hoveredRow != nil { setHoveredRow(nil) }
        if key == restingRow, !moved { return }
        restingRow = key
        restTimer?.invalidate()
        restTimer = Timer.scheduledTimer(withTimeInterval: Self.footerRest, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.restingRow == key else { return }
                self.restingRow = nil
                self.restTimer = nil
                self.setHoveredRow(key)
            }
        }
    }

    private func setHoveredRow(_ key: String?) {
        guard key != hoveredRow else { return }
        hoveredRow = key
        for cell in visibleCells() { cell.rowHovered = cell.key == key }
    }

    /// The newest row keeps its footer on screen: its time, speed and copy are what one reaches for.
    func pinsFooter(_ row: Int) -> Bool {
        row == entries.lastIndex { $0.key != "§bottom" && $0.key != "§interaction" }
    }

    /// The app's tooltip for a fragment (`FragmentView.help`); one tracking area serves the list.
    func showTip(_ text: String?, for view: NSView?) {
        if let owner = tipOwner, owner.view !== view || owner.text != text {
            TipCenter.shared.leave(owner.id)
            tipOwner = nil
        }
        guard let text, let view, let window = view.window else { return }
        let owner = tipOwner ?? (view, text, UUID())
        tipOwner = owner
        TipCenter.shared.hover(owner.id, content: TipContent(text), anchor: window.convertToScreen(view.convert(view.bounds, to: nil)))
    }

    /// A relayout hands the row's views to other fragments: the view under the pointer may now be
    /// another one, and the one that was lit may show something else.
    func rehover() {
        let previous = hoverTarget
        hoverTarget = nil
        updateHover(nil)
        if let previous, previous !== hoverTarget { previous.setHovered(false) }
    }

    func setHoverTarget(_ target: (NSView & HoverTarget)?) {
        guard target !== hoverTarget else { return }
        hoverTarget?.setHovered(false)
        target?.setHovered(true)
        hoverTarget = target
    }

    func updateClock() {
        let needed = entries.contains { $0.layout?.ticking == true }
        if needed, clock == nil {
            clock = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.visibleCells().forEach { $0.tick() } }
            }
        } else if !needed {
            clock?.invalidate()
            clock = nil
        }
    }

    // MARK: Bench

    func debugDump() -> String {
        var out = "clip=\(scrollView.contentView.bounds) table=\(table.frame.size) rows=\(entries.count)\n"
        let visible = table.rows(in: scrollView.contentView.bounds)
        for row in max(0, min(visible.location, entries.count - 4))..<entries.count {
            let entry = entries[row]
            let rect = table.rect(ofRow: row)
            let rowView = table.rowView(atRow: row, makeIfNecessary: false)
            let misplaced = rowView.map { abs($0.frame.minY - rect.minY) > 0.5 || abs($0.frame.height - rect.height) > 0.5 } ?? false
            out += "\(misplaced ? "!! " : "")row \(row) key=\(entry.key.prefix(60)) entryH=\(entry.height) layoutH=\(entry.layout?.height ?? -1) rect=\(rect) rowView=\(rowView?.frame ?? .zero)\n"
            if let cell = table.view(atColumn: 0, row: row, makeIfNecessary: false) as? TranscriptCell {
                out += "  cell frame=\(cell.frame) subviews=\(cell.subviews.count) \(cell.debugShown)\n"
            }
            for (i, f) in (entry.layout?.fragments ?? []).enumerated().suffix(12) {
                out += "  f\(i) \(String(describing: f.kind).prefix(60)) \(f.frame)\n"
            }
        }
        return out
    }

    private var benchRevealed: Bool { revealed }
    private var benchRows: Int { entries.count }

    /// The [index]th disclosure counted from the end, scrolled into view.
    private func benchDisclosure(_ index: Int) -> (String, TranscriptAction)? {
        var found: [(String, TranscriptAction)] = []
        for entry in entries.reversed() {
            for fragment in entry.layout?.fragments ?? [] {
                guard case let .disclosure(spec) = fragment.kind else { continue }
                switch spec.action {
                case .toggleProcess, .toggle: found.append((entry.key, spec.action))
                default: continue
                }
            }
            if found.count > index { break }
        }
        guard found.indices.contains(index) else { return nil }
        let (key, action) = found[index]
        scroll(to: key, center: false, animated: false)
        return (key, action)
    }

    private func benchSetTail(_ tail: (any TimelineRow)?) {
        benchTail = tail
        requestBuild()
    }

    private var benchEvent: ProjectedEvent? {
        for entry in entries.reversed() {
            if case let .timeline(row, _, _) = entry.source, let single = row as? TimelineRowSingle { return single.item.event }
        }
        return nil
    }
}

extension TranscriptController: TranscriptBenchTarget {
    var benchSessionId: String? { feed?.sessionId }
    var benchScrollView: NSScrollView? { scrollView }
    var benchReady: Bool { benchRevealed && benchRows > 0 }
    var benchRowCount: Int { benchRows }

    func benchToggle(_ index: Int) -> Bool {
        guard let (key, action) = benchDisclosure(index) else { return false }
        perform(action, row: key)
        return true
    }

    func benchStream(text: String, chunk: Int, interval: Double) async {
        guard let event = benchEvent else { return }
        var end = text.startIndex
        while end < text.endIndex {
            end = text.index(end, offsetBy: chunk, limitedBy: text.endIndex) ?? text.endIndex
            let item = TimelineItemAssistant(key: "bench-stream", text: String(text[..<end]), event: event, phase: nil)
            let settled = end == text.endIndex
            benchSetTail(TimelineRowSingle(key: "bench-stream", item: item, turnKey: "bench-stream", settled: settled, footer: settled ? .shown : .held, answerText: nil, stopped: false))
            try? await Task.sleep(for: .seconds(interval))
        }
        try? await Task.sleep(for: .milliseconds(300))
        benchSetTail(nil)
    }
}
