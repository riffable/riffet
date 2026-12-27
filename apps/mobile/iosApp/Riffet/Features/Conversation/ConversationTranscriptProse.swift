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

    /// A cold miss keeps the collection's estimate until the worker returns. While a reply
    /// streams, the last complete layout at this width stays visible.
    func proseLayout(_ row: ConversationTranscriptList.Row) -> TranscriptProseLayout? {
        guard let content = row.prose, let style = currentProseStyle(), proseWidth > 0 else { return nil }
        let width = proseWidth
        let fingerprint = proseFingerprint(row, width: width, style: style)
        let entry = proseLayouts[row.id]
        if entry?.fingerprint == fingerprint { return entry?.layout }
        queueProse([(row.id, content, fingerprint)], style: style, width: width)
        return entry?.layout.width == width ? entry?.layout : nil
    }

    private func storeProse(_ id: String, fingerprint: String, layout: TranscriptProseLayout) {
        let cost = max(1, layout.copyText.utf16.count * 64 + layout.tableCellCount * 1_024)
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
    func trimProse() {
        // Before the first snapshot there are no visible IDs. Evicting a large opening
        // answer here would make the next measurement ask for that same answer forever.
        guard revealed else { return }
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
        guard let layout = proseLayout(row) else {
            if prose.rowID != row.id { prose.prepareForReuse() }
            return
        }
        prose.apply(layout, row: row.id, highlight: content.highlight, palette: hostingEnvironment.values.palette)
        proseShown(row.id, layout)
    }

    /// A prose layout went on screen: fetch what it drew without (formulas, highlighting).
    private func proseShown(_ id: String, _ layout: TranscriptProseLayout) {
        if let pending = layout.pendingFormulas.first(where: { !requestedFormulas.contains($0) }) { renderFormulas(for: id, starting: pending, in: layout) }
        if layout.pendingHighlights.contains(where: { !requestedHighlights.contains($0.hashValue) }) { renderHighlights(for: id, in: layout) }
    }

    /// Reuse the stream's per-row queue for disclosures, highlights and formulas. Keep the
    /// previous layout and its height until the replacement is ready.
    private func relayoutProse(_ id: String) {
        guard active, let row = rowsByID[id], let content = row.prose,
              let style = currentProseStyle(), proseWidth > 0 else { return }
        let width = proseWidth
        queueProse([(id, content, proseFingerprint(row, width: width, style: style))], style: style, width: width, replacing: true)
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
            guard any, let self, self.lifetime == token else { return }
            self.relayoutProse(id)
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
            // A fling must not leave a backlog of full documents ahead of the new viewport.
            if !self.proseOperations.isEmpty {
                let nearby = Set(attributes.compactMap { self.dataSource.itemIdentifier(for: $0.indexPath) })
                for (id, flight) in self.proseOperations where !nearby.contains(id) {
                    // Code disclosures, formulas and highlights can replace the layout
                    // without changing its fingerprint. Only discard speculative prefetch.
                    guard !flight.job.replacing, flight.operation.queuePriority == .normal,
                          self.prosePending[id]?.priority != .high else { continue }
                    self.prosePending[id] = nil
                    if flight.operation.isExecuting { continue }
                    flight.operation.cancel()
                    self.proseOperations[id] = nil
                }
            }
            self.queueProse(jobs, style: style, width: width, priority: .normal)
        }
    }

    /// `replacing` lays out again rows whose layout is current: what they drew without has arrived.
    /// Coalesces per row id so fast streaming keeps at most one layout job in flight and one latest pending
    /// revision, applying each finished layout in order instead of piling up or discarding superseded frames.
    private func queueProse(_ jobs: [(String, TranscriptProseContent, String)], style: TranscriptProseStyle, width: CGFloat, replacing: Bool = false, priority: Operation.QueuePriority = .high) {
        guard !jobs.isEmpty else { return }
        Self.proseQueue.maxConcurrentOperationCount = IOSTempo.shared.recommendedLayoutConcurrency
        for (id, content, fingerprint) in jobs {
            if priority == .high { proseOperations[id]?.operation.queuePriority = .high }
            if !replacing {
                if proseLayouts[id]?.fingerprint == fingerprint { continue }
                if prosePending[id]?.fingerprint == fingerprint { continue }
                if proseOperations[id]?.job.fingerprint == fingerprint && prosePending[id] == nil { continue }
            }
            let job = PendingProseJob(content: content, fingerprint: fingerprint, style: style, width: width, replacing: replacing, priority: priority)
            if proseOperations[id] != nil {
                prosePending[id] = job
            } else {
                startProseJob(id: id, job: job)
            }
        }
    }

    private func startProseJob(id: String, job: PendingProseJob) {
        let token = lifetime
        // Fan out prose layouts across the bounded concurrent pool (up to 3 workers on A18 Pro)
        // so initial open and history prepends prepare multiple replies in parallel.
        let operation = BlockOperation()
        operation.queuePriority = job.priority
        operation.addExecutionBlock { [weak self, weak operation] in
            let layout = TranscriptProse.layout(job.content, width: job.width, style: job.style)
            DispatchQueue.main.async { [weak self, weak operation] in
                guard let self, let operation, self.proseOperations[id]?.operation === operation else { return }
                self.proseOperations.removeValue(forKey: id)
                defer { self.resumeOpeningAfterProse() }
                let nextPending = self.prosePending.removeValue(forKey: id)
                guard self.active, self.lifetime == token, let row = self.rowsByID[id], row.prose != nil,
                      let current = self.currentProseStyle() else { return }
                let matchesCurrent = self.proseFingerprint(row, width: self.proseWidth, style: current) == job.fingerprint
                let sameMetrics = Int(self.proseWidth) == Int(job.width) && current.key == job.style.key
                if sameMetrics && (matchesCurrent || nextPending != nil) && (job.replacing || self.proseLayouts[id]?.fingerprint != job.fingerprint) {
                    self.storeProse(id, fingerprint: job.fingerprint, layout: layout)
                    if let path = self.dataSource.indexPath(for: id) {
                        if let cell = self.collection.cellForItem(at: path) as? TranscriptProseCell {
                            // Applying hosted blocks can immediately refine this height.
                            // The measured value must win the current batch.
                            self.contentHeightChanged(id, layout.height)
                            cell.prose.apply(layout, row: id, highlight: row.prose?.highlight, palette: self.hostingEnvironment.values.palette)
                            self.updateVisibleProse(cell)
                            if matchesCurrent { self.proseShown(id, layout) }
                        }
                    }
                }
                if let nextPending {
                    self.startProseJob(id: id, job: nextPending)
                } else if !matchesCurrent,
                          let path = self.dataSource.indexPath(for: id),
                          let cell = self.collection.cellForItem(at: path) as? TranscriptProseCell {
                    self.configureProse(cell, row: row)
                }
            }
        }
        proseOperations[id] = (operation, job)
        Self.proseQueue.addOperation(operation)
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

    func collectionView(_ collectionView: UICollectionView, didEndDisplaying cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        (cell as? TranscriptCell)?.loads.displayed = false
    }

    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        (cell as? TranscriptCell)?.loads.displayed = true
        guard let prose = cell as? TranscriptProseCell, let frame = layout.layoutAttributesForItem(at: indexPath)?.frame else { return }
        if prose.prose.layout == nil, let id = dataSource.itemIdentifier(for: indexPath), let row = rowsByID[id] {
            configureProse(prose, row: row)
        }
        prose.showVisible(of: collection, frame: frame)
        // UIKit can display a previously prefetched cell without dequeuing it again.
        if let id = prose.prose.rowID, let height = prose.prose.layout?.height, abs(height - frame.height) > 0.5 {
            contentHeightChanged(id, height)
        }
    }
}
