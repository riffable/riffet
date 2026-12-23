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
        var animated = false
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

        var configuration: ConversationTranscriptList
        let hostingEnvironment: TranscriptHostingEnvironment
        private var pendingParentEnvironment: EnvironmentValues?
        var rowsByID: [String: Row] = [:]
        private var orderedRows: [Row] = []
        var orderedIDs: [String] = []
        private var lastRowsToken: Int?
        private var appliedRevisions: [String: AnyHashable] = [:]
        /// Cell kind tag per applied row (`0` hosted SwiftUI, `1..4` native UIKit, `10` prose) so kind transitions reload instead of reconfigure.
        private var appliedKindTag: [String: UInt8] = [:]
        var viewportHeight: CGFloat?
        /// Rows to refit for a new viewport height, at the next snapshot.
        private var viewportChanged: Set<String> = []
        private var lastSettledWidth: CGFloat = 0
        var environmentRevision = 0
        private var appliedEnvironmentRevision = 0
        private var appliedCriticalRefreshRevision: AnyHashable?
        private var appliedRequestedRefreshRevision: Int64?
        private var environmentRefreshScheduled = false
        var dataSource: UICollectionViewDiffableDataSource<Int, String>!
        private var registration: UICollectionView.CellRegistration<TranscriptCell, String>!
        var layout: TranscriptLayout!
        var collection: TranscriptCollectionView!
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
        var active = true
        var lifetime = UUID()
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
        var measuredFingerprints: [String: String] = [:]
        /// The list stays transparent until the first position and visible heights have settled.
        private var revealed = false
        private var feedbackRevealed = false
        private var revealDeadline: DispatchWorkItem?
        private var proseRegistration: UICollectionView.CellRegistration<TranscriptProseCell, String>!
        private var singleLineNativeRegistration: UICollectionView.CellRegistration<TranscriptSingleLineNativeCell, String>!
        private var userBubbleRegistration: UICollectionView.CellRegistration<TranscriptUserBubbleCell, String>!
        /// Prose rows laid out, by row id, with the fingerprint they were laid out for.
        var proseLayouts: [String: (fingerprint: String, layout: TranscriptProseLayout, cost: Int)] = [:]
        var proseCost = 0
        /// What was left after the last trim when the rows it may not drop held more than the budget: no trim
        /// again until the cost grows past it by a quarter of the budget, or every layout stored would sort all rows.
        var proseTrimFloor = 0
        /// Coalesced background prose layout request (at most one in-flight and one pending per row).
        struct PendingProseJob {
            let content: TranscriptProseContent
            let fingerprint: String
            let style: TranscriptProseStyle
            let width: CGFloat
            let replacing: Bool
            let generation: Int
        }
        var proseInFlight: Set<String> = []
        var proseInFlightFingerprints: [String: String] = [:]
        var prosePending: [String: PendingProseJob] = [:]
        var proseNextGeneration: [String: Int] = [:]
        var proseAppliedGeneration: [String: Int] = [:]
        var proseScheduled = false
        var proseStyle: (revision: Int, codeTheme: String?, palette: String, style: TranscriptProseStyle)?
        /// Inline formulas already asked for, so a formula that fails to render is not asked for on every pass.
        var requestedFormulas: Set<ConversationInlineMathRequest> = []
        /// Code highlighted or being highlighted, by `hashValue`: each is asked for once, so a result too large
        /// for the highlighter's cache cannot start a highlight and relayout loop.
        var requestedHighlights: Set<Int> = []
        /// Bounded concurrent off-main worker pool scaled by `IOSTempo` (3 workers on nominal A18 Pro, 1 under thermal/LPM).
        static let proseQueue: OperationQueue = {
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

        /// Content that settles after the cell is shown (a loaded image, rendered math, a disclosure)
        /// reports its own height; this does not depend on UIKit's self-sizing invalidation.
        func contentHeightChanged(_ id: String, _ height: CGFloat) {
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
        func beginReading(_ id: String) {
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
                if collection?.isScrollAnimating == true { collection.stopScrollingAndZooming() }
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

        private var tapBegan: TimeInterval = 0
        /// With a hardware keyboard, the field can be focused without a keyboard notification.
        /// Ignore long presses and leave selection handles and inline editors alone.
        @objc private func dismissKeyboard(_ recognizer: UITapGestureRecognizer) {
            guard ProcessInfo.processInfo.systemUptime - tapBegan < 0.35 else { return }
            let point = recognizer.location(in: collection)
            if let hit = collection.hitTest(point, with: nil), Self.isTextInteraction(hit, inside: collection) { return }
            collection.window?.endEditing(true)
        }
        private static func isTextInteraction(_ view: UIView, inside root: UIView) -> Bool {
            var cursor: UIView? = view
            while let current = cursor, current !== root {
                if current is UITextField { return true }
                if let textView = current as? UITextView, textView.isEditable || textView.isFirstResponder { return true }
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
                if !isInteracting && !collection.isScrollAnimating {
                    if let alignment = pendingAlignment {
                        pendingAlignment = nil
                        align(alignment)
                    } else if let request = pendingRequest {
                        if request.target.map({ dataSource.indexPath(for: $0) != nil }) ?? true {
                            pendingRequest = nil
                            initiallyPositioned = true
                            if request.animated, request.target == nil, !UIAccessibility.isReduceMotionEnabled,
                               maximumOffset - collection.contentOffset.y > 1 {
                                collection.setContentOffset(CGPoint(x: collection.contentOffset.x, y: maximumOffset), animated: true)
                            } else {
                                startAlignment(Alignment(target: request.target, anchor: request.anchor))
                            }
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
        var viewport: CGRect {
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
                // The actions are at the bottom. Seeing only the title must not hide the shortcut.
                let controls = min(frame.height, RiffetMetrics.hitTarget)
                approvalVisible = frame.maxY <= readable.maxY && frame.maxY - controls >= readable.minY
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
        func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
            collection.setNeedsLayout()
            queuePosition()
        }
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
            proseInFlight.removeAll(); proseInFlightFingerprints.removeAll(); prosePending.removeAll()
            proseNextGeneration.removeAll(); proseAppliedGeneration.removeAll()
            interactionEvents.removeAll(); pendingPosition = nil; reportedHeights.removeAll()
            revealDeadline?.cancel(); revealDeadline = nil
            pendingParentEnvironment = nil
        }
    }
}
