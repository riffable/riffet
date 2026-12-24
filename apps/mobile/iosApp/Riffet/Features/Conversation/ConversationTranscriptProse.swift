import SwiftUI
import UIKit

// MARK: - Prose rows (ios-performance.md §2.16)

extension ConversationTranscriptList.Controller {
    private var proseWidth: CGFloat { TranscriptLayout.columnWidth(collection.bounds.width) }

    private func currentProseStyle() -> TranscriptProseStyle? {
        guard let origin = configuration.origin else { return nil }
        let codeTheme = configuration.codeTheme
        let palette = hostingEnvironment.values.palette
        if let proseStyle, proseStyle.revision == environmentRevision, proseStyle.codeTheme == codeTheme?.id, proseStyle.palette == palette.id { return proseStyle.style }
        let style = TranscriptProseStyle(palette: palette, codeTheme: codeTheme ?? RiffetCodeThemeCatalog.resolve(selection: "auto", uiThemeId: palette.id),
                                         traits: collection.traitCollection, origin: origin, viewportHeight: viewportHeight ?? collection.bounds.height)
        proseStyle = (environmentRevision, codeTheme?.id, palette.id, style)
        return style
    }

    private func proseFingerprint(_ row: ConversationTranscriptList.Row, width: CGFloat, style: TranscriptProseStyle) -> String {
        "\(row.revision)|\(row.prose?.top ?? 0)|\(Int(width))|\(style.key)"
    }

    /// The row's layout at the current width: the one laid out for it, or laid out now (a row the list
    /// must show at once). `stale` allows the last layout of this row when the current one is on the
    /// layout queue, so a streaming reply keeps its text until the longer version is ready.
    func proseLayout(_ row: ConversationTranscriptList.Row, allowStale: Bool) -> TranscriptProseLayout? {
        guard let content = row.prose, let style = currentProseStyle() else { return nil }
        let width = proseWidth
        guard width > 0 else { return nil }
        let fingerprint = proseFingerprint(row, width: width, style: style)
        if let entry = proseLayouts[row.id] {
            if entry.fingerprint == fingerprint { return entry.layout }
            if allowStale, entry.layout.width == width {
                queueProse([(row.id, content, fingerprint)], style: style, width: width)
                return entry.layout
            }
        }
        let layout = TranscriptProse.layout(content, width: width, style: style)
        storeProse(row.id, fingerprint: fingerprint, layout: layout)
        return layout
    }

    private func storeProse(_ id: String, fingerprint: String, layout: TranscriptProseLayout) {
        let cost = max(1, layout.copyText.utf16.count * 64)
        if let old = proseLayouts.updateValue((fingerprint, layout, cost), forKey: id) { proseCost -= old.cost }
        proseCost += cost
        // Only pre-insertion measurement seeds the layout directly. Once inserted, the
        // layout adopts the height and compensates the viewport in one invalidation.
        measuredFingerprints[id] = nil
        trimProse()
    }

    /// Keeps laid-out rows within their share of the text budget, dropping those farthest from the reader.
    /// Rows on screen and within reach of it (`scheduleProse`'s window) stay, over budget if need be:
    /// dropping them would lay them out again on the next scroll, and again after that.
    private func trimProse() {
        let budget = CacheRegistry.Budget.proseLayouts / 2
        guard proseCost > max(budget, proseTrimFloor + budget / 4) else { return }
        let around = viewport.insetBy(dx: 0, dy: -3 * max(collection.bounds.height, 1))
        let kept = Set((layout.layoutAttributesForElements(in: around) ?? []).compactMap { dataSource.itemIdentifier(for: $0.indexPath) })
        let visible = collection.indexPathsForVisibleItems.map(\.item)
        let center = visible.isEmpty ? orderedIDs.count : visible.reduce(0, +) / visible.count
        var index: [String: Int] = [:]
        for (i, id) in orderedIDs.enumerated() { index[id] = i }
        let farthest = proseLayouts.keys.sorted { abs((index[$0] ?? Int.max / 2) - center) > abs((index[$1] ?? Int.max / 2) - center) }
        for id in farthest where proseCost > budget * 3 / 4 && !kept.contains(id) {
            if let entry = proseLayouts.removeValue(forKey: id) { proseCost -= entry.cost }
        }
        proseTrimFloor = proseCost > budget ? proseCost : 0
    }

    func configureProse(_ cell: TranscriptProseCell, row: ConversationTranscriptList.Row) {
        guard let content = row.prose else { return }
        cell.backgroundConfiguration = .clear()
        let prose = cell.prose
        prose.actions = configuration.proseActions
        prose.environment = hostingEnvironment
        prose.probe = configuration.probe
        prose.onRead = { [weak self] id in self?.beginReading(id) }
        prose.onResized = { [weak self] id, resized in self?.proseResized(id, resized) }
        prose.onCodeToggled = { [weak self] id in self?.relayoutProse(id) }
        guard let layout = proseLayout(row, allowStale: true) else { return }
        prose.apply(layout, row: row.id, highlight: content.highlight, palette: hostingEnvironment.values.palette)
        proseShown(row.id, layout)
    }

    /// A prose layout went on screen: fetch what it drew without (formulas, highlighting).
    private func proseShown(_ id: String, _ layout: TranscriptProseLayout) {
        if let pending = layout.pendingFormulas.first(where: { !requestedFormulas.contains($0) }) { renderFormulas(for: id, starting: pending, in: layout) }
        if layout.pendingHighlights.contains(where: { !requestedHighlights.contains($0.hashValue) }) { renderHighlights(for: id, in: layout) }
    }

    private func dropProse(_ id: String) {
        if let entry = proseLayouts.removeValue(forKey: id) { proseCost -= entry.cost }
    }

    /// Lays a row out again now, in place: a code block was expanded or collapsed, formulas arrived.
    private func relayoutProse(_ id: String) {
        guard active else { return }
        // Advance applied generation and drop any stale pending job so an in-flight background layout
        // from before this synchronous relayout cannot overwrite it when it returns to the main queue.
        let generation = (proseNextGeneration[id] ?? 0) + 1
        proseNextGeneration[id] = generation
        proseAppliedGeneration[id] = generation
        prosePending.removeValue(forKey: id)
        dropProse(id)
        guard let row = rowsByID[id], let path = dataSource.indexPath(for: id),
              let cell = collection.cellForItem(at: path) as? TranscriptProseCell, cell.prose.rowID == id,
              let layout = proseLayout(row, allowStale: false) else { return }
        cell.prose.apply(layout, row: id, highlight: row.prose?.highlight, palette: hostingEnvironment.values.palette)
        updateVisibleProse(cell)
        proseShown(id, layout)
        contentHeightChanged(id, layout.height)
    }

    /// Highlights a row's code blocks off the main thread, then lays the row out again on the layout
    /// queue. Waits a moment first, as `ConversationCode` does: a block still streaming is not highlighted
    /// at every revision.
    private func renderHighlights(for id: String, in layout: TranscriptProseLayout) {
        let missing = layout.pendingHighlights.filter { !requestedHighlights.contains($0.hashValue) }
        requestedHighlights.formUnion(missing.map(\.hashValue))
        let token = lifetime
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(100))
            var any = false
            for request in missing {
                guard let self, self.lifetime == token else { return }
                // Superseded (the block grew) or scrolled away: let a later layout ask again.
                guard self.proseLayouts[id]?.layout.pendingHighlights.contains(request) == true else { self.requestedHighlights.remove(request.hashValue); continue }
                if await ConversationSyntax.shared.highlight(request.text, language: request.language) != nil { any = true }
            }
            guard any, let self, self.active, self.lifetime == token, let row = self.rowsByID[id], let content = row.prose,
                  let style = self.currentProseStyle() else { return }
            let width = self.proseWidth
            self.queueProse([(id, content, self.proseFingerprint(row, width: width, style: style))], style: style, width: width, replacing: true)
        }
    }

    /// A prose cell moved what is below a hosted block that settled to a new height (`TranscriptProseView`).
    /// The cell has the layout already, including one being prepared and not on screen yet.
    private func proseResized(_ id: String, _ resized: TranscriptProseLayout) {
        guard active else { return }
        if let entry = proseLayouts[id], entry.layout.width == resized.width { proseLayouts[id] = (entry.fingerprint, resized, entry.cost) }
        contentHeightChanged(id, resized.height)
    }

    /// Asks for a row's inline formulas once; the row is laid out again when they arrive.
    private func renderFormulas(for id: String, starting first: ConversationInlineMathRequest, in layout: TranscriptProseLayout) {
        let missing = layout.pendingFormulas.filter { !requestedFormulas.contains($0) }
        requestedFormulas.formUnion(missing)
        let token = lifetime
        Task { @MainActor [weak self] in
            var any = false
            for request in missing where await ConversationInlineMathRenderer.shared.image(request) != nil { any = true }
            guard any, let self, self.lifetime == token else { return }
            self.relayoutProse(id)
        }
    }

    /// Lays out on the layout queue the prose rows within a few screens of the viewport that have no layout
    /// at this width yet, nearest first, so a row is ready before it scrolls in.
    func scheduleProse() {
        guard active, !proseScheduled else { return }
        proseScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self, self.active else { return }
            self.proseScheduled = false
            guard let style = self.currentProseStyle() else { return }
            let width = self.proseWidth
            guard width > 0 else { return }
            let screen = max(self.collection.bounds.height, 1)
            let around = self.viewport.insetBy(dx: 0, dy: -3 * screen)
            let middle = self.viewport.midY
            let attributes = (self.layout.layoutAttributesForElements(in: around) ?? []).sorted { abs($0.frame.midY - middle) < abs($1.frame.midY - middle) }
            var jobs: [(String, TranscriptProseContent, String)] = []
            for attribute in attributes {
                guard let id = self.dataSource.itemIdentifier(for: attribute.indexPath), let row = self.rowsByID[id], let content = row.prose else { continue }
                let fingerprint = self.proseFingerprint(row, width: width, style: style)
                if self.proseLayouts[id]?.fingerprint == fingerprint { continue }
                jobs.append((id, content, fingerprint))
            }
            self.queueProse(jobs, style: style, width: width)
        }
    }

    /// `replacing` lays out again rows whose layout is current: what they drew without has arrived.
    /// Coalesces per row id so fast streaming keeps at most one layout job in flight and one latest pending
    /// revision, applying each finished layout in order instead of piling up or discarding superseded frames.
    private func queueProse(_ jobs: [(String, TranscriptProseContent, String)], style: TranscriptProseStyle, width: CGFloat, replacing: Bool = false) {
        guard !jobs.isEmpty else { return }
        Self.proseQueue.maxConcurrentOperationCount = IOSTempo.shared.recommendedLayoutConcurrency
        for (id, content, fingerprint) in jobs {
            if !replacing {
                if proseLayouts[id]?.fingerprint == fingerprint { continue }
                if prosePending[id]?.fingerprint == fingerprint { continue }
                if proseInFlightFingerprints[id] == fingerprint && prosePending[id] == nil { continue }
            }
            let generation = (proseNextGeneration[id] ?? 0) + 1
            proseNextGeneration[id] = generation
            let job = PendingProseJob(content: content, fingerprint: fingerprint, style: style, width: width, replacing: replacing, generation: generation)
            if proseInFlight.contains(id) {
                prosePending[id] = job
            } else {
                startProseJob(id: id, job: job)
            }
        }
    }

    private func startProseJob(id: String, job: PendingProseJob) {
        proseInFlight.insert(id)
        proseInFlightFingerprints[id] = job.fingerprint
        let token = lifetime
        // Fan out prose layouts across the bounded concurrent pool (up to 3 workers on A18 Pro)
        // so initial open and history prepends prepare multiple replies in parallel.
        Self.proseQueue.addOperation { [weak self] in
            let layout = TranscriptProse.layout(job.content, width: job.width, style: job.style)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.proseInFlight.remove(id)
                self.proseInFlightFingerprints.removeValue(forKey: id)
                let nextPending = self.prosePending.removeValue(forKey: id)
                guard self.active, self.lifetime == token, let row = self.rowsByID[id], row.prose != nil,
                      let current = self.currentProseStyle() else { return }
                let matchesCurrent = self.proseFingerprint(row, width: self.proseWidth, style: current) == job.fingerprint
                let sameMetrics = Int(self.proseWidth) == Int(job.width) && current.key == job.style.key
                let newer = job.generation > (self.proseAppliedGeneration[id] ?? 0)
                if sameMetrics && newer && (matchesCurrent || nextPending != nil) && (job.replacing || self.proseLayouts[id]?.fingerprint != job.fingerprint) {
                    self.proseAppliedGeneration[id] = job.generation
                    self.storeProse(id, fingerprint: job.fingerprint, layout: layout)
                    if let path = self.dataSource.indexPath(for: id) {
                        if let cell = self.collection.cellForItem(at: path) as? TranscriptProseCell {
                            cell.prose.apply(layout, row: id, highlight: row.prose?.highlight, palette: self.hostingEnvironment.values.palette)
                            self.updateVisibleProse(cell)
                            if matchesCurrent { self.proseShown(id, layout) }
                            self.contentHeightChanged(id, layout.height)
                        }
                    }
                }
                if let nextPending {
                    self.startProseJob(id: id, job: nextPending)
                }
            }
        }
    }

    /// Tells each prose cell on screen which part of it shows, so it builds views only for that part.
    /// The row's frame from the layout, not the cell's: a cell being dequeued or prepared is not placed yet.
    /// The list's whole bounds, insets included: rows under the bars show through them.
    func updateVisibleProse(_ only: TranscriptProseCell? = nil) {
        for path in collection.indexPathsForVisibleItems {
            guard let cell = collection.cellForItem(at: path) as? TranscriptProseCell, only == nil || only === cell,
                  let frame = layout.layoutAttributesForItem(at: path)?.frame else { continue }
            cell.showVisible(of: collection, frame: frame)
        }
    }

    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        guard let prose = cell as? TranscriptProseCell, let frame = layout.layoutAttributesForItem(at: indexPath)?.frame else { return }
        prose.showVisible(of: collection, frame: frame)
        // UIKit can display a previously prefetched cell without dequeuing it again.
        if let id = prose.prose.rowID, let height = prose.prose.layout?.height, abs(height - frame.height) > 0.5 {
            contentHeightChanged(id, height)
        }
    }
}
