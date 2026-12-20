import SwiftUI
import UIKit
import Observation

/// Lets the page ask the list which cells are on screen (find begins at the reader's place), and the
/// list find where find's mark is drawn.
final class ConversationTranscriptProbe {
    var visibleIDs: () -> [String] = { [] }
    /// The entries of the latest pass. The maps below are built from them when first read: they are read
    /// on a find or a saved reading place, and building them on every pass cost a live session more than
    /// the rest of the pass.
    var entries: [ConversationRenderPlan.Entry] = [] {
        didSet { maps = nil }
    }
    private var maps: (readingKeys: [String: String], cells: [String: String])?
    /// Cell id to the timeline item at its top; only cells of the timeline are listed.
    var readingKeys: [String: String] { built().readingKeys }
    /// Timeline item key to the cell drawing it: the item's own cell over a folded run holding it.
    var cells: [String: String] { built().cells }
    func topRowKey() -> String? { visibleIDs().lazy.compactMap { self.readingKeys[$0] }.first }

    private func built() -> (readingKeys: [String: String], cells: [String: String]) {
        if let maps { return maps }
        var readingKeys: [String: String] = [:], cells: [String: String] = [:]
        for entry in entries {
            if let key = entry.readingKey { readingKeys[entry.id] = key }
            for key in entry.itemKeys where cells[key] == nil || entry.itemKeys.count == 1 { cells[key] = entry.id }
        }
        maps = (readingKeys, cells)
        return (readingKeys, cells)
    }

    /// Paragraphs drawing find's mark: the one in a cell, and any the list's sizing host measures off screen.
    let markViews = NSHashTable<UIView>.weakObjects()
    /// Told when a paragraph starts drawing the mark, which it may do after the list scrolled to its cell.
    var markChanged: () -> Void = {}
    @MainActor func report(_ view: some ConversationFindMarking, marked: Bool) {
        if marked {
            markViews.add(view)
            DispatchQueue.main.async { [weak self] in self?.markChanged() }
        } else { markViews.remove(view) }
    }
}

/// The floating composer's height, written by the composer and read only by those that place
/// themselves against it.
@MainActor @Observable
final class ConversationComposerHeight {
    var value: CGFloat = 0
}

struct TranscriptHistoryPrefetch {
    /// UIKit supplies this key after applying the snapshot and restoring the reading position.
    var settledFirstKey: String?
    private var requestedFirstKey: String?

    func next(firstKey: String?, canLoad: Bool) -> String? {
        guard canLoad, let firstKey, firstKey == settledFirstKey, firstKey != requestedFirstKey else { return nil }
        return firstKey
    }

    mutating func didRequest(_ firstKey: String) {
        requestedFirstKey = firstKey
    }
}

/// UIKit owns the scrolling geometry; each SwiftUI transcript entry is one self-sizing cell.
struct ConversationTranscriptList: UIViewControllerRepresentable {
    struct Row: Identifiable {
        let id: String
        let revision: AnyHashable
        let content: AnyView
        /// Laid out off the main thread and drawn natively instead of `content` (ios-performance.md §2.16).
        var prose: TranscriptProseContent? = nil
        /// Pure UIKit pooled row for ubiquitous transcript entries (process header, tool run, collapsed tool, plain user bubble).
        var native: TranscriptNativeRow? = nil
    }

    /// `find` brings find's mark into view: the line it is drawn on when the cell's paragraph reports it,
    /// else the cell; a mark already in view is left where it is.
    enum Anchor: Equatable { case top, center, bottom, find }

    struct Request: Equatable {
        let id = UUID()
        let target: String?
        let anchor: Anchor
    }

    let rows: [Row]
    /// Monotonic token bumped only when `rows` actually changed; lets `updateUIViewController` skip
    /// dictionary rebuilds and snapshot diffing when unrelated parent `@State` changes (sheets, menus).
    var rowsToken: Int? = nil
    let request: Request?
    let followsTail: Bool
    let accessibilityValue: String
    let currentApprovalID: String?
    /// The floating composer's height. The list runs under it (so rows pass behind it while scrolling)
    /// but ends above it: the safe area it ignores to do so no longer reserves that space.
    var bottomInset = ConversationComposerHeight()
    /// What floats under the top bar (the find bar): rows rest below it, and still scroll beneath it.
    var topInset: CGFloat = 0
    var anchorsAcrossResize = false
    /// Key of the oldest loaded timeline row for `rows`; echoed back by `onPosition` once that page has settled.
    var topKey: String? = nil
    /// Near bottom, at bottom, approval visible, and the settled `topKey` when near the top.
    let onPosition: (Bool, Bool, Bool, String?) -> Void
    let onBeginDragging: () -> Void
    let onEndDragging: (Bool) -> Void
    let onReady: () -> Void
    var onScrollInteraction: ((Bool) -> Void)? = nil
    var criticalRefreshRevision: AnyHashable? = nil
    var requestedRefreshRevision: Int64? = nil
    var onFeedbackVisibility: ((Bool) -> Void)? = nil
    var probe: ConversationTranscriptProbe? = nil
    /// What prose rows reach outside the list; required when any row has `prose`.
    var proseActions: TranscriptProseActions? = nil
    /// The server, for inline formulas in prose.
    var origin: URL? = nil
    /// The code theme prose rows highlight code blocks with.
    var codeTheme: RiffetCodeThemeValues? = nil

    func makeUIViewController(context: Context) -> Controller { Controller(configuration: self, environment: context.environment) }
    func updateUIViewController(_ controller: Controller, context: Context) { controller.update(self, environment: context.environment) }
    static func dismantleUIViewController(_ controller: Controller, coordinator: ()) { controller.tearDown() }

    @MainActor
    final class Controller: UIViewController, UICollectionViewDelegate, UIGestureRecognizerDelegate {
        private struct Position: Equatable {
            let nearBottom: Bool
            let atBottom: Bool
            let approvalVisible: Bool
            let topKey: String?
        }
        private struct Alignment { let target: String?; let anchor: Anchor }
        private struct ReadingAnchor { let id: String; let distanceFromTop: CGFloat }
        private enum InteractionEvent { case began, ended(Bool) }

        private var configuration: ConversationTranscriptList
        private let hostingEnvironment: TranscriptHostingEnvironment
        private var pendingParentEnvironment: EnvironmentValues?
        private var rowsByID: [String: Row] = [:]
        private var orderedRows: [Row] = []
        private var orderedIDs: [String] = []
        private var lastRowsToken: Int?
        private var appliedRevisions: [String: AnyHashable] = [:]
        /// Cell kind tag per applied row (`0` hosted SwiftUI, `1..4` native UIKit, `10` prose) so kind transitions reload instead of reconfigure.
        private var appliedKindTag: [String: UInt8] = [:]
        private var viewportHeight: CGFloat?
        /// Rows to refit for a new viewport height, at the next snapshot.
        private var viewportChanged: Set<String> = []
        private var lastSettledWidth: CGFloat = 0
        private var environmentRevision = 0
        private var appliedEnvironmentRevision = 0
        private var appliedCriticalRefreshRevision: AnyHashable?
        private var appliedRequestedRefreshRevision: Int64?
        private var environmentRefreshScheduled = false
        private var dataSource: UICollectionViewDiffableDataSource<Int, String>!
        private var registration: UICollectionView.CellRegistration<TranscriptCell, String>!
        private var layout: TranscriptLayout!
        private var collection: TranscriptCollectionView!
        private var applyingSnapshot = false
        private var needsSnapshot = false
        private var appliedTopKey: String?
        private var pendingRequest: Request?
        private var lastRequestID: UUID?
        private var pendingAlignment: Alignment?
        private var readingAnchor: ReadingAnchor?
        private var resizeAnchor: (id: String, topOffset: CGFloat)?
        /// The row the reader last tapped stays where it was while what they opened settles: rows
        /// that land or fold above it, heights corrected late, the next streamed row. Released when
        /// they scroll or jump.
        private var heldRow: ReadingAnchor?
        /// The cell find last landed on, until the reader scrolls: its mark may be drawn after the landing.
        private var findCell: String?
        /// Measures rows outside the list, so a row the reader opens enters at its real height.
        private var sizingHost: UIHostingController<TranscriptHostedRow>?
        /// Rows that arrived above the reader mid-fling; applied once the scroll rests, so the fling is not cut short.
        private var deferredRows = false
        private var initiallyPositioned = false
        private var positioning = false
        private var detachedByUser = false
        private var waitingForDeceleration = false
        private var scrollInteractionActive = false
        private var active = true
        private var lifetime = UUID()
        private var readyDelivered = false
        private var readyPending = false
        private var callbacksScheduled = false
        private var pendingPosition: Position?
        private var deliveredPosition: Position?
        private var deliveredFeedbackVisibility: Bool?
        private var interactionEvents: [InteractionEvent] = []
        /// Content heights reported by hosted rows, adopted together once per run loop turn.
        private var reportedHeights: [String: CGFloat] = [:]
        private var heightFlushScheduled = false
        /// Until this time, height and row changes come from the reader's own tap and animate.
        private var animateChangesUntil: CFTimeInterval = 0
        private var appliedEnvironmentFingerprint: String?
        /// The revision each row's height was last fitted at.
        private var measuredFingerprints: [String: String] = [:]
        /// The list stays transparent until the first position and visible heights have settled.
        private var revealed = false
        private var feedbackRevealed = false
        private var revealDeadline: DispatchWorkItem?
        private var proseRegistration: UICollectionView.CellRegistration<TranscriptProseCell, String>!
        private var singleLineNativeRegistration: UICollectionView.CellRegistration<TranscriptSingleLineNativeCell, String>!
        private var userBubbleRegistration: UICollectionView.CellRegistration<TranscriptUserBubbleCell, String>!
        /// Prose rows laid out, by row id, with the fingerprint they were laid out for.
        private var proseLayouts: [String: (fingerprint: String, layout: TranscriptProseLayout, cost: Int)] = [:]
        private var proseCost = 0
        /// What was left after the last trim when the rows it may not drop held more than the budget: no trim
        /// again until the cost grows past it by a quarter of the budget, or every layout stored would sort all rows.
        private var proseTrimFloor = 0
        /// Fingerprints on the layout queue.
        private var proseQueued: Set<String> = []
        private var proseScheduled = false
        private var proseStyle: (revision: Int, codeTheme: String?, palette: String, style: TranscriptProseStyle)?
        /// Inline formulas already asked for, so a formula that fails to render is not asked for on every pass.
        private var requestedFormulas: Set<ConversationInlineMathRequest> = []
        /// Code highlighted or being highlighted, by `hashValue`: each is asked for once, so a result too large
        /// for the highlighter's cache cannot start a highlight and relayout loop.
        private var requestedHighlights: Set<Int> = []
        /// Bounded concurrent off-main worker pool scaled by `IOSTempo` (3 workers on nominal A18 Pro, 1 under thermal/LPM).
        private static let proseQueue: OperationQueue = {
            let q = OperationQueue()
            q.name = "io.github.riffable.transcript.prose"
            q.qualityOfService = .userInitiated
            q.maxConcurrentOperationCount = IOSTempo.shared.recommendedLayoutConcurrency
            return q
        }()

        init(configuration: ConversationTranscriptList, environment: EnvironmentValues) {
            self.configuration = configuration
            self.hostingEnvironment = TranscriptHostingEnvironment(values: environment)
            super.init(nibName: nil, bundle: nil)
            configuration.probe?.visibleIDs = { [weak self] in self?.visibleIDs() ?? [] }
            configuration.probe?.markChanged = { [weak self] in self?.findMarkChanged() }
        }
        /// Cell ids on screen below the top bar, in reading order.
        private func visibleIDs() -> [String] {
            guard let collection, let dataSource else { return [] }
            let top = collection.contentOffset.y + collection.adjustedContentInset.top
            return collection.indexPathsForVisibleItems.sorted().compactMap { path in
                guard let frame = collection.layoutAttributesForItem(at: path)?.frame, frame.maxY > top else { return nil }
                return dataSource.itemIdentifier(for: path)
            }
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

        override func loadView() {
            // Each cell's own fitted height is the only height the layout uses;
            // the layout keeps what is above the reader still while heights settle.
            layout = TranscriptLayout()
            collection = TranscriptCollectionView(frame: .zero, collectionViewLayout: layout)
            layout.identifier = { [weak self] path in self?.dataSource?.itemIdentifier(for: path) }
            layout.willResize = { [weak self] in self?.captureResizeAnchor() }
            collection.backgroundColor = .clear
            collection.alwaysBounceVertical = true
            collection.keyboardDismissMode = .interactive
            // A tap on the transcript also puts the composer away; buttons and links in the rows still get the tap.
            let dismissTap = UITapGestureRecognizer(target: self, action: #selector(dismissKeyboard(_:)))
            dismissTap.cancelsTouchesInView = false
            dismissTap.delegate = self
            collection.addGestureRecognizer(dismissTap)
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillShow), name: UIResponder.keyboardWillShowNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillHide), name: UIResponder.keyboardWillHideNotification, object: nil)
            // The safe area reserves room for the bars and composer. The list scrolls under them.
            collection.contentInsetAdjustmentBehavior = .automatic
            // The navigation bar's scroll edge effect stays on the top (ios.md §2.3); the composer floats on its own
            // glass at the bottom, so the bottom one would only blur the rows around it.
            if #available(iOS 26.0, *) {
                collection.bottomEdgeEffect.isHidden = true
            }
            // Hosted content that grows later (images, math, code viewports, disclosures) resizes its own cell.
            collection.selfSizingInvalidation = .enabledIncludingConstraints
            collection.delegate = self
            collection.panGestureRecognizer.addTarget(self, action: #selector(panStateChanged(_:)))
            collection.allowsSelection = false
            collection.accessibilityIdentifier = "conversationScroll"
            // Keep hosted text, buttons and links as accessibility children of the scroll view.
            collection.isAccessibilityElement = false
            collection.accessibilityValue = configuration.accessibilityValue
            collection.didLayout = { [weak self] in self?.layoutDidSettle() }
            collection.willScrollForAccessibility = { [weak self] in self?.heldRow = nil }
            collection.didChangeContentSize = { [weak self] in
                guard let self, self.active else { return }
                self.collection.setNeedsLayout()
            }
            view = collection
            collection.alpha = 0
            let deadline = DispatchWorkItem { [weak self] in self?.reveal() }
            revealDeadline = deadline
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8, execute: deadline)
            registration = UICollectionView.CellRegistration<TranscriptCell, String> { [weak self] cell, _, id in
                guard let row = self?.rowsByID[id] else { cell.contentConfiguration = nil; return }
                self?.configure(cell, row: row)
            }
            proseRegistration = UICollectionView.CellRegistration<TranscriptProseCell, String> { [weak self] cell, _, id in
                guard let self, let row = self.rowsByID[id], row.prose != nil else { cell.prose.prepareForReuse(); return }
                self.configureProse(cell, row: row)
            }
            singleLineNativeRegistration = UICollectionView.CellRegistration<TranscriptSingleLineNativeCell, String> { [weak self] cell, _, id in
                guard let self, let native = self.rowsByID[id]?.native else { return }
                cell.configure(native, palette: self.hostingEnvironment.values.palette) { [weak self] in
                    self?.beginReading(id)
                    self?.hostingEnvironment.values.conversationReadAction()
                }
            }
            userBubbleRegistration = UICollectionView.CellRegistration<TranscriptUserBubbleCell, String> { [weak self] cell, _, id in
                guard let self, case let .userBubble(text, meta, top, accessibilityID, copyText, onQuote, onSelectText) = self.rowsByID[id]?.native else { return }
                cell.configure(
                    text: text, meta: meta, top: top, accessibilityID: accessibilityID,
                    copyText: copyText, onQuote: onQuote, onSelectText: onSelectText,
                    palette: self.hostingEnvironment.values.palette
                )
            }
            dataSource = UICollectionViewDiffableDataSource<Int, String>(collectionView: collection) { [weak self] collection, indexPath, id in
                guard let self else { return nil }
                if self.rowsByID[id]?.prose != nil {
                    return collection.dequeueConfiguredReusableCell(using: self.proseRegistration, for: indexPath, item: id)
                }
                if let native = self.rowsByID[id]?.native {
                    if case .userBubble = native {
                        return collection.dequeueConfiguredReusableCell(using: self.userBubbleRegistration, for: indexPath, item: id)
                    }
                    return collection.dequeueConfiguredReusableCell(using: self.singleLineNativeRegistration, for: indexPath, item: id)
                }
                return collection.dequeueConfiguredReusableCell(using: self.registration, for: indexPath, item: id)
            }
            update(configuration, environment: pendingParentEnvironment ?? hostingEnvironment.values)
        }

        override func viewSafeAreaInsetsDidChange() { super.viewSafeAreaInsetsDidChange(); if isViewLoaded { collection.setNeedsLayout() } }
        override func viewDidLayoutSubviews() { super.viewDidLayoutSubviews(); layoutDidSettle() }
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            if collection.isDragging || collection.isDecelerating { setScrollInteraction(true) }
            collection.setNeedsLayout()
        }
        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            setScrollInteraction(false)
        }
        override func viewDidLoad() {
            super.viewDidLoad()
            registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self, UITraitDisplayScale.self]) { (controller: Controller, _: UITraitCollection) in
                controller.environmentRevision &+= 1
                controller.scheduleEnvironmentRefresh()
            }
        }

        private func configure(_ cell: TranscriptCell, row: Row) {
            // A row already measured at this width and revision skips the SwiftUI fitting pass;
            // content that changes later still reports its own height.
            let width = TranscriptLayout.columnWidth(collection.bounds.width)
            let fingerprint = "\(row.revision)|\(environmentRevision)"
            cell.knownHeight = { [weak self] in
                guard let self, let known = self.layout.knownHeight(row.id), known.width == width, self.measuredFingerprints[row.id] == fingerprint else { return nil }
                return known.height
            }
            cell.didFit = { [weak self] in self?.measuredFingerprints[row.id] = fingerprint }
            cell.backgroundConfiguration = .clear()
            cell.contentConfiguration = UIHostingConfiguration {
                TranscriptHostedRow(row: row, environment: hostingEnvironment, onRead: { [weak self] in
                    self?.beginReading(row.id)
                }, onHeight: { [weak self] height in
                    self?.contentHeightChanged(row.id, height)
                })
            }.margins(.all, 0).minSize(width: 0, height: 0)
            cell.isAccessibilityElement = false
        }

        // MARK: Prose rows (ios-performance.md §2.16)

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

        private func proseFingerprint(_ row: Row, width: CGFloat, style: TranscriptProseStyle) -> String {
            "\(row.revision)|\(row.prose?.top ?? 0)|\(Int(width))|\(style.key)"
        }

        /// The row's layout at the current width: the one laid out for it, or laid out now (a row the list
        /// must show at once). `stale` allows the last layout of this row when the current one is on the
        /// layout queue, so a streaming reply keeps its text until the longer version is ready.
        private func proseLayout(_ row: Row, allowStale: Bool) -> TranscriptProseLayout? {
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
            self.layout.remember(height: layout.height, width: layout.width, for: id)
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

        private func configureProse(_ cell: TranscriptProseCell, row: Row) {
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
        private func scheduleProse() {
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
        private func queueProse(_ jobs: [(String, TranscriptProseContent, String)], style: TranscriptProseStyle, width: CGFloat, replacing: Bool = false) {
            let fresh = replacing ? jobs : jobs.filter { !proseQueued.contains($0.2) }
            guard !fresh.isEmpty else { return }
            proseQueued.formUnion(fresh.map(\.2))
            let token = lifetime
            Self.proseQueue.maxConcurrentOperationCount = IOSTempo.shared.recommendedLayoutConcurrency
            // Fan out prose layouts across the bounded concurrent pool (up to 3 workers on A18 Pro)
            // so initial open and history prepends prepare multiple replies in parallel.
            for (id, content, fingerprint) in fresh {
                Self.proseQueue.addOperation { [weak self] in
                    let layout = TranscriptProse.layout(content, width: width, style: style)
                    DispatchQueue.main.async { [weak self] in
                        guard let self else { return }
                        self.proseQueued.remove(fingerprint)
                        guard self.active, self.lifetime == token, let row = self.rowsByID[id], row.prose != nil,
                              replacing || self.proseLayouts[id]?.fingerprint != fingerprint,
                              let current = self.currentProseStyle(), self.proseFingerprint(row, width: self.proseWidth, style: current) == fingerprint else { return }
                        let shownHeight = self.layout.knownHeight(id)?.height
                        self.storeProse(id, fingerprint: fingerprint, layout: layout)
                        if let path = self.dataSource.indexPath(for: id) {
                            if let cell = self.collection.cellForItem(at: path) as? TranscriptProseCell {
                                cell.prose.apply(layout, row: id, highlight: row.prose?.highlight, palette: self.hostingEnvironment.values.palette)
                                self.updateVisibleProse(cell)
                                self.proseShown(id, layout)
                            }
                            if shownHeight.map({ abs($0 - layout.height) > 0.5 }) ?? true { self.contentHeightChanged(id, layout.height) }
                        }
                    }
                }
            }
        }

        /// Tells each prose cell on screen which part of it shows, so it builds views only for that part.
        /// The row's frame from the layout, not the cell's: a cell being dequeued or prepared is not placed yet.
        /// The list's whole bounds, insets included: rows under the bars show through them.
        private func updateVisibleProse(_ only: TranscriptProseCell? = nil) {
            for path in collection.indexPathsForVisibleItems {
                guard let cell = collection.cellForItem(at: path) as? TranscriptProseCell, only == nil || only === cell,
                      let frame = layout.layoutAttributesForItem(at: path)?.frame else { continue }
                cell.showVisible(of: collection, frame: frame)
            }
        }

        func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
            guard let prose = cell as? TranscriptProseCell, let frame = layout.layoutAttributesForItem(at: indexPath)?.frame else { return }
            prose.showVisible(of: collection, frame: frame)
        }

        /// Content that settles after the cell is shown (a loaded image, rendered math, a disclosure)
        /// reports its own height; this does not depend on UIKit's self-sizing invalidation.
        private func contentHeightChanged(_ id: String, _ height: CGFloat) {
            guard active, height > 0 else { return }
            reportedHeights[id] = height
            guard !heightFlushScheduled else { return }
            heightFlushScheduled = true
            let token = lifetime
            DispatchQueue.main.async { [weak self] in
                guard let self, self.active, self.lifetime == token else { return }
                self.heightFlushScheduled = false
                self.adoptReportedHeights()
            }
        }

        private func adoptReportedHeights() {
            // The snapshot completion adopts them once index paths describe the new rows.
            guard active, !applyingSnapshot, !reportedHeights.isEmpty else { return }
            let heights = reportedHeights
            reportedHeights.removeAll(keepingCapacity: true)
            let scale = max(1, collection.traitCollection.displayScale)
            let adopt = {
                for (id, height) in heights {
                    guard let path = self.dataSource.indexPath(for: id) else { continue }
                    self.layout.adopt(height: (height * scale).rounded(.up) / scale, at: path)
                }
            }
            guard animatesReaderChange else { adopt(); return }
            // A row the reader opened grows (its content hangs from the top and is clipped) while the rows
            // below slide with it, on the disclosure's curve: one motion, nothing jumps or overlaps.
            Self.disclosure {
                adopt()
                self.collection.layoutIfNeeded()
            }
        }

        /// Runs `changes` on the transcript's disclosure curve (`RiffetTranscript.disclosure`).
        private static func disclosure(_ changes: @escaping () -> Void, completion: (() -> Void)? = nil) {
            let animator = UIViewPropertyAnimator(duration: RiffetTranscript.motion, timingParameters: RiffetTranscript.disclosureTiming)
            animator.isUserInteractionEnabled = true
            animator.addAnimations(changes)
            if let completion { animator.addCompletion { _ in completion() } }
            animator.startAnimation()
        }

        /// Rows a fold opened fade in as the space for them opens; rows it closes fade out as the space closes.
        /// With Reduce Motion, only a short fade in.
        private func fadeIn(_ ids: [String]) {
            let cells = ids.compactMap { dataSource.indexPath(for: $0).flatMap(collection.cellForItem(at:)) }
            guard !cells.isEmpty else { return }
            let reduced = UIAccessibility.isReduceMotionEnabled
            for cell in cells { cell.contentView.alpha = 0 }
            let animator = reduced ? UIViewPropertyAnimator(duration: RiffetTranscript.reducedFade, curve: .linear)
                : UIViewPropertyAnimator(duration: RiffetTranscript.fadeIn, timingParameters: RiffetTranscript.detailInTiming)
            animator.addAnimations { for cell in cells { cell.contentView.alpha = 1 } }
            animator.startAnimation()
        }
        private func fadeOut(_ ids: [String]) {
            let cells = ids.compactMap { dataSource.indexPath(for: $0).flatMap(collection.cellForItem(at:)) }
            guard !cells.isEmpty else { return }
            let animator = UIViewPropertyAnimator(duration: RiffetTranscript.fadeOut, timingParameters: RiffetTranscript.detailOutTiming)
            animator.addAnimations { for cell in cells { cell.contentView.alpha = 0 } }
            animator.startAnimation()
        }

        /// Opening a conversation shows it once, already at its reading position.
        private func reveal() {
            guard active, !revealed else { return }
            revealed = true
            revealDeadline?.cancel(); revealDeadline = nil
            UIView.animate(withDuration: 0.18, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
                self.collection.alpha = 1
            } completion: { [weak self] _ in
                self?.feedbackRevealed = true
                self?.queuePosition()
            }
        }

        /// Rows and heights changing now follow from the reader's own tap.
        private var readerChanging: Bool {
            revealed && !isInteracting && CACurrentMediaTime() < animateChangesUntil
        }
        private var animatesReaderChange: Bool { readerChanging && !UIAccessibility.isReduceMotionEnabled }

        /// A cell can invalidate its height before SwiftUI delivers the parent's updated
        /// followsTail value. Detach synchronously, before the disclosure changes its state.
        private func beginReading(_ id: String) {
            guard active else { return }
            animateChangesUntil = CACurrentMediaTime() + 0.6
            detachedByUser = true
            pendingRequest = nil; pendingAlignment = nil; readingAnchor = nil
            initiallyPositioned = true
            heldRow = dataSource.indexPath(for: id).flatMap { collection.layoutAttributesForItem(at: $0) }
                .map { ReadingAnchor(id: id, distanceFromTop: $0.frame.minY - collection.contentOffset.y) }
        }

        private func updateViewportHeight() {
            let insets = collection.adjustedContentInset
            let available = collection.bounds.height - insets.top - insets.bottom
            let scale = max(1, collection.traitCollection.displayScale)
            let height = available > 0 ? (available * scale).rounded() / scale : nil
            guard viewportHeight != height else { return }
            // Only a code viewport reads the height, capped at 0.65 of it, so a row shorter than that
            // share of both heights measures the same: those keep their heights. Refitting every row
            // here cost 400 ms on open and ran again each time the composer grew a line.
            // Before the first height, rows used the window's.
            let previous = viewportHeight ?? collection.window?.bounds.height ?? collection.bounds.height
            viewportHeight = height
            let threshold = 0.65 * min(previous, height ?? previous)
            for id in orderedIDs where (layout.knownHeight(id)?.height ?? 0) >= threshold {
                measuredFingerprints[id] = nil
                viewportChanged.insert(id)
            }
            scheduleEnvironmentRefresh()
        }

        /// Never reconfigure cells from inside a collection layout callback.
        private func scheduleEnvironmentRefresh() {
            guard active, !environmentRefreshScheduled else { return }
            environmentRefreshScheduled = true
            let token = lifetime
            DispatchQueue.main.async { [weak self] in
                guard let self, self.active, self.lifetime == token else { return }
                self.environmentRefreshScheduled = false
                if let values = self.pendingParentEnvironment {
                    self.pendingParentEnvironment = nil
                    // Prose rows are drawn with the theme's colours, not observed: another theme lays them out again.
                    if values.palette.id != self.hostingEnvironment.values.palette.id { self.environmentRevision &+= 1 }
                    self.hostingEnvironment.values = values
                }
                if self.hostingEnvironment.viewportHeight != self.viewportHeight { self.hostingEnvironment.viewportHeight = self.viewportHeight }
                guard self.isViewLoaded else { return }
                if self.appliedEnvironmentRevision != self.environmentRevision || !self.viewportChanged.isEmpty { self.applyLatestRows() }
                self.collection.setNeedsLayout()
            }
        }

        func update(_ value: ConversationTranscriptList, environment: EnvironmentValues) {
            guard active else { return }
            let resumedTail = value.followsTail && !configuration.followsTail
            let approvalChanged = value.currentApprovalID != configuration.currentApprovalID
            configuration = value
            // The opaque NavigationStack authority is part of EnvironmentValues. Preserve it
            // along with presentation, appearance, locale and all other parent environment.
            // Republishing it re-renders every visible row, so only do so when what rows
            // read from it changes — not on each parent update (streaming, scroll position).
            let fingerprint = Self.fingerprint(environment)
            if fingerprint != appliedEnvironmentFingerprint {
                appliedEnvironmentFingerprint = fingerprint
                pendingParentEnvironment = environment
                scheduleEnvironmentRefresh()
            }
            if resumedTail && !isInteracting { detachedByUser = false; heldRow = nil }
            let requestChanged = value.request != nil && value.request?.id != lastRequestID
            if let request = value.request, request.id != lastRequestID {
                lastRequestID = request.id
                pendingRequest = request
                pendingAlignment = nil
                readingAnchor = nil; heldRow = nil
                detachedByUser = request.target != nil
                findCell = request.anchor == .find ? request.target : nil
            }
            let sameRows = value.rowsToken != nil && value.rowsToken == lastRowsToken
            if !sameRows {
                lastRowsToken = value.rowsToken
                // Off-screen cells read the newest row when their provider is called.
                var nextRows: [String: Row] = [:]
                var nextIDs: [String] = [], nextOrdered: [Row] = []
                nextRows.reserveCapacity(value.rows.count); nextIDs.reserveCapacity(value.rows.count); nextOrdered.reserveCapacity(value.rows.count)
                for row in value.rows {
                    // A malformed caller cannot hand duplicate identifiers to diffable data source.
                    if nextRows.updateValue(row, forKey: row.id) == nil { nextIDs.append(row.id); nextOrdered.append(row) }
                }
                rowsByID = nextRows; orderedIDs = nextIDs; orderedRows = nextOrdered
            }
            guard isViewLoaded else { return }
            trackBottomInset()
            applyTopInset(value.topInset)
            if collection.accessibilityValue != value.accessibilityValue {
                collection.accessibilityValue = value.accessibilityValue
            }
            if !sameRows || requestChanged || resumedTail || appliedEnvironmentRevision != environmentRevision || !viewportChanged.isEmpty {
                applyLatestRows()
                collection.setNeedsLayout()
            } else if approvalChanged {
                queuePosition()
            }
        }

        /// Only the composer (or an inline interaction field) raises the keyboard; transcript text is read-only.
        private var keyboardVisible = false
        private var tapBegan: TimeInterval = 0
        @objc private func keyboardWillShow() { keyboardVisible = true }
        @objc private func keyboardWillHide() { keyboardVisible = false }
        /// A long press selects text, so only a short tap counts.
        @objc private func dismissKeyboard(_ recognizer: UITapGestureRecognizer) {
            guard keyboardVisible, ProcessInfo.processInfo.systemUptime - tapBegan < 0.35 else { return }
            let point = recognizer.location(in: collection)
            if let hit = collection.hitTest(point, with: nil), Self.isEditableInput(hit, inside: collection) { return }
            collection.window?.endEditing(true)
        }
        private static func isEditableInput(_ view: UIView, inside root: UIView) -> Bool {
            var cursor: UIView? = view
            while let current = cursor, current !== root {
                if current is UITextField { return true }
                if let textView = current as? UITextView, textView.isEditable { return true }
                cursor = current.superview
            }
            return false
        }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            tapBegan = touch.timestamp
            return true
        }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

        /// The composer's height is watched here, not passed down by the page: a line wrap while typing
        /// would otherwise re-run the page and rebuild every row (docs/guide/ios-performance.md §2.3).
        private weak var trackedBottomInset: ConversationComposerHeight?
        private func trackBottomInset() {
            let box = configuration.bottomInset
            guard trackedBottomInset !== box else { return }
            trackedBottomInset = box
            observeBottomInset(box)
        }
        private func observeBottomInset(_ box: ConversationComposerHeight) {
            guard active, trackedBottomInset === box else { return }
            withObservationTracking { applyBottomInset(box.value) } onChange: { [weak self, weak box] in
                DispatchQueue.main.async { if let self, let box { self.observeBottomInset(box) } }
            }
        }

        private func applyBottomInset(_ inset: CGFloat) {
            let inset = max(0, inset.rounded())
            guard abs(collection.contentInset.bottom - inset) > 0.5 else { return }
            collection.contentInset.bottom = inset
            collection.verticalScrollIndicatorInsets.bottom = inset
            // Following the tail, the newest row stays just above the composer as it grows or shrinks.
            collection.setNeedsLayout()
        }

        private func applyTopInset(_ inset: CGFloat) {
            let inset = max(0, inset.rounded())
            guard abs(collection.contentInset.top - inset) > 0.5 else { return }
            // A reader at the top stays at the top, so the first row is not left under the bar or below a gap.
            let atTop = collection.contentOffset.y <= minimumOffset + 1
            collection.contentInset.top = inset
            collection.verticalScrollIndicatorInsets.top = inset
            if atTop { setOffset(minimumOffset) }
            collection.setNeedsLayout()
        }

        private static func fingerprint(_ environment: EnvironmentValues) -> String {
            "\(environment.colorScheme)|\(environment.dynamicTypeSize)|\(environment.locale.identifier)|\(environment.palette.id)|\(environment.layoutDirection)|\(String(describing: environment.legibilityWeight))|\(environment.displayScale)|\(environment.conversationFeedbackActive)|\(environment.openInlineSubagent != nil)|\(AgentCallSessionModel.callsFingerprint(environment.sessionAgentCalls))"
        }

        private var isInteracting: Bool { collection != nil && (collection.isTracking || collection.isDragging || collection.isDecelerating || waitingForDeceleration) }
        private var shouldFollow: Bool { configuration.followsTail && !detachedByUser && !isInteracting }

        private static func kindTag(of row: Row?) -> UInt8 {
            guard let row else { return 0 }
            if row.prose != nil { return 10 }
            return row.native?.kindTag ?? 0
        }

        private func applyLatestRows() {
            guard active else { return }
            if applyingSnapshot { needsSnapshot = true; return }
            var snapshot = dataSource.snapshot()
            let previousIDs = snapshot.itemIdentifiers
            let identifiersChanged = previousIDs != orderedIDs
            let environmentChanged = appliedEnvironmentRevision != environmentRevision
            var changedExisting: [String] = []
            for row in orderedRows {
                guard let applied = appliedRevisions[row.id] else { continue }
                if environmentChanged || applied != row.revision || (!viewportChanged.isEmpty && viewportChanged.contains(row.id)) { changedExisting.append(row.id) }
            }
            let topKey = configuration.topKey
            let criticalRevision = configuration.criticalRefreshRevision
            let requestedRevision = configuration.requestedRefreshRevision
            if !identifiersChanged && changedExisting.isEmpty {
                appliedEnvironmentRevision = environmentRevision
                appliedCriticalRefreshRevision = criticalRevision
                appliedRequestedRefreshRevision = requestedRevision
                appliedTopKey = topKey
                deferredRows = false
                return
            }
            let isPureTailAppend: Bool = {
                guard identifiersChanged, !previousIDs.isEmpty, orderedIDs.count > previousIDs.count else { return false }
                return orderedIDs.prefix(previousIDs.count).elementsEqual(previousIDs)
            }()
            if identifiersChanged {
                if heldRow == nil && !shouldFollow && pendingRequest == nil && pendingAlignment == nil,
                   let anchor = captureReadingAnchor() {
                    if criticalRevision == appliedCriticalRefreshRevision, requestedRevision == appliedRequestedRefreshRevision,
                       collection.isDecelerating && !collection.isTracking,
                       let before = previousIDs.firstIndex(of: anchor.id), let after = orderedIDs.firstIndex(of: anchor.id), after > before {
                        deferredRows = true
                        queuePosition()
                        return
                    }
                    if readingAnchor.map({ rowsByID[$0.id] == nil }) ?? true { readingAnchor = anchor }
                }
                if isPureTailAppend {
                    // Streaming fast path: append only new tail IDs onto the existing snapshot instead of rebuilding all N items.
                    snapshot.appendItems(Array(orderedIDs.dropFirst(previousIDs.count)), toSection: 0)
                } else {
                    snapshot = NSDiffableDataSourceSnapshot<Int, String>()
                    snapshot.appendSections([0]); snapshot.appendItems(orderedIDs, toSection: 0)
                }
                if readerChanging { let previousSet = Set(previousIDs); measureEntering(orderedIDs.filter { !previousSet.contains($0) }) }
            }
            // Reconfiguring keeps the cell, so a row that changes between prose, native UIKit, and hosted SwiftUI is reloaded instead.
            let switched = changedExisting.filter { Self.kindTag(of: rowsByID[$0]) != (appliedKindTag[$0] ?? 0) }
            if !switched.isEmpty { snapshot.reloadItems(switched) }
            let reconfigured = switched.isEmpty ? changedExisting : changedExisting.filter { !switched.contains($0) }
            if !reconfigured.isEmpty { snapshot.reconfigureItems(reconfigured) }
            let environment = environmentRevision
            let token = lifetime
            let fullRewrite = identifiersChanged && !isPureTailAppend
            // Capture exact revisions & cell kinds applied by THIS snapshot before handing off to UIKit,
            // so a concurrent `update(...)` mutating `rowsByID` while `applyingSnapshot == true` can never
            // poison `appliedRevisions` with an unapplied future revision.
            let fullSnapshotState: ([String: AnyHashable], [String: UInt8])? = fullRewrite ? {
                var rev: [String: AnyHashable] = [:]; rev.reserveCapacity(orderedRows.count)
                var kind: [String: UInt8] = [:]; kind.reserveCapacity(orderedRows.count)
                for row in orderedRows { rev[row.id] = row.revision; kind[row.id] = Self.kindTag(of: row) }
                return (rev, kind)
            }() : nil
            let deltaState: [(String, AnyHashable, UInt8)] = fullRewrite ? [] : {
                let addedIDs = isPureTailAppend ? Array(orderedIDs.dropFirst(previousIDs.count)) : []
                var entries: [(String, AnyHashable, UInt8)] = []
                entries.reserveCapacity(changedExisting.count + addedIDs.count)
                for id in changedExisting {
                    if let row = rowsByID[id] { entries.append((id, row.revision, Self.kindTag(of: row))) }
                }
                for id in addedIDs {
                    if let row = rowsByID[id] { entries.append((id, row.revision, Self.kindTag(of: row))) }
                }
                return entries
            }()
            viewportChanged.removeAll()
            deferredRows = false
            applyingSnapshot = true
            if identifiersChanged { queuePosition() }
            let animated = identifiersChanged && animatesReaderChange
            let entering = identifiersChanged && readerChanging ? orderedIDs.filter { appliedRevisions[$0] == nil } : []
            let leaving = animated ? previousIDs.filter { rowsByID[$0] == nil } : []
            if !leaving.isEmpty { fadeOut(leaving) }
            let apply = { [self] in dataSource.apply(snapshot, animatingDifferences: animated) { [weak self] in
                guard let self, self.active, self.lifetime == token else { return }
                if let (nextRev, nextKind) = fullSnapshotState {
                    self.appliedRevisions = nextRev
                    self.appliedKindTag = nextKind
                } else {
                    for (id, rev, kind) in deltaState {
                        self.appliedRevisions[id] = rev
                        self.appliedKindTag[id] = kind
                    }
                }
                self.appliedEnvironmentRevision = environment
                self.appliedCriticalRefreshRevision = criticalRevision
                self.appliedRequestedRefreshRevision = requestedRevision
                self.appliedTopKey = topKey
                self.applyingSnapshot = false
                if self.needsSnapshot && self.readingAnchor == nil { self.needsSnapshot = false; self.applyLatestRows() }
                self.adoptReportedHeights()
                self.scheduleProse()
                self.collection.setNeedsLayout()
            } }
            if animated { Self.disclosure(apply) } else { apply() }
            if !entering.isEmpty { fadeIn(entering) }
        }

        /// Fits rows without a height at this width and revision the way their cell would, and
        /// remembers it. Only what the reader opened, and at most about a screen and a half of it:
        /// the rest is below the viewport, where an estimate moves nothing they see.
        private func measureEntering(_ ids: [String]) {
            let width = TranscriptLayout.columnWidth(collection.bounds.width)
            guard width > 0, !ids.isEmpty else { return }
            let scale = max(1, collection.traitCollection.displayScale)
            let budget = collection.bounds.height * 1.5
            var measured: CGFloat = 0
            for id in ids.prefix(64) {
                guard measured < budget, let row = rowsByID[id] else { break }
                if row.prose != nil {
                    if let prose = proseLayout(row, allowStale: false) { measured += prose.height }
                    continue
                }
                if let native = row.native {
                    if let top = native.singleLineTopSpacing {
                        let pitch = ceil(UIFontMetrics(forTextStyle: .subheadline).scaledValue(for: TranscriptRowMetrics.rowHeight, compatibleWith: collection.traitCollection))
                        let height = top + pitch
                        layout.remember(height: height, width: width, for: id)
                        measuredFingerprints[id] = "\(row.revision)|\(environmentRevision)"
                        measured += height
                    }
                    continue
                }
                let fingerprint = "\(row.revision)|\(environmentRevision)"
                if let known = layout.knownHeight(id), known.width == width, measuredFingerprints[id] == fingerprint {
                    measured += known.height; continue
                }
                let content = TranscriptHostedRow(row: row, environment: hostingEnvironment, onRead: {})
                let host: UIHostingController<TranscriptHostedRow>
                if let sizingHost { sizingHost.rootView = content; host = sizingHost }
                else { host = UIHostingController(rootView: content); host.safeAreaRegions = []; sizingHost = host }
                let fitted = host.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height
                guard fitted.isFinite, fitted > 0 else { continue }
                let height = max(1, (fitted * scale).rounded(.up) / scale)
                layout.remember(height: height, width: width, for: id)
                measuredFingerprints[id] = fingerprint
                measured += height
            }
        }

        private func captureReadingAnchor() -> ReadingAnchor? {
            let visibleTop = collection.contentOffset.y + collection.adjustedContentInset.top
            let attributes = collection.indexPathsForVisibleItems.compactMap { layout.layoutAttributesForItem(at: $0) }
                .filter { $0.frame.maxY > visibleTop }.sorted { $0.frame.minY < $1.frame.minY }
            for attr in attributes {
                guard let id = dataSource.itemIdentifier(for: attr.indexPath), rowsByID[id] != nil else { continue }
                return ReadingAnchor(id: id, distanceFromTop: attr.frame.minY - collection.contentOffset.y)
            }
            return nil
        }

        /// Capture the old visible message before UIKit invalidates positions for a new width.
        private func captureResizeAnchor() {
            guard configuration.anchorsAcrossResize, active, initiallyPositioned, !positioning, dataSource != nil,
                  resizeAnchor == nil, let anchor = captureReadingAnchor() else { return }
            detachedByUser = true
            let top = collection.adjustedContentInset.top
            resizeAnchor = (anchor.id, anchor.distanceFromTop - top)
        }

        /// Runs only after native layout. Requests have a two-stage native scroll then exact
        /// alignment; there is no timer, content-offset nudge, or retry loop.
        private func layoutDidSettle() {
            guard active, !applyingSnapshot, !positioning, collection.bounds.width > 0, collection.bounds.height > 0 else { return }
            updateViewportHeight()
            // The column, not the window: resizing a wide window around a capped column refits nothing.
            let column = TranscriptLayout.columnWidth(collection.bounds.width)
            if lastSettledWidth != column {
                // Heights measured at the old width remain estimates; reconfigure so every cell fits again.
                let hadWidth = lastSettledWidth > 0
                lastSettledWidth = column
                if hadWidth { environmentRevision &+= 1; scheduleEnvironmentRefresh() }
            }
            var restoredAnchor = false
            do {
                positioning = true
                defer { positioning = false }
                if let resizeAnchor {
                    self.resizeAnchor = nil
                    heldRow = nil
                    let anchor = ReadingAnchor(id: resizeAnchor.id, distanceFromTop: resizeAnchor.topOffset + collection.adjustedContentInset.top)
                    restoredAnchor = restore(anchor)
                    if restoredAnchor { readingAnchor = anchor }
                }
                if isInteracting, let anchor = readingAnchor {
                    readingAnchor = nil
                    restoredAnchor = restore(anchor)
                }
                if !isInteracting {
                    if let alignment = pendingAlignment {
                        pendingAlignment = nil
                        align(alignment)
                    } else if let request = pendingRequest {
                        if request.target.map({ dataSource.indexPath(for: $0) != nil }) ?? true {
                            pendingRequest = nil
                            initiallyPositioned = true
                            startAlignment(Alignment(target: request.target, anchor: request.anchor))
                        }
                    } else if let held = heldRow {
                        // Restored on every pass, not only after a snapshot: a row above settling to its
                        // height, or one crossing the top edge, would otherwise move what was tapped.
                        readingAnchor = nil
                        if !restore(held) { heldRow = nil }
                    } else if let anchor = readingAnchor {
                        readingAnchor = nil
                        restoredAnchor = restore(anchor)
                    } else if !initiallyPositioned {
                        initiallyPositioned = true
                        if shouldFollow { startAlignment(Alignment(target: nil, anchor: .bottom)) }
                    } else if shouldFollow && !restoredAnchor {
                        setOffset(maximumOffset)
                    } else {
                        // A shrinking viewport or snapshot must not leave a resting offset outside
                        // native content bounds. Active drag/deceleration keeps normal UIKit bounce.
                        setOffset(collection.contentOffset.y)
                    }
                }
            }
            if needsSnapshot && !applyingSnapshot {
                // Wait one turn after restoring an anchor so `indexPathsForVisibleItems` reflects the
                // restored viewport before the queued snapshot captures a new anchor; scheduling on the
                // main queue also ensures `needsSnapshot` flushes even if `setOffset` was a no-op.
                if restoredAnchor {
                    collection.setNeedsLayout()
                    let token = lifetime
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.active, self.lifetime == token, self.needsSnapshot, !self.applyingSnapshot else { return }
                        self.needsSnapshot = false
                        self.applyLatestRows()
                    }
                } else {
                    needsSnapshot = false
                    applyLatestRows()
                }
            }
            if pendingAlignment == nil && !readyDelivered { readyPending = true }
            if !revealed && initiallyPositioned && pendingAlignment == nil && pendingRequest == nil {
                // Give visible rows one display turn to adopt heights before revealing (was 120 ms).
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { [weak self] in
                    guard let self, !self.revealed, self.reportedHeights.isEmpty, !self.heightFlushScheduled else { return }
                    self.reveal()
                }
            }
            queuePosition()
        }

        @discardableResult private func restore(_ anchor: ReadingAnchor) -> Bool {
            guard let path = dataSource.indexPath(for: anchor.id), let frame = collection.layoutAttributesForItem(at: path)?.frame else { return false }
            setOffset(frame.minY - anchor.distanceFromTop)
            return true
        }

        private func startAlignment(_ alignment: Alignment) {
            let target = alignment.target ?? dataSource.snapshot().itemIdentifiers.last
            guard let target, let path = dataSource.indexPath(for: target) else { align(alignment); return }
            // A cell already drawn is placed from its own geometry, and a mark already in view not moved at all.
            if alignment.anchor == .find, collection.cellForItem(at: path) != nil {
                if let mark = findMarkRect(at: path), viewport.contains(mark) { holdFindCell(target, at: path) }
                else { align(alignment) }
                return
            }
            pendingAlignment = alignment
            let position: UICollectionView.ScrollPosition
            if alignment.target == nil { position = .bottom }
            else { switch alignment.anchor { case .top, .find: position = .top; case .center: position = .centeredVertically; case .bottom: position = .bottom } }
            collection.scrollToItem(at: path, at: position, animated: false)
            collection.setNeedsLayout()
        }

        private func align(_ alignment: Alignment) {
            guard let target = alignment.target else { setOffset(maximumOffset); return }
            guard let path = dataSource.indexPath(for: target), let frame = collection.layoutAttributesForItem(at: path)?.frame else { return }
            let insets = collection.adjustedContentInset
            let height = max(0, collection.bounds.height - insets.top - insets.bottom)
            switch alignment.anchor {
            case .top: setOffset(frame.minY - insets.top)
            case .center: setOffset(frame.midY - insets.top - height / 2)
            case .bottom: setOffset(frame.maxY + insets.bottom - collection.bounds.height)
            case .find:
                // A line is centred, with what leads up to it above; a cell taller than half the view
                // (no mark reported yet) starts a quarter of the way down.
                let rect = findMarkRect(at: path) ?? frame
                setOffset(rect.height <= height / 2 ? rect.midY - insets.top - height / 2 : rect.minY - insets.top - height / 4)
                holdFindCell(target, at: path)
            }
        }

        /// The unobscured part of the list, in content coordinates: below the bars and above the composer.
        private var viewport: CGRect {
            let insets = collection.adjustedContentInset
            return CGRect(x: collection.contentOffset.x, y: collection.contentOffset.y + insets.top, width: collection.bounds.width, height: max(0, collection.bounds.height - insets.top - insets.bottom))
        }

        /// Where the paragraph inside the cell at [path] draws find's mark, in content coordinates.
        private func findMarkRect(at path: IndexPath) -> CGRect? {
            guard let cell = collection.cellForItem(at: path), let views = configuration.probe?.markViews.allObjects else { return nil }
            for view in views where view.window != nil && view.isDescendant(of: cell) {
                if let marking = view as? ConversationFindMarking, let rect = marking.findMarkRect { return collection.convert(rect, from: view) }
            }
            return nil
        }

        /// Keeps the landed cell still while rows around it settle, as a tapped row is.
        private func holdFindCell(_ id: String, at path: IndexPath) {
            guard let frame = collection.layoutAttributesForItem(at: path)?.frame else { return }
            heldRow = ReadingAnchor(id: id, distanceFromTop: frame.minY - collection.contentOffset.y)
        }

        /// The landed cell's paragraph drew the mark: bring it into view if the landing left it outside.
        private func findMarkChanged() {
            guard active, let id = findCell, !isInteracting, pendingRequest == nil, pendingAlignment == nil,
                  let path = dataSource.indexPath(for: id), let mark = findMarkRect(at: path), !viewport.contains(mark) else { return }
            pendingAlignment = Alignment(target: id, anchor: .find)
            collection.setNeedsLayout()
        }

        /// How far above the viewport (in viewports) the oldest loaded row may be before older history is read.
        private static let olderPrefetchScreens: CGFloat = 2

        private var minimumOffset: CGFloat { -collection.adjustedContentInset.top }
        private var maximumOffset: CGFloat { max(minimumOffset, collection.contentSize.height - collection.bounds.height + collection.adjustedContentInset.bottom) }
        private func setOffset(_ proposed: CGFloat) {
            guard proposed.isFinite else { return }
            let target = min(maximumOffset, max(minimumOffset, proposed))
            if abs(collection.contentOffset.y - target) > 0.5 {
                let wasDecelerating = waitingForDeceleration
                collection.setContentOffset(CGPoint(x: collection.contentOffset.x, y: target), animated: false)
                // `setContentOffset(_:animated: false)` cancels deceleration without calling
                // `scrollViewDidEndDecelerating`; release interaction state if it stopped the fling.
                if wasDecelerating && !collection.isTracking && !collection.isDragging && !collection.isDecelerating {
                    waitingForDeceleration = false
                    finishDragging()
                }
            }
        }

        private func position() -> Position {
            let remaining = max(0, maximumOffset - collection.contentOffset.y)
            let insets = collection.adjustedContentInset
            let readableHeight = max(0, collection.bounds.height - insets.top - insets.bottom)
            var approvalVisible = false
            if let id = configuration.currentApprovalID,
               let path = dataSource.indexPath(for: id),
               collection.indexPathsForVisibleItems.contains(path),
               let frame = collection.layoutAttributesForItem(at: path)?.frame,
               frame.height > 0 {
                let readable = CGRect(
                    x: collection.contentOffset.x,
                    y: collection.contentOffset.y + insets.top,
                    width: collection.bounds.width,
                    height: readableHeight
                )
                let intersection = frame.intersection(readable)
                approvalVisible = !intersection.isNull && intersection.height >= min(frame.height * 0.15, 24)
            }
            // Not before the first positioning or while a prepended page is still awaiting anchor restoration.
            let settled = initiallyPositioned && pendingRequest == nil && pendingAlignment == nil
                && !applyingSnapshot && readingAnchor == nil && !deferredRows && !needsSnapshot && readableHeight > 0
            let nearTop = settled && collection.contentOffset.y + insets.top <= Self.olderPrefetchScreens * readableHeight
            // Until then it reads as the bottom, where it starts: reporting the top first flipped the page
            // into history and back, which changed every process row's revision on open.
            let positioned = initiallyPositioned && readableHeight > 0
            return Position(nearBottom: !positioned || remaining < 80, atBottom: !positioned || remaining <= 2, approvalVisible: approvalVisible, topKey: nearTop ? appliedTopKey : nil)
        }

        private func queuePosition() {
            guard active else { return }
            pendingPosition = position()
            scheduleCallbacks()
        }

        private func scheduleCallbacks() {
            guard active, !callbacksScheduled else { return }
            callbacksScheduled = true
            let token = lifetime
            DispatchQueue.main.async { [weak self] in
                guard let self, self.active, self.lifetime == token else { return }
                self.callbacksScheduled = false
                let events = self.interactionEvents
                self.interactionEvents.removeAll(keepingCapacity: true)
                for event in events {
                    switch event { case .began: self.configuration.onBeginDragging(); case let .ended(near): self.configuration.onEndDragging(near) }
                }
                if let position = self.pendingPosition {
                    self.pendingPosition = nil
                    if position != self.deliveredPosition {
                        self.deliveredPosition = position
                        self.configuration.onPosition(position.nearBottom, position.atBottom, position.approvalVisible, position.topKey)
                    }
                }
                if self.configuration.onFeedbackVisibility != nil {
                    let visible: Bool
                    if self.feedbackRevealed,
                       let path = self.dataSource.indexPath(for: "meta.connection"),
                       let frame = self.collection.layoutAttributesForItem(at: path)?.frame, frame.height > 0 {
                        let insets = self.collection.adjustedContentInset
                        let viewport = self.collection.bounds.inset(by: insets)
                        let intersection = frame.intersection(viewport)
                        visible = !intersection.isNull && intersection.height > 0 && intersection.width > 0
                    } else { visible = false }
                    if visible != self.deliveredFeedbackVisibility {
                        self.deliveredFeedbackVisibility = visible
                        self.configuration.onFeedbackVisibility?(visible)
                    }
                }
                if self.readyPending && !self.readyDelivered {
                    self.readyPending = false; self.readyDelivered = true
                    self.configuration.onReady()
                }
            }
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            updateVisibleProse()
            scheduleProse()
            if !applyingSnapshot { queuePosition() }
        }
        func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool { readingAnchor = nil; heldRow = nil; findCell = nil; return true }
        func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
            setScrollInteraction(true)
            detachedByUser = true
            // Keep any pending `readingAnchor`: it compensates for a snapshot already in flight or
            // awaiting `layoutDidSettle()`, and clearing it drops the offset shift for prepended rows.
            pendingRequest = nil; pendingAlignment = nil; heldRow = nil; findCell = nil
            initiallyPositioned = true
            waitingForDeceleration = false
            interactionEvents.append(.began); scheduleCallbacks()
            flushDeferredRows()
        }
        func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
            waitingForDeceleration = decelerate
            if !decelerate { finishDragging() }
        }
        func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { waitingForDeceleration = false; finishDragging() }
        @objc private func panStateChanged(_ pan: UIPanGestureRecognizer) {
            guard scrollInteractionActive, pan.state == .cancelled || pan.state == .failed else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.active, self.scrollInteractionActive,
                      !self.collection.isDragging, !self.collection.isDecelerating else { return }
                self.waitingForDeceleration = false
                self.finishDragging()
            }
        }
        private func setScrollInteraction(_ active: Bool) {
            guard scrollInteractionActive != active else { return }
            scrollInteractionActive = active
            configuration.onScrollInteraction?(active)
            if active { IOSTempo.shared.beginScroll() } else { IOSTempo.shared.endScroll() }
        }
        private func flushDeferredRows() {
            guard deferredRows else { return }
            // A new configuration may already have applied the history page by the next turn.
            DispatchQueue.main.async { [weak self] in
                guard let self, self.deferredRows else { return }
                self.applyLatestRows()
            }
        }
        private func finishDragging() {
            setScrollInteraction(false)
            flushDeferredRows()
            let current = position()
            detachedByUser = !current.nearBottom
            interactionEvents.append(.ended(current.nearBottom))
            queuePosition()
            collection.setNeedsLayout()
        }

        func tearDown() {
            setScrollInteraction(false)
            active = false; lifetime = UUID()
            collection?.delegate = nil
            collection?.panGestureRecognizer.removeTarget(self, action: #selector(panStateChanged(_:)))
            collection?.didLayout = nil; collection?.didChangeContentSize = nil; collection?.willScrollForAccessibility = nil
            pendingRequest = nil; pendingAlignment = nil; readingAnchor = nil; heldRow = nil; deferredRows = false
            sizingHost = nil
            proseLayouts.removeAll(); proseCost = 0; proseTrimFloor = 0; requestedHighlights.removeAll()
            interactionEvents.removeAll(); pendingPosition = nil; reportedHeights.removeAll()
            revealDeadline?.cancel(); revealDeadline = nil
            pendingParentEnvironment = nil
        }
    }
}

/// A stable observed root forwards the complete parent environment without recreating cell
/// configurations on every SwiftUI update. Publication happens outside representable updates.
@MainActor @Observable
final class TranscriptHostingEnvironment {
    var values: EnvironmentValues
    var viewportHeight: CGFloat?
    init(values: EnvironmentValues) { self.values = values }
}

private struct TranscriptHostedRow: View {
    let row: ConversationTranscriptList.Row
    let environment: TranscriptHostingEnvironment
    let onRead: () -> Void
    var onHeight: (CGFloat) -> Void = { _ in }
    var body: some View {
        // The row always takes its ideal height, never one squeezed by a stale cell frame, and
        // reports it so the layout can follow content that settles later.
        TranscriptTopAligned {
            row.content.id(row.id)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { onHeight($0) }
        }
            .environment(\.conversationReadAction, {
                onRead()
                environment.values.conversationReadAction()
            })
            .environment(\.conversationViewportHeight, environment.viewportHeight)
            .environment(\.self, environment.values)
    }
}

/// Fills the cell's height and hangs the row from its top, so a cell that is momentarily the
/// wrong height clips or pads the row's end rather than centring it. Fitting probes (no height
/// proposed, or none to speak of) get the row's ideal height.
private struct TranscriptTopAligned: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let ideal = subviews.first?.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil)) ?? .zero
        let width = proposal.width ?? ideal.width
        if let height = proposal.height, height.isFinite, height >= 1 { return CGSize(width: width, height: height) }
        return CGSize(width: width, height: ideal.height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: nil))
    }
}

@MainActor
private final class TranscriptCollectionView: UICollectionView {
    var didLayout: (() -> Void)?
    var didChangeContentSize: (() -> Void)?
    /// A VoiceOver page scroll is the reader scrolling, though nothing is dragged.
    var willScrollForAccessibility: (() -> Void)?
    override var contentSize: CGSize {
        didSet { if contentSize != oldValue { didChangeContentSize?() } }
    }
    override func layoutSubviews() { super.layoutSubviews(); didLayout?() }
    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        willScrollForAccessibility?()
        return super.accessibilityScroll(direction)
    }
}

/// Hosted rows are clipped to their frame: a height that has not been adopted yet can
/// never paint over the neighbouring row.
@MainActor
final class TranscriptCell: UICollectionViewCell {
    var knownHeight: () -> CGFloat? = { nil }
    var didFit: () -> Void = {}
    override init(frame: CGRect) { super.init(frame: frame); clipsToBounds = true }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    override func prepareForReuse() {
        super.prepareForReuse()
        contentView.layer.removeAllAnimations(); contentView.alpha = 1; contentView.transform = .identity
    }

    /// Fit the height at the layout's width; the width is never the cell's to choose.
    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let fitted = layoutAttributes.copy() as! UICollectionViewLayoutAttributes
        let width = layoutAttributes.size.width
        if let known = knownHeight() {
            fitted.size = CGSize(width: width, height: known)
            return fitted
        }
        defer { didFit() }
        let size = contentView.systemLayoutSizeFitting(CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
                                                       withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        let scale = max(1, traitCollection.displayScale)
        fitted.size = CGSize(width: width, height: max(1, (size.height * scale).rounded(.up) / scale))
        return fitted
    }
}

/// A single vertical column whose item heights come from the cells themselves. Heights are
/// remembered by row id, so reconfigured, reused and history-shifted rows keep their real
/// height; unseen rows start from an estimate. When a row above the reader settles to a
/// different height, the content offset absorbs the difference so nothing on screen moves.
@MainActor
final class TranscriptLayout: UICollectionViewLayout {
    var identifier: (IndexPath) -> String? = { _ in nil }
    var willResize: (() -> Void)?
    private static let estimate: CGFloat = 96
    private var heights: [String: (width: CGFloat, height: CGFloat)] = [:]
    private var frames: [UICollectionViewLayoutAttributes] = []
    private var contentHeight: CGFloat = 0
    /// The column rows are laid out and measured at, centred in `boundsWidth`.
    private var width: CGFloat = 0
    private var boundsWidth: CGFloat = 0
    private var columnX: CGFloat = 0
    private var rebuild = true
    private var reflowFrom: Int?
    /// The frames before a batch update, kept until the update's animation is set up.
    private var previousFrames: [UICollectionViewLayoutAttributes] = []
    /// The frames before the last reflow (a row changed height in place), for the rows that come into or go
    /// out of view as it animates.
    private var reflowedFrames: [UICollectionViewLayoutAttributes] = []

    override var collectionViewContentSize: CGSize { CGSize(width: boundsWidth, height: contentHeight) }

    /// Rows keep a readable measure on a wide window; the scroll view still spans it, so the margins scroll too.
    static func columnWidth(_ boundsWidth: CGFloat) -> CGFloat { min(boundsWidth, RiffetMetrics.readingWidth) }

    override func invalidateLayout(with context: UICollectionViewLayoutInvalidationContext) {
        if context.invalidateEverything || context.invalidateDataSourceCounts { rebuild = true }
        super.invalidateLayout(with: context)
    }

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool {
        if newBounds.width != boundsWidth {
            willResize?()
            rebuild = true
            return true
        }
        return false
    }

    override func prepare() {
        super.prepare()
        guard let collectionView else { return }
        let count = collectionView.numberOfSections > 0 ? collectionView.numberOfItems(inSection: 0) : 0
        if collectionView.bounds.width != boundsWidth || count != frames.count { rebuild = true }
        boundsWidth = collectionView.bounds.width
        width = Self.columnWidth(boundsWidth)
        let scale = max(1, collectionView.traitCollection.displayScale)
        columnX = ((boundsWidth - width) / 2 * scale).rounded() / scale
        let start: Int
        if rebuild { start = 0; previousFrames = frames; reflowedFrames = []; frames.removeAll(keepingCapacity: true) }
        else if let from = reflowFrom, from < frames.count { start = from; reflowedFrames = frames; frames.removeSubrange(from...) }
        else { reflowFrom = nil; return }
        rebuild = false; reflowFrom = nil
        var y = start > 0 ? frames[start - 1].frame.maxY : 0
        frames.reserveCapacity(count)
        for item in start..<count {
            let path = IndexPath(item: item, section: 0)
            let attributes = UICollectionViewLayoutAttributes(forCellWith: path)
            let height = height(for: identifier(path))
            attributes.frame = CGRect(x: columnX, y: y, width: width, height: height)
            frames.append(attributes)
            y += height
        }
        contentHeight = y
        if heights.count > 8192 {
            let live = Set((0..<count).compactMap { identifier(IndexPath(item: $0, section: 0)) })
            heights = heights.filter { live.contains($0.key) }
        }
    }

    func knownHeight(_ id: String) -> (width: CGFloat, height: CGFloat)? { heights[id] }
    /// A height fitted before the row is inserted (see `measureEntering`).
    func remember(height: CGFloat, width: CGFloat, for id: String) { heights[id] = (width, height) }

    // MARK: Opening and closing
    // The stock insert fades rows in at their place while the rows below slide across them: text
    // over text. Here an inserted run of rows unfolds from the line above it, each row clipped to its
    // growing frame (the cell clips and hangs its content from the top), so the run always fills
    // exactly the gap the rows below have opened. A removed run folds back the same way.

    /// An update made only of inserts and deletes; any other keeps the stock animation.
    private struct Update {
        let previous: [UICollectionViewLayoutAttributes]
        /// Sorted; after and before the update respectively.
        let inserted: [Int]
        let deleted: [Int]
        var unfoldLines: [Int: CGFloat] = [:]
        var foldLines: [Int: CGFloat] = [:]

        func new(forOld old: Int) -> Int {
            var new = old - deleted.prefix { $0 < old }.count
            for item in inserted where item <= new { new += 1 }
            return new
        }
        func old(forNew new: Int) -> Int {
            var old = new - inserted.prefix { $0 < new }.count
            for item in deleted where item <= old { old += 1 }
            return old
        }
    }
    private var update: Update?

    override func prepare(forCollectionViewUpdates updateItems: [UICollectionViewUpdateItem]) {
        super.prepare(forCollectionViewUpdates: updateItems)
        update = nil
        defer { previousFrames = [] }
        var inserted: [Int] = [], deleted: [Int] = []
        for item in updateItems {
            switch item.updateAction {
            case .insert: guard let path = item.indexPathAfterUpdate, path.section == 0 else { return }; inserted.append(path.item)
            case .delete: guard let path = item.indexPathBeforeUpdate, path.section == 0 else { return }; deleted.append(path.item)
            default: return
            }
        }
        guard previousFrames.count == frames.count - inserted.count + deleted.count else { return }
        var update = Update(previous: previousFrames, inserted: inserted.sorted(), deleted: deleted.sorted())
        for run in Self.runs(update.inserted) where run.upperBound < frames.count {
            let line = frames[run.lowerBound].frame.minY
            for item in run { update.unfoldLines[item] = line }
        }
        for run in Self.runs(update.deleted) {
            // The row above the run, where it is after the update.
            let above = run.lowerBound > 0 ? update.new(forOld: run.lowerBound - 1) : -1
            guard above < frames.count else { continue }
            if update.unfoldLines[above + 1] != nil {
                // Replaced in place: both runs would share one gap, so both keep the stock crossfade.
                var item = above + 1
                while update.unfoldLines.removeValue(forKey: item) != nil { item += 1 }
                continue
            }
            let line = above >= 0 ? frames[above].frame.maxY : 0
            for item in run { update.foldLines[item] = line }
        }
        self.update = update
    }

    override func finalizeCollectionViewUpdates() {
        super.finalizeCollectionViewUpdates()
        update = nil
    }

    override func initialLayoutAttributesForAppearingItem(at itemIndexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        let item = itemIndexPath.item
        guard let update else { return reflowed(itemIndexPath) ?? super.initialLayoutAttributesForAppearingItem(at: itemIndexPath) }
        guard itemIndexPath.section == 0, item < frames.count else { return super.initialLayoutAttributesForAppearingItem(at: itemIndexPath) }
        if let line = update.unfoldLines[item] {
            // Opacity is the content's (`Controller.fadeIn`): the row itself only unfolds.
            let attributes = frames[item].copy() as! UICollectionViewLayoutAttributes
            attributes.frame = CGRect(x: attributes.frame.minX, y: line, width: attributes.frame.width, height: 0)
            return attributes
        }
        // A row that comes in from beyond the edge slides from where it was, not in place.
        let old = update.old(forNew: item)
        guard update.inserted.firstIndex(of: item) == nil, old < update.previous.count else { return super.initialLayoutAttributesForAppearingItem(at: itemIndexPath) }
        let attributes = UICollectionViewLayoutAttributes(forCellWith: itemIndexPath)
        attributes.frame = update.previous[old].frame
        return attributes
    }

    override func finalLayoutAttributesForDisappearingItem(at itemIndexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        let item = itemIndexPath.item
        guard let update else {
            // A row pushed out of view by one that grew in place slides out with the rest; left alone, it would
            // hold still under the rows sliding over it and vanish when they stop.
            guard itemIndexPath.section == 0, item < frames.count else { return super.finalLayoutAttributesForDisappearingItem(at: itemIndexPath) }
            return frames[item].copy() as? UICollectionViewLayoutAttributes
        }
        guard itemIndexPath.section == 0, item < update.previous.count else { return super.finalLayoutAttributesForDisappearingItem(at: itemIndexPath) }
        let attributes = UICollectionViewLayoutAttributes(forCellWith: itemIndexPath)
        if let line = update.foldLines[item] {
            let frame = update.previous[item].frame
            attributes.frame = CGRect(x: frame.minX, y: line, width: frame.width, height: 0)
            return attributes
        }
        // A row that leaves past the edge slides to where it now is.
        let new = update.new(forOld: item)
        guard update.deleted.firstIndex(of: item) == nil, new < frames.count else { return super.finalLayoutAttributesForDisappearingItem(at: itemIndexPath) }
        attributes.frame = frames[new].frame
        return attributes
    }

    /// Where a row was before the last reflow, for one that comes into view as a row above it shrinks in place.
    private func reflowed(_ path: IndexPath) -> UICollectionViewLayoutAttributes? {
        guard path.section == 0, path.item < reflowedFrames.count, path.item < frames.count else { return nil }
        let attributes = frames[path.item].copy() as! UICollectionViewLayoutAttributes
        attributes.frame = reflowedFrames[path.item].frame
        return attributes
    }

    /// Consecutive items of a sorted list, as ranges.
    private static func runs(_ items: [Int]) -> [ClosedRange<Int>] {
        var result: [ClosedRange<Int>] = []
        for item in items {
            if let last = result.last, last.upperBound + 1 == item { result[result.count - 1] = last.lowerBound...item }
            else { result.append(item...item) }
        }
        return result
    }

    private func height(for id: String?) -> CGFloat {
        guard let id, let known = heights[id] else { return Self.estimate }
        // A height from another width is still a better guess than the estimate.
        return known.height
    }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        var low = 0, high = frames.count
        while low < high {
            let mid = (low + high) / 2
            if frames[mid].frame.maxY <= rect.minY { low = mid + 1 } else { high = mid }
        }
        var result: [UICollectionViewLayoutAttributes] = []
        var index = low
        while index < frames.count, frames[index].frame.minY < rect.maxY { result.append(frames[index]); index += 1 }
        return result
    }

    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        indexPath.section == 0 && indexPath.item < frames.count ? frames[indexPath.item] : nil
    }

    override func shouldInvalidateLayout(forPreferredLayoutAttributes preferredAttributes: UICollectionViewLayoutAttributes,
                                         withOriginalAttributes originalAttributes: UICollectionViewLayoutAttributes) -> Bool {
        guard preferredAttributes.representedElementCategory == .cell, preferredAttributes.size.width == width else { return false }
        let path = originalAttributes.indexPath
        guard path.item < frames.count else { return false }
        if abs(preferredAttributes.size.height - frames[path.item].frame.height) > 0.5 { return true }
        // Same height: remember it as measured so it is no longer an estimate.
        if let id = identifier(path) { heights[id] = (width, frames[path.item].frame.height) }
        return false
    }

    override func invalidationContext(forPreferredLayoutAttributes preferredAttributes: UICollectionViewLayoutAttributes,
                                      withOriginalAttributes originalAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutInvalidationContext {
        let context = super.invalidationContext(forPreferredLayoutAttributes: preferredAttributes, withOriginalAttributes: originalAttributes)
        record(height: preferredAttributes.size.height, at: originalAttributes.indexPath, in: context)
        return context
    }

    /// Adopt a height a row reported after display (see `adoptReportedHeights`).
    func adopt(height: CGFloat, at path: IndexPath) {
        guard height > 0, path.section == 0, path.item < frames.count, abs(height - frames[path.item].frame.height) > 0.5 else { return }
        let context = UICollectionViewLayoutInvalidationContext()
        context.invalidateItems(at: [path])
        record(height: height, at: path, in: context)
        invalidateLayout(with: context)
    }

    private func record(height: CGFloat, at path: IndexPath, in context: UICollectionViewLayoutInvalidationContext) {
        guard path.section == 0, path.item < frames.count, let id = identifier(path) else { return }
        let frame = frames[path.item].frame
        heights[id] = (width, height)
        reflowFrom = min(reflowFrom ?? path.item, path.item)
        let delta = height - frame.height
        if delta != 0, keepsReaderStill(for: frame) { context.contentOffsetAdjustment.y += delta }
        if delta != 0 { invalidateFollowing(path.item, in: context) }
    }

    /// A partial invalidation only refreshes the items it names; the rows below a row that changed
    /// height move too, or a grown row (an opened thought, a loaded image) paints under the next one.
    private func invalidateFollowing(_ item: Int, in context: UICollectionViewLayoutInvalidationContext) {
        guard let collectionView, item + 1 < frames.count else { return }
        let lastVisible = collectionView.indexPathsForVisibleItems.lazy.filter { $0.section == 0 }.map(\.item).max() ?? item
        let end = min(frames.count - 1, max(lastVisible, item) + 8)
        guard end > item else { return }
        context.invalidateItems(at: (item + 1...end).map { IndexPath(item: $0, section: 0) })
    }

    /// A row entirely above the viewport always grows upward. A row crossing the top edge
    /// does so only while the reader is scrolling (it is being revealed); at rest it grows
    /// downward, so a tapped disclosure stays where the finger is.
    private func keepsReaderStill(for frame: CGRect) -> Bool {
        guard let collectionView else { return false }
        let top = collectionView.contentOffset.y + collectionView.adjustedContentInset.top
        if frame.maxY <= top + 0.5 { return true }
        return frame.minY < top && (collectionView.isTracking || collectionView.isDragging || collectionView.isDecelerating)
    }
}
