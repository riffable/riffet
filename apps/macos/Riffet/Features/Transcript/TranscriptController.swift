import AppKit
import Observation
import QuartzCore
import RiffetKit

/// The conversation transcript in AppKit: an `NSTableView` whose rows are laid out on a background
/// queue (`RowBuilder`) and only placed on the main thread. Rows keep their layout until their
/// content, width, style or the reader's disclosures change; a streamed chunk re-lays out the row it
/// grew. Follows new output at the bottom until the reader scrolls up, keeps what they read in place
/// while rows above change, and opens long conversations from the end.
@MainActor
final class TranscriptController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    private struct Visible { weak var controller: TranscriptController? }
    /// Transcripts on screen, in the order they appeared. Each window has its own, and a subagent's
    /// can sit beside the main one, so lookups go by window rather than by "the last one shown".
    private static var visible: [Visible] = []

    /// The reader sent a message in conversation [sessionId]: its transcripts on screen follow the
    /// end if they are still on the latest turn (`followSent()`).
    static func followSent(in sessionId: String) {
        for controller in visible.compactMap(\.controller) where controller.showsChrome && !controller.covered && controller.feed?.sessionId == sessionId {
            controller.followSent()
        }
    }

    /// The transcript in `window` that appeared last.
    static func active(in window: NSWindow?, includingCovered: Bool = false) -> TranscriptController? {
        guard let window else { return nil }
        // One kept under the home page or a page is not what the reader is looking at.
        return visible.reversed().lazy.compactMap(\.controller).first { $0.view.window === window && (includingCovered || !$0.covered) }
    }

    struct LayoutKey: Equatable {
        let source: ObjectIdentifier?
        let width: CGFloat
        let style: String
        let version: Int
        let gap: RowGap?
        let suppressesHeldFooter: Bool
        let speed: String?
        let stale: Bool
        let resources: Int
        let supportsRecovery: Bool
        let failureActions: Set<String>
        let blockageNoticeRunId: String?
        let messageCheckRunId: String?
        let messageCheckLabel: String?
        let unconfirmedStop: Bool
        let callStateKey: String?
    }

    final class Entry: @unchecked Sendable {
        let key: String
        let source: RowSource
        let identity: AnyObject?
        let layout: RowLayout?
        let layoutKey: LayoutKey?
        let height: CGFloat

        init(key: String, source: RowSource, identity: AnyObject?, layout: RowLayout?, layoutKey: LayoutKey?, height: CGFloat) {
            self.key = key
            self.source = source
            self.identity = identity
            self.layout = layout
            self.layoutKey = layoutKey
            self.height = height
        }
    }

    private struct BuildInput: @unchecked Sendable {
        let feed: TranscriptFeed
        let width: CGFloat
        let viewport: CGFloat
        let style: TranscriptStyle
        let ui: TranscriptUIStore
        let previous: [String: Entry]
        let byIdentity: [ObjectIdentifier: Entry]
        let priority: Set<String>
        let reading: Set<String>
        let refresh: [String: Int]
        let tail: (any TimelineRow)?
        let fresh: Bool
        let hasInteraction: Bool
        let interactionHeight: CGFloat
        let toolMemo: ToolPresentationMemo
    }

    private struct BuildOutput: @unchecked Sendable {
        let entries: [Entry]
        let tokens: [String: TokenTag]
        let turns: [TurnTick]
        let flags: Set<String>
        let held: String?
        let complete: Bool
        let input: BuildInput
    }

    let ui: TranscriptUIStore
    let scrollState: TranscriptScrollState
    var actions = TranscriptActions()
    var pendingRunIds: Set<String> = [] {
        didSet {
            guard pendingRunIds != oldValue, isViewLoaded else { return }
            for cell in visibleCells() { cell.refreshFooters() }
        }
    }
    /// Kept under the home page or a page, off screen: its shortcuts stand down.
    var covered = false {
        didSet {
            if covered != oldValue { interactionModel?.covered = covered }
        }
    }
    private let feedProvider: @MainActor () -> TranscriptFeed?

    let scrollView = TranscriptScrollView()
    let table = TranscriptTable()
    private let layoutWorker = TranscriptLayoutWorker()
    private let toolMemo = ToolPresentationMemo()
    var entries: [Entry] = []
    var feed: TranscriptFeed?
    var style: TranscriptStyle
    private var building = false
    private var dirty = false
    private var deferredBuild = false
    private var deferredBuildTimer: DispatchWorkItem?
    var revealed = false
    /// Set a moment after the first reveal; see [prefetchWhenIdle].
    private var idle = false
    private var following = true
    private var userScrolling = false
    private var scrollingAway = false
    private var userScrollEnds: DispatchWorkItem?
    private var programmatic = false
    private var lastWidth: CGFloat = 0
    private var refresh: [String: Int] = [:]
    var clock: Timer?
    private var observers: [NSObjectProtocol] = []
    var benchTail: (any TimelineRow)?
    private var pendingFocus: TranscriptFocus?
    private var focusProvider: (@MainActor () -> TranscriptFocus?)?
    private var focusHandled: UUID?
    /// 会话内查找: its state read inside the observation, and how a hit's key maps to a row here.
    var findProvider: (@MainActor () -> FindState?)?
    var findRow: ((String) -> (row: String, item: String?)?)?
    var findHandled: Int64 = 0
    var pendingFind: FindTarget?
    /// The occurrence on show, held until the next target or the end of find.
    var findShown: (row: String, nth: Int, needle: String)?
    /// The row find landed on without marking words in it (a folded tool's command, several items
    /// in one row): tinted until the next step or the end of find, as marked words stay.
    var findHeld: String?
    var findNeedle = ""
    /// Older pages read for the pending focus.
    private var focusPages = 0
    /// Holds a focused row in place while the transcript settles (`settle(on:quote:)`).
    private var settleTimer: Timer?
    /// The conversation's marks (收藏), read inside the observation like the feed.
    var marksProvider: (@MainActor () -> [Mark])?
    let markIndex = TranscriptMarkIndex()
    private var turnKeys: [String: Int] = [:]
    /// The turn rail, back-to-bottom button and width handle (off for a subagent's transcript).
    var showsChrome = true
    let rail = TurnRailView()
    /// The overview column carries the turn navigation, so the rail is not drawn as well.
    var railHidden = false {
        didSet { if railHidden != oldValue { layoutChrome() } }
    }
    /// Height of the floating composer dock overlaid at the bottom of the transcript.
    var bottomInset: CGFloat = 0 {
        didSet {
            guard abs(bottomInset - oldValue) > 0.5 else { return }
            applyBottomInset()
        }
    }
    /// Height of floating overlays anchored above the measured dock (excluded from `contentInsets.bottom`).
    var aboveOverlayHeight: CGFloat = 0 {
        didSet {
            guard abs(aboveOverlayHeight - oldValue) > 0.5 else { return }
            layoutBottomChrome()
        }
    }
    let chapters = ChapterNavigationView()
    let chapterClip = ChapterNavigationClipView()
    var chapterRowKey: String?
    var chapterRowIndex: Int?
    private var chapterActive = 0
    private var chapterNavigationEnabled = true
    private let preview = TurnPreviewView()
    let back = BackToBottomView()
    let interactionPill = InteractionPillView()
    let handle = WidthHandleView()
    private var interactionModel: HostedInteractionModel?
    var interactionHost: TranscriptInteractionCell?
    private var hasInteraction = false
    private var interactionId: String?
    private var interactionRevision: String?
    private var interactionHeight: CGFloat = TranscriptInteractionCell.topGap + 120
    private var keyMonitor: Any?
    /// The column width the current layouts were made for.
    private var column: CGFloat = 0
    /// Where the reader was when this conversation's list was last torn down; kept up to date while
    /// reading, and applied once, when the first rows go on screen.
    private let memory: TranscriptMemory?
    private var pendingRestore: TranscriptMemory.Anchor?
    weak var hoverTarget: (NSView & HoverTarget)?
    var cursorShown: NSCursor?
    var hoveredRow: String?
    var restingRow: String?
    var restTimer: Timer?
    var tipOwner: (view: NSView, text: String, id: UUID)?

    init(ui: TranscriptUIStore, scrollState: TranscriptScrollState, feed: @escaping @MainActor () -> TranscriptFeed?, focus: (@MainActor () -> TranscriptFocus?)? = nil, memory: TranscriptMemory? = nil) {
        self.ui = ui
        self.scrollState = scrollState
        self.memory = memory
        feedProvider = feed
        focusProvider = focus
        style = TranscriptStyle.current(dark: NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
        super.init(nibName: nil, bundle: nil)
        scrollState.controller = self
        if let memory, !memory.atBottom { pendingRestore = memory.anchor }
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        layoutWorker.stop()
        deferredBuildTimer?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
        clock?.invalidate()
        settleTimer?.invalidate()
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
    }

    private func applyChromeStyle() {
        rail.style = style
        chapters.style = style
        preview.style = style
        back.style = style
        interactionPill.style = style
        handle.style = style
    }

    /// ⌘↓ goes back to the latest output, unless a text view wants it (the end of a draft).
    private func backShortcut(_ event: NSEvent) -> Bool {
        guard !covered, event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command, event.keyCode == 125,
              view.window?.isKeyWindow == true, view.window === event.window, !scrollState.atBottom, view.superview != nil,
              !(view.window?.firstResponder is NSTextView) else { return false }
        scrollToBottom(animated: true)
        return true
    }

    // MARK: View

    override func loadView() {
        let root = TranscriptRootView()
        root.onAppearanceChange = { [weak self] in self?.restyle() }
        root.onLayout = { [weak self] in self?.widthChanged() }
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("row"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)
        table.headerView = nil
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.selectionHighlightStyle = .none
        table.usesAutomaticRowHeights = false
        table.style = .plain
        table.gridStyleMask = []
        table.rowSizeStyle = .custom
        table.allowsTypeSelect = false
        table.focusRingType = .none
        table.refusesFirstResponder = true
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.dataSource = self
        table.delegate = self
        scrollView.documentView = table
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.automaticallyAdjustsContentInsets = false
        if bottomInset > 0 {
            var insets = scrollView.contentInsets
            insets.bottom = bottomInset
            scrollView.contentInsets = insets
        }
        scrollView.horizontalScrollElasticity = .none
        scrollView.onWheel = { [weak self] event in
            self?.userScrolled(after: 0.35, event: event)
        }
        scrollView.alphaValue = 0
        scrollView.frame = root.bounds
        scrollView.autoresizingMask = [.width, .height]
        root.addSubview(scrollView)
        if showsChrome {
            chapterClip.addSubview(chapters)
            for chrome in [handle, rail, back, interactionPill, chapterClip, preview] as [NSView] { root.addSubview(chrome) }
            chapters.onVisibilityChange = { [weak self] in
                guard let self else { return }
                self.handle.isHidden = !self.chapters.isHidden
                self.updateChapterEmphasis()
            }
            chapters.onHoverChange = { [weak self] in self?.updateChapterEmphasis() }
            rail.preview = preview
            rail.onJump = { [weak self] turn in self?.scroll(to: nativeString(turn.rowKey), center: false, animated: true) }
            chapters.onJump = { [weak self] index in
                guard let self, !self.chapters.exiting, let key = self.chapters.ownerKey,
                      let values = self.entries.first(where: { $0.key == key })?.layout?.chapters,
                      values.indices.contains(index) else { return }
                self.settle(on: key, item: nil, quote: nil, chapter: values[index].id)
            }
            back.onClick = { [weak self] in self?.scrollToBottom(animated: true) }
            interactionPill.onClick = { [weak self] in self?.scrollToInteraction(animated: true) }
            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                nonisolated(unsafe) let event = event
                return MainActor.assumeIsolated { self?.backShortcut(event) == true ? nil : event }
            }
        }
        applyChromeStyle()
        view = root

        let clip = scrollView.contentView
        clip.postsBoundsChangedNotifications = true
        clip.postsFrameChangedNotifications = true
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: NSView.boundsDidChangeNotification, object: clip, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.scrolled() }
        })
        observers.append(center.addObserver(forName: NSView.frameDidChangeNotification, object: clip, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.widthChanged()
                self?.viewportChanged()
            }
        })
        observers.append(center.addObserver(forName: NSScrollView.willStartLiveScrollNotification, object: scrollView, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.userScrolling = true
                self.pendingFind = nil
                if self.pendingFocus?.readingTurn != nil { self.pendingFocus = nil }
                self.setHoverTarget(nil)
                self.showTip(nil, for: nil)
            }
        })
        observers.append(center.addObserver(forName: NSScrollView.didEndLiveScrollNotification, object: scrollView, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.userScrolled(after: 0.15) }
        })
        observers.append(center.addObserver(forName: TranscriptResources.notification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let token = note.userInfo?["token"] as? String else { return }
                self?.resourceReady(token)
            }
        })
        let tracking = NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        scrollView.addTrackingArea(tracking)
        observe()
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Self.visible.removeAll { $0.controller == nil || $0.controller === self }
        Self.visible.append(Visible(controller: self))
        TranscriptBench.current = self
    }

    override func viewWillDisappear() {
        super.viewWillDisappear()
        Self.visible.removeAll { $0.controller == nil || $0.controller === self }
        if TranscriptBench.current === self { TranscriptBench.current = nil }
        settleTimer?.invalidate()
        settleTimer = nil
        chapters.dismiss(immediately: true)
        lastTop = nil
    }

    var hostScrollView: NSScrollView { scrollView }

    // MARK: Feed

    /// Re-reads the feed whenever what it read changes, on the next turn of the main loop.
    private func observe() {
        let next = withObservationTracking {
            (feedProvider(), focusProvider?(), Self.styleSignature(), marksProvider?() ?? [], DisplayPreferences.shared.chapterNavigation, findProvider?(), DisplayPreferences.shared.railDots)
        } onChange: { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.observe() } }
        }
        applyFind(next.5)
        rail.dots = next.6
        if next.2 != styleSignature {
            styleSignature = next.2
            restyle()
        }
        if next.4 != chapterNavigationEnabled {
            chapterNavigationEnabled = next.4
            updateChapters()
        }
        accept(next.0)
        if markIndex.update(next.3) { refreshMarks() }
        if let focus = next.1, focus.token != focusHandled {
            pendingFocus = focus
            focusHandled = focus.token
            focusPages = 0
            applyFocusIfReady()
        }
    }

    /// A nil feed (nothing loaded yet) shows nothing here: the SwiftUI around the list draws the
    /// loading and failure states (`TranscriptPlaceholder`) until the first rows are on screen.
    private func accept(_ next: TranscriptFeed?) {
        guard let next else { return }
        if let feed, feed.same(as: next) { return }
        let previous = feed
        feed = next
        if style.hidden != next.hidden { style.hidden = next.hidden }
        // Priority transitions (first load, history page, turn start/stop, stop confirmation, failure
        // or blockage changes) apply immediately even mid-scroll; routine streaming deltas coalesce
        // while the user is actively scrolling (aligned with Android §2.3 / iOS §2.19).
        let immediate = previous == nil
            || previous?.older != next.older
            || previous?.sessionWorking != next.sessionWorking
            || next.working?.stopping == true
            || previous?.failureActions != next.failureActions
            || previous?.blockageNoticeRunId != next.blockageNoticeRunId
            || previous?.messageCheckRunId != next.messageCheckRunId
            || previous?.unconfirmedStopTarget != next.unconfirmedStopTarget
        requestBuild(immediate: immediate)
    }

    private var styleSignature = ""

    /// What the style is made of besides appearance; reading it inside the tracking registers it.
    private static func styleSignature() -> String {
        let preferences = DisplayPreferences.shared
        return "\(ThemeStore.shared.entry.id)|\(ThemeStore.shared.revision)|\(preferences.codeTheme)|\(ThemeStore.shared.codeThemeRevision)|\(AppearanceStore.shared.fonts.key)|\(preferences.textScale)|\(preferences.density)|\(preferences.contentWidth)|\(preferences.style.radii.control),\(preferences.style.radii.container),\(preferences.style.radii.floating),\(preferences.style.radii.card),\(preferences.style.text.readingLine)|\(preferences.style.fonts.ui),\(preferences.style.fonts.mono)|\(IconPack.shared.effective)"
    }

    /// The style changed (appearance, theme, text size, column width): every row lays out again.
    func restyle() {
        let dark = view.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        var next = TranscriptStyle.current(dark: dark)
        next.hidden = style.hidden
        guard next.key != style.key else { return }
        style = next
        applyChromeStyle()
        layoutChrome()
        if hasInteraction, let host = interactionHost {
            let measured = columnWidth(for: max(lastWidth, scrollView.contentView.bounds.width))
            let width = measured > 0 ? measured : (column > 0 ? column : style.column)
            if width > 0 {
                interactionModel?.columnWidth = width
                host.setLayout(inset: inset, columnWidth: width)
                updateInteractionRowHeight(host.measureHeight(for: width))
            }
        }
        requestBuild(immediate: true)
    }

    private func columnWidth(for width: CGFloat) -> CGFloat { max(0, min(style.column, width - style.gutter * 2)) }
    private var inset: CGFloat { floor((lastWidth - columnWidth(for: lastWidth)) / 2) }

    /// A new width relays out rows only when the reading column changes; otherwise (a sidebar or
    /// panel opening on a wide window) the rows just move, frame by frame of the animation.
    private func widthChanged() {
        let width = scrollView.contentView.bounds.width
        let changed = abs(width - lastWidth) > 0.5
        let targetColumn = columnWidth(for: width)
        if changed {
            lastWidth = width
            let inset = inset
            for cell in visibleCells() { cell.setInset(inset) }
            interactionModel?.columnWidth = targetColumn
            interactionHost?.setLayout(inset: inset, columnWidth: targetColumn)
        }
        // The chrome follows the rows after their inset changed, including clip-view resizing
        // that arrives before the root's layout callback during a sidebar toggle.
        layoutChrome()
        if changed, abs(targetColumn - column) > 0.5 {
            if hasInteraction, let host = interactionHost, targetColumn > 0 {
                updateInteractionRowHeight(host.measureHeight(for: targetColumn))
            }
            requestBuild(immediate: true)
        }
    }

    private func applyBottomInset() {
        guard isViewLoaded else { return }
        var insets = scrollView.contentInsets
        insets.bottom = bottomInset
        scrollView.contentInsets = insets
        layoutChrome()
        if following {
            scroll(toY: maxY)
        }
        scrolled()
    }

    func layoutChrome() {
        let bounds = view.bounds
        guard showsChrome, bounds.width > 0 else { return }
        let readableHeight = max(0, bounds.height - bottomInset)
        let railHeight = rail.preferredHeight
        rail.frame = NSRect(x: bounds.width - 6 - 26, y: (readableHeight - railHeight) / 2, width: 26, height: railHeight)
        rail.setShown(rail.turns.count >= 2 && !railHidden, animated: revealed)
        layoutBottomChrome()
        let shown = min(style.column + style.gutter * 2, bounds.width)
        let x = min(bounds.width - 8, (bounds.width + shown) / 2 + 6)
        handle.frame = NSRect(x: x - 7, y: (readableHeight - 120) / 2, width: 14, height: 120)
        layoutChapters()
    }

    private func layoutBottomChrome() {
        guard isViewLoaded else { return }
        let bounds = view.bounds
        guard showsChrome, bounds.width > 0 else { return }
        let bottomAnchor = bounds.height - bottomInset - aboveOverlayHeight - 12
        back.frame = NSRect(x: (bounds.width - 30) / 2, y: max(12, bottomAnchor - 30), width: 30, height: 30)
        let pillSize = interactionPill.preferredSize
        let pillBottom = back.shown ? (back.frame.minY - 8) : bottomAnchor
        interactionPill.frame = NSRect(x: (bounds.width - pillSize.width) / 2, y: max(12, pillBottom - pillSize.height), width: pillSize.width, height: pillSize.height)
    }

    // MARK: Interaction Tail

    /// Hosts or removes the pending interaction card in the scrollable tail of the transcript.
    func setInteraction(
        _ interaction: NativeInteraction?,
        workbench: Workbench,
        sessionId: String,
        projectId: String,
        openTerminal: (() -> Void)?
    ) {
        guard let interaction else {
            guard hasInteraction else { return }
            hasInteraction = false
            interactionId = nil
            interactionRevision = nil
            interactionModel?.interaction = nil
            if showsChrome { interactionPill.setShown(false) }
            requestBuild(immediate: true)
            return
        }
        let targetWidth: CGFloat = {
            if column > 0 { return column }
            if isViewLoaded {
                let measured = columnWidth(for: max(lastWidth, scrollView.contentView.bounds.width))
                if measured > 0 { return measured }
            }
            return style.column
        }()
        let model: HostedInteractionModel
        let host: TranscriptInteractionCell
        if let existingModel = interactionModel, let existingHost = interactionHost {
            model = existingModel
            host = existingHost
        } else {
            let createdModel = HostedInteractionModel()
            createdModel.onHeightChange = { [weak self] cardHeight in
                self?.updateInteractionRowHeight(TranscriptInteractionCell.topGap + ceil(cardHeight))
            }
            let createdHost = TranscriptInteractionCell(model: createdModel)
            addChild(createdHost.hostingController)
            interactionModel = createdModel
            interactionHost = createdHost
            model = createdModel
            host = createdHost
        }
        model.workbench = workbench
        model.sessionId = sessionId
        model.projectId = projectId
        model.openTerminal = openTerminal
        model.covered = covered
        model.columnWidth = targetWidth
        host.setLayout(inset: inset, columnWidth: targetWidth)

        let wasPresent = hasInteraction
        let contentChanged = !wasPresent || interactionId != interaction.id || interactionRevision != interaction.revision
        interactionId = interaction.id
        interactionRevision = interaction.revision
        if model.interaction != interaction {
            model.interaction = interaction
        }
        if contentChanged {
            let measured = host.measureHeight(for: targetWidth)
            if !wasPresent {
                hasInteraction = true
                interactionHeight = measured
                requestBuild()
            } else if abs(measured - interactionHeight) > 0.5 {
                updateInteractionRowHeight(measured)
            }
        }
        updateInteractionPill()
    }

    private func updateInteractionRowHeight(_ nextHeight: CGFloat) {
        guard hasInteraction, nextHeight > 1, abs(nextHeight - interactionHeight) > 0.5 else { return }
        interactionHeight = nextHeight
        guard isViewLoaded, let index = entries.firstIndex(where: { $0.key == "§interaction" }),
              index < table.numberOfRows else { return }
        let entry = entries[index]
        let anchor = captureAnchor()
        let updated = Entry(
            key: entry.key,
            source: .interaction(height: nextHeight),
            identity: entry.identity,
            layout: RowLayout(height: nextHeight, fragments: []),
            layoutKey: nil,
            height: nextHeight
        )
        entries[index] = Entry(
            key: updated.key,
            source: updated.source,
            identity: updated.identity,
            layout: updated.layout,
            layoutKey: currentKey(updated),
            height: updated.height
        )
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            context.allowsImplicitAnimation = false
            table.noteHeightOfRows(withIndexesChanged: IndexSet(integer: index))
        }
        restore(anchor)
        scrolled()
    }

    /// Smoothly scrolls to the hosted interaction card at the tail and focuses it for keyboard shortcuts.
    func scrollToInteraction(animated: Bool) {
        scrollToBottom(animated: animated) { [weak self] in
            guard let self, self.hasInteraction,
                  let index = self.entries.firstIndex(where: { $0.key == "§interaction" }),
                  index < self.table.numberOfRows else { return }
            _ = self.table.view(atColumn: 0, row: index, makeIfNecessary: true)
            self.interactionModel?.focusRequest += 1
        }
    }

    private func updateInteractionPill() {
        guard showsChrome, isViewLoaded else { return }
        guard revealed, hasInteraction,
              let index = entries.firstIndex(where: { $0.key == "§interaction" }),
              index < table.numberOfRows else {
            if interactionPill.shown {
                interactionPill.setShown(false)
                layoutBottomChrome()
            }
            return
        }
        let rowRect = table.rect(ofRow: index)
        let cardRect = NSRect(
            x: rowRect.minX,
            y: rowRect.minY + TranscriptInteractionCell.topGap,
            width: rowRect.width,
            height: max(1, rowRect.height - TranscriptInteractionCell.topGap)
        )
        let clip = scrollView.contentView.bounds
        let visibleTop = clip.minY + scrollView.contentInsets.top
        let visibleBottom = clip.maxY - scrollView.contentInsets.bottom
        let overlap = min(cardRect.maxY, visibleBottom) - max(cardRect.minY, visibleTop)
        let onScreen = overlap >= min(cardRect.height, 24)
        let shouldShow = !onScreen
        if shouldShow != interactionPill.shown {
            interactionPill.setShown(shouldShow)
            layoutBottomChrome()
        }
    }

    private func layoutChapters() {
        guard chapterNavigationEnabled else {
            chapters.dismiss(immediately: true)
            return
        }
        let clip = scrollView.contentView
        var viewport = view.convert(clip.bounds, from: clip).intersection(view.bounds)
        guard !viewport.isNull, viewport.width > 0 else {
            chapters.dismiss()
            return
        }
        viewport.size.height = max(0, viewport.height - bottomInset)
        guard viewport.height > 0 else {
            chapters.dismiss()
            return
        }
        chapterClip.frame = viewport
        guard let key = chapterRowKey, let index = chapterRowIndex, entries.indices.contains(index), entries[index].key == key,
              let layout = entries[index].layout, let answerBody = layout.answerBody, layout.chapters.count >= 2,
              let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TranscriptCell else {
            chapters.dismiss()
            return
        }
        // The row's origin is the rendered column edge: its negative bounds origin already
        // includes the current inset, as well as any offset introduced by the table or sidebar.
        let body = view.convert(answerBody, from: cell)
        let readingTop = viewport.minY + min(96, viewport.height * 0.2)
        guard readingTop >= body.minY, readingTop < body.maxY else { chapters.dismiss(); return }
        let left = body.minX
        let room = left - viewport.minX - 24 - 24
        let compact = room < 144
        let width = compact ? min(Space.xl, max(0, left - viewport.minX - Space.sm - Space.xs)) : min(160, room)
        let preferredHeight = ChapterNavigationView.preferredHeight(count: layout.chapters.count, compact: compact)
        let height = min(preferredHeight, max(0, body.height - 32), max(0, viewport.height - 48), viewport.height * 0.6)
        guard width >= 12, height > 0 else { chapters.dismiss(); return }
        let top = min(max(readingTop, body.minY + 16), min(body.maxY, viewport.maxY) - 16 - height)
        let frame = CGRect(x: (left - viewport.minX - width) / 2, y: top - viewport.minY, width: width, height: height)
        chapters.present(owner: key, titles: layout.chapters.map(\.title), active: chapterActive, frame: frame, compact: compact)
        updateChapterEmphasis()
    }

    // MARK: Building

    func requestBuild(immediate: Bool = false) {
        guard feed != nil else { return }
        if !immediate, userScrolling, revealed, !entries.isEmpty, pendingFocus == nil, pendingFind == nil {
            deferredBuild = true
            if deferredBuildTimer == nil {
                let delay = Double(BudgetsKt.IOS_SCROLL_REFRESH_MAX_MS) / 1000.0
                let work = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated { self?.flushDeferredBuild() }
                }
                deferredBuildTimer = work
                DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
            }
            return
        }
        deferredBuild = false
        deferredBuildTimer?.cancel()
        deferredBuildTimer = nil
        if building {
            dirty = true
            return
        }
        startBuild()
    }

    private func flushDeferredBuild() {
        deferredBuildTimer?.cancel()
        deferredBuildTimer = nil
        guard deferredBuild else { return }
        deferredBuild = false
        requestBuild(immediate: true)
    }

    /// Runs one layout pass on the reusable 4 MiB-stack layout thread. Passes never overlap (`building`).
    private func runLayout(_ work: @escaping @Sendable () -> Void) {
        layoutWorker.submit(work)
    }

    private func startBuild() {
        guard let feed, lastWidth > 0 || scrollView.contentView.bounds.width > 0 else { return }
        if lastWidth <= 0 { lastWidth = scrollView.contentView.bounds.width }
        restyleIfNeeded()
        building = true
        dirty = false
        var previous: [String: Entry] = [:]
        var byIdentity: [ObjectIdentifier: Entry] = [:]
        // A list built again for a conversation read a moment ago starts from the rows it laid out
        // then: the presenter hands back the same row instances, so their layouts still match.
        let laidOut = entries.isEmpty ? (memory?.rows as? [Entry] ?? []) : entries
        for entry in laidOut {
            previous[entry.key] = entry
            if let identity = entry.identity { byIdentity[ObjectIdentifier(identity)] = entry }
        }
        column = columnWidth(for: lastWidth)
        // Until the first reveal the row to restore the reader's place at is the one to lay out first.
        let restoring: Set<String> = pendingRestore.map { Set([$0.key]) } ?? Set<String>()
        let visible = Set(visibleKeys())
        let selectedRow = TextLayoutView.selectedView.flatMap { view in
            visibleCells().first { view.isDescendant(of: $0) }?.key
        }
        let reading = Set(laidOut.map(\.key).filter { ui.hasOpenDetail(inRow: $0) }).union(selectedRow.map { [$0] } ?? [])
        let input = BuildInput(
            feed: feed, width: column, viewport: scrollView.contentView.bounds.height, style: style, ui: ui,
            previous: previous, byIdentity: byIdentity, priority: visible.union(restoring),
            reading: reading, refresh: refresh, tail: benchTail, fresh: entries.isEmpty,
            hasInteraction: hasInteraction, interactionHeight: interactionHeight, toolMemo: toolMemo
        )
        runLayout {
            let output = Perf.measure("transcript.build") { Self.build(input) }
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self.finish(output) }
            }
        }
    }

    private func restyleIfNeeded() {
        let preferences = DisplayPreferences.shared
        let resolvedCodeTheme = ThemeStore.shared.codeTheme
        let resolvedCodeRevision = ThemeStore.shared.codeThemeRevision
        if preferences.textScale != style.scale || preferences.contentWidth != style.column || preferences.density != style.density || ThemeStore.shared.entry.id != style.palette.values.id || ThemeStore.shared.revision != style.palette.revision || resolvedCodeTheme.id != style.codeTheme.id || resolvedCodeRevision != style.codeThemeRevision || AppearanceStore.shared.fonts != style.fonts || preferences.style.radii != style.radii || preferences.style.text.readingLine != style.bodyLineHeight || preferences.style.fonts != style.styleFonts || IconPack.shared.effective != style.iconPack {
            let hidden = style.hidden
            style = TranscriptStyle.current(dark: style.dark)
            style.hidden = hidden
            applyChromeStyle()
        }
    }

    private func finish(_ output: BuildOutput) {
        building = false
        Perf.measure("transcript.apply") { apply(output) }
        if dirty || !output.complete {
            startBuild()
        }
    }

    /// Lays out every row whose layout is out of date, the ones on screen first, within a time
    /// budget; rows it does not reach keep their old layout (or an estimate) for the next pass.
    nonisolated private static func build(_ input: BuildInput) -> BuildOutput {
        let feed = input.feed
        var data = feed.rows()
        if let tail = input.tail { data.rows.append(tail) }
        let states = ProcessFolds.states(data.rows)
        input.ui.sync(states) { input.reading.contains($0) }
        let speeds = Dictionary(data.speeds.map { (nativeString($0.key), $0.value) }, uniquingKeysWith: { first, _ in first })
        let tokens = Dictionary(data.tokens.map { (nativeString($0.key), $0.value) }, uniquingKeysWith: { first, _ in first })
        let stale = !feed.sessionWorking

        var sources: [(key: String, source: RowSource, identity: AnyObject?)] = []
        if feed.older == .failed { sources.append(("§older", .olderFailed, nil)) }
        if feed.older == .loading { sources.append(("§older", .olderLoading, nil)) }
        // The origin line belongs to the start of the history: while older pages remain it would
        // sit above rows it does not precede, so it waits until the reader can reach the beginning.
        if feed.older == nil, let lineage = feed.lineage { sources.append(("§lineage", .lineage(lineage), nil)) }
        for (index, row) in data.rows.enumerated() {
            let identity = row as AnyObject
            let key = input.byIdentity[ObjectIdentifier(identity)]?.key ?? nativeString(row.key)
            let compact = index < data.compact.count && data.compact[index]
            let gap = RowGap.between(index > 0 ? data.rows[index - 1] : nil, row, compact: compact)
            sources.append((key, .timeline(row, gap: gap, speed: speeds[key]), identity))
            if !feed.commandResults.isEmpty, let answer = Self.answer(of: row) {
                let match = CommandResultSpec.match(sessionId: feed.sessionId ?? "", runId: answer.runId, text: answer.text)
                for result in feed.commandResults where result.match == match { sources.append(("\(key)§result§\(result.id)", .commandResult(result), nil)) }
            }
        }
        // After the rows, ahead of the working line: it closes the history it belongs to, and rows
        // that arrive later (the conversation can continue after a handoff) take their place above it.
        if let handedOff = feed.handedOff { sources.append(("§handedOff", .handedOff(handedOff), nil)) }
        for card in feed.slashCards {
            sources.append(("§slash§\(card.id)", .slashCard(card), nil))
        }
        let held = data.heldFooter.map(nativeString)
        if let working = feed.working, held == nil { sources.append(("§working", .working(working), nil)) }
        if data.rows.isEmpty, feed.slashCards.isEmpty, !input.hasInteraction {
            if feed.emptyText { sources.append(("§empty", .empty(String(localized: "还没有消息")), nil)) }
            else if feed.startingText, feed.working == nil { sources.append(("§starting", .empty(String(localized: "正在启动…")), nil)) }
        }
        if input.hasInteraction {
            sources.append(("§interaction", .interaction(height: input.interactionHeight), nil))
        }
        sources.append(("§bottom", .bottom, nil))

        let callStateKey = feed.callContext.layoutSignature

        func layoutKey(_ item: (key: String, source: RowSource, identity: AnyObject?)) -> LayoutKey {
            Self.layoutKey(key: item.key, source: item.source, identity: item.identity, width: input.width, style: input.style, ui: input.ui, stale: stale, suppressesHeldFooter: feed.suppressesHeldFooter, supportsRecovery: feed.supportsRecovery, failureActions: feed.failureActions, blockageNoticeRunId: feed.blockageNoticeRunId, messageCheckRunId: feed.messageCheckRunId, messageCheckLabel: feed.messageCheckLabel, unconfirmedStopTarget: feed.unconfirmedStopTarget, callStateKey: callStateKey, refresh: input.refresh)
        }

        input.toolMemo.beginPass()
        var builder = RowBuilder(style: input.style, width: input.width, ui: input.ui, root: feed.root, projectId: feed.projectId, stale: stale, suppressesHeldFooter: feed.suppressesHeldFooter, supportsRecovery: feed.supportsRecovery, failureActions: feed.failureActions, blockageNoticeRunId: feed.blockageNoticeRunId, messageCheckRunId: feed.messageCheckRunId, messageCheckLabel: feed.messageCheckLabel, unconfirmedStopTarget: feed.unconfirmedStopTarget, callContext: feed.callContext, toolMemo: input.toolMemo)
        var result = [Entry?](repeating: nil, count: sources.count)
        var todo: [Int] = []
        for (index, item) in sources.enumerated() {
            let key = layoutKey(item)
            if let old = input.previous[item.key], old.layoutKey == key, old.layout != nil {
                result[index] = old
            } else {
                todo.append(index)
            }
        }
        // On screen first; on a fresh open, from the end (where the list opens) upwards.
        let priority = input.priority
        var ordered = todo.filter { priority.contains(sources[$0].key) }
        let rest = todo.filter { !priority.contains(sources[$0].key) }
        ordered += input.fresh || priority.isEmpty ? rest.reversed() : rest.sorted { abs($0 - sources.count) < abs($1 - sources.count) }
        let started = CACurrentMediaTime()
        var builtHeight: CGFloat = 0
        var complete = true
        for (position, index) in ordered.enumerated() {
            let item = sources[index]
            // The first pass of a fresh open fills a little more than the viewport, then shows it.
            let budgetSpent = CACurrentMediaTime() - started > 0.03
            let freshEnough = input.fresh && builtHeight > input.viewport * 1.5
            if position > 0, budgetSpent || freshEnough, !priority.contains(item.key) {
                complete = false
                for remaining in ordered[position...] {
                    let item = sources[remaining]
                    let old = input.previous[item.key]
                    result[remaining] = Entry(key: item.key, source: item.source, identity: item.identity, layout: old?.layout, layoutKey: nil, height: old?.height ?? 96)
                }
                break
            }
            let layout = Perf.measure("transcript.layoutRow") { builder.build(item.source, key: item.key) }
            builtHeight += layout.height
            result[index] = Entry(key: item.key, source: item.source, identity: item.identity, layout: layout, layoutKey: layoutKey(item), height: layout.height)
        }
        var activeToolIds: Set<ObjectIdentifier>?
        if complete {
            var live = Set<ObjectIdentifier>()
            for row in data.rows {
                if let single = row as? TimelineRowSingle, let tool = single.item as? TimelineItemTool {
                    live.insert(ObjectIdentifier(tool))
                } else if let process = row as? TimelineRowProcess {
                    for item in process.items {
                        if let tool = item as? TimelineItemTool { live.insert(ObjectIdentifier(tool)) }
                    }
                }
            }
            activeToolIds = live
        }
        input.toolMemo.finishPass(activeToolIds: activeToolIds)
        return BuildOutput(entries: result.compactMap { $0 }, tokens: tokens, turns: data.turns, flags: data.flags, held: held, complete: complete, input: input)
    }

    nonisolated private static func layoutKey(key: String, source: RowSource, identity: AnyObject?, width: CGFloat, style: TranscriptStyle, ui: TranscriptUIStore, stale: Bool, suppressesHeldFooter: Bool, supportsRecovery: Bool, failureActions: Set<String>, blockageNoticeRunId: String?, messageCheckRunId: String?, messageCheckLabel: String?, unconfirmedStopTarget: SessionBlockageTarget?, callStateKey: String?, refresh: [String: Int]) -> LayoutKey {
        var gap: RowGap?, speed: String?
        // Only a lone tool row reads whether the session is running (a pending call shows as stopped
        // once it is not); every other row keeps its layout when a turn starts or ends. Process blocks
        // read their own `turnActive`, which is part of the Kotlin row.
        var readsStale = false
        var hidesFooter = false
        var noticeRunId: String?
        var checkRunId: String?
        var unconfirmedStop = false
        var rowCallKey: String?
        switch source {
        case let .timeline(row, g, s):
            gap = g; speed = s?.label
            hidesFooter = suppressesHeldFooter && row.footer == .held
            readsStale = (row as? TimelineRowSingle)?.item is TimelineItemTool
            if let single = row as? TimelineRowSingle {
                unconfirmedStop = turnMatchesStopTarget(single.turnKey, target: unconfirmedStopTarget)
                if callStateKey != nil, let tool = single.item as? TimelineItemTool, isAgentCallToolItem(item: tool) {
                    rowCallKey = callStateKey
                }
            } else if let process = row as? TimelineRowProcess {
                unconfirmedStop = turnMatchesStopTarget(process.turnKey, target: unconfirmedStopTarget)
                if callStateKey != nil, process.items.contains(where: { ($0 as? TimelineItemTool).map { isAgentCallToolItem(item: $0) } == true }) {
                    rowCallKey = callStateKey
                }
            }
            if let blockageNoticeRunId {
                let singleMatches = ((row as? TimelineRowSingle)?.item as? TimelineItemUser)?.run?.id == blockageNoticeRunId
                let processMatches = (row as? TimelineRowProcess)?.items.contains { ($0 as? TimelineItemUser)?.run?.id == blockageNoticeRunId } == true
                if singleMatches || processMatches { noticeRunId = blockageNoticeRunId }
            }
            if let messageCheckRunId {
                let singleMatches = ((row as? TimelineRowSingle)?.item as? TimelineItemUser)?.run?.id == messageCheckRunId
                let processMatches = (row as? TimelineRowProcess)?.items.contains { ($0 as? TimelineItemUser)?.run?.id == messageCheckRunId } == true
                if singleMatches || processMatches { checkRunId = messageCheckRunId }
            }
        case let .working(spec): speed = "\(spec.step ?? "")|\(spec.since?.timeIntervalSince1970 ?? 0)|\(spec.tokens?.label ?? "")|\(spec.tokens?.estimated == true)|\(spec.speed?.label ?? "")|\(spec.stopping)|\(spec.progressLabel ?? "")|\(spec.background ?? "")"
        case let .lineage(spec): speed = "lineage|\(spec.forked)|\(spec.agent ?? "")|\(spec.title)|\(spec.parentId)"
        case let .handedOff(spec): speed = "handedOff|\(spec.agent ?? "")|\(spec.successorId)"
        case let .commandResult(spec): speed = "result|\(spec.token)|\(spec.symbol)|\(spec.title)|\(spec.text?.hashValue ?? 0)|\(spec.error?.hashValue ?? 0)|\(spec.chooseModel)|\(spec.chooseUse)"
        case let .slashCard(spec): speed = "slash|\(spec.id)|\(spec.loading)|\(spec.error ?? "")|\(spec.summary ?? "")|\(spec.rows.count)|\(spec.bars.count)|\(spec.contextGrid.count)|\(spec.note ?? "")"
        case let .interaction(height): speed = "interaction|\(Int(height.rounded()))"
        case .olderFailed, .olderLoading, .empty, .bottom: break
        }
        return LayoutKey(
            source: identity.map(ObjectIdentifier.init), width: width, style: style.key, version: ui.version(key),
            gap: gap, suppressesHeldFooter: hidesFooter, speed: speed, stale: readsStale && stale, resources: refresh[key] ?? 0, supportsRecovery: supportsRecovery, failureActions: failureActions, blockageNoticeRunId: noticeRunId, messageCheckRunId: checkRunId, messageCheckLabel: checkRunId == nil ? nil : messageCheckLabel, unconfirmedStop: unconfirmedStop, callStateKey: rowCallKey
        )
    }

    private func currentKey(_ entry: Entry) -> LayoutKey {
        Self.layoutKey(key: entry.key, source: entry.source, identity: entry.identity, width: column, style: style, ui: ui, stale: !(feed?.sessionWorking ?? false), suppressesHeldFooter: feed?.suppressesHeldFooter ?? false, supportsRecovery: feed?.supportsRecovery ?? false, failureActions: feed?.failureActions ?? [], blockageNoticeRunId: feed?.blockageNoticeRunId, messageCheckRunId: feed?.messageCheckRunId, messageCheckLabel: feed?.messageCheckLabel, unconfirmedStopTarget: feed?.unconfirmedStopTarget, callStateKey: feed?.callContext.layoutSignature, refresh: refresh)
    }

    // MARK: Applying

    private enum Anchor {
        case bottom
        case row(String, offset: CGFloat)
    }

    private var holdKey: String?

    /// The row whose held footer slot shows the working line, and the line it shows (`progress(in:)`).
    private var progressRow: String?
    private var progressSpec: WorkingSpec?
    /// Per-row settled output tokens and optional run model labels, read by `TranscriptCell` for `FooterView`.
    private var rowTokens: [String: TokenTag] = [:]
    private var footerModels: [String: String] = [:]
    private var fallbackFooterModel: String?

    /// The working line for the held footer slot of row [key]; nil when that row does not show it.
    func progress(in key: String) -> WorkingSpec? { key == progressRow ? progressSpec : nil }

    func footerTokens(for key: String) -> TokenTag? {
        style.hidden.contains("footerTokens") ? nil : rowTokens[key]
    }

    func footerModelLabel(for runId: String?) -> String? {
        guard !style.hidden.contains("footerModel") else { return nil }
        if let runId, let label = footerModels[runId], !label.isEmpty { return label }
        return fallbackFooterModel
    }

    private func captureAnchor() -> Anchor {
        if following { return .bottom }
        let clip = scrollView.contentView.bounds
        if let holdKey, let index = entries.firstIndex(where: { $0.key == holdKey }) {
            return .row(holdKey, offset: table.rect(ofRow: index).minY - clip.minY)
        }
        return visibleAnchor() ?? .bottom
    }

    /// The row to hold in place: the first whose top is on screen, or the one the viewport starts in.
    /// Not the "loading older" line, which comes and goes above the rows.
    private func visibleAnchor() -> Anchor? {
        let clip = scrollView.contentView.bounds
        let rows = table.rows(in: clip)
        guard rows.length > 0, NSMaxRange(rows) <= entries.count else { return nil }
        var index = rows.location
        if table.rect(ofRow: index).minY < clip.minY, index + 1 < NSMaxRange(rows) { index += 1 }
        if entries[index].key == "§older", index + 1 < entries.count { index += 1 }
        return .row(entries[index].key, offset: table.rect(ofRow: index).minY - clip.minY)
    }

    /// Notes where the reader is, for the next time this conversation's list is built.
    private func remember() {
        guard revealed, let memory, view.window != nil, scrollView.contentView.bounds.height > 0 else { return }
        memory.rows = entries
        let bottom = following || atRowsEnd
        memory.atBottom = bottom
        if !bottom, case let .row(key, offset)? = visibleAnchor() { memory.anchor = TranscriptMemory.Anchor(key: key, offset: offset) }
    }

    private func restore(_ anchor: Anchor) {
        switch anchor {
        case .bottom:
            scrollToBottom(animated: false)
        case let .row(key, offset):
            guard let index = entries.firstIndex(where: { $0.key == key }) else { return }
            let y = table.rect(ofRow: index).minY - offset
            // Rows below that shrank near the end must not pull the held row down.
            setBottomSlack(slackNeeded(at: y))
            scroll(toY: y)
        }
    }

    private func apply(_ output: BuildOutput) {
        // A row the reader toggled while this pass ran is newer here than in the pass.
        let current = Dictionary(entries.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        let next = output.entries.map { new -> Entry in
            if let old = current[new.key], let oldKey = old.layoutKey, oldKey.version > (new.layoutKey?.version ?? 0), old.identity === new.identity { return old }
            return new
        }
        let anchor = captureAnchor()
        let oldKeys = entries.map(\.key)
        let newKeys = next.map(\.key)
        let previous = entries
        entries = next
        memory?.rows = next
        // Set before the cells are configured below; a held row whose layout stays reads it in `refreshProgress`.
        let progressRows = Set([progressRow, output.held].compactMap { $0 })
        progressRow = output.held
        progressSpec = output.input.feed.working
        let footersChanged = rowTokens != output.tokens
            || footerModels != output.input.feed.footerModels
            || fallbackFooterModel != output.input.feed.fallbackFooterModel
        rowTokens = output.tokens
        footerModels = output.input.feed.footerModels
        fallbackFooterModel = output.input.feed.fallbackFooterModel

        if previous.isEmpty || oldKeys.count == 0 {
            table.reloadData()
        } else {
            var prefix = 0
            while prefix < oldKeys.count, prefix < newKeys.count, oldKeys[prefix] == newKeys[prefix] { prefix += 1 }
            var suffix = 0
            while suffix < oldKeys.count - prefix, suffix < newKeys.count - prefix, oldKeys[oldKeys.count - 1 - suffix] == newKeys[newKeys.count - 1 - suffix] { suffix += 1 }
            let removed = IndexSet(integersIn: prefix..<(oldKeys.count - suffix))
            let inserted = IndexSet(integersIn: prefix..<(newKeys.count - suffix))
            var resized = IndexSet()
            var changed: [Int] = []
            for index in 0..<prefix where previous[index].layout !== next[index].layout {
                changed.append(index)
                if previous[index].height != next[index].height { resized.insert(index) }
            }
            for offset in 0..<suffix {
                let old = previous[oldKeys.count - 1 - offset], new = next[newKeys.count - 1 - offset]
                let index = newKeys.count - 1 - offset
                if old.layout !== new.layout {
                    changed.append(index)
                    if old.height != new.height { resized.insert(index) }
                }
            }
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                context.allowsImplicitAnimation = false
                table.beginUpdates()
                if !removed.isEmpty { table.removeRows(at: removed, withAnimation: []) }
                if !inserted.isEmpty { table.insertRows(at: inserted, withAnimation: []) }
                if !resized.isEmpty { table.noteHeightOfRows(withIndexesChanged: resized) }
                table.endUpdates()
            }
            for index in changed {
                if let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TranscriptCell { configure(cell, index) }
            }
        }
        for key in progressRows {
            guard let index = entries.lastIndex(where: { $0.key == key }) else { continue }
            (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TranscriptCell)?.refreshProgress()
        }
        // A row that was the newest keeps a cell whose layout did not change: hand the pin on here.
        let newest = entries.last { $0.key != "§bottom" && $0.key != "§interaction" }?.key
        for cell in visibleCells() {
            cell.footerPinned = cell.key == newest
            if footersChanged { cell.refreshFooters() }
        }
        restore(anchor)
        holdKey = nil
        if scrollState.turns != output.turns {
            scrollState.turns = output.turns
            rail.turns = output.turns
            layoutChrome()
            turnKeys = Dictionary(output.turns.enumerated().map { (nativeString($1.rowKey), $0) }, uniquingKeysWith: { first, _ in first })
        }
        let hasRows = entries.contains { if case .timeline = $0.source { return true }; return false }
        if scrollState.hasRows != hasRows { scrollState.hasRows = hasRows }
        if scrollState.flags != output.flags { scrollState.flags = output.flags }
        if !scrollState.loaded { scrollState.loaded = true }
        updateClock()
        Perf.gauge("transcript.rows", Double(entries.count))
        if !revealed, output.complete || !output.input.fresh || entries.count > 0 {
            revealed = true
            prefetchWhenIdle()
            // Put the list where it opens before it is shown: the table's height is settled first, so
            // the first frame is not at the top for a turn of the main loop.
            scrollView.layoutSubtreeIfNeeded()
            if let saved = pendingRestore, let index = entries.firstIndex(where: { $0.key == saved.key }) {
                following = false
                scroll(toY: table.rect(ofRow: index).minY - saved.offset)
            } else if following {
                scrollToBottom(animated: false)
            }
            pendingRestore = nil
            scrollView.alphaValue = 1
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated { if self?.following == true { self?.scrollToBottom(animated: false) } }
            }
        }
        scrolled()
        applyFocusIfReady()
        landFind()
    }

    // MARK: Table

    func numberOfRows(in tableView: NSTableView) -> Int { entries.count }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        guard row < entries.count else { return 1 }
        if entries[row].key == "§interaction" { return max(1, interactionHeight) }
        let slack = row == entries.count - 1 && entries[row].key == "§bottom" ? bottomSlack : 0
        return max(1, entries[row].height) + slack
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        if row < entries.count, entries[row].key == "§interaction", let host = interactionHost {
            let targetColumn = column > 0 ? column : columnWidth(for: max(lastWidth, scrollView.contentView.bounds.width))
            host.setLayout(inset: inset, columnWidth: targetColumn)
            return host
        }
        let cell = tableView.makeView(withIdentifier: TranscriptCell.identifier, owner: nil) as? TranscriptCell ?? TranscriptCell(style: style)
        cell.controller = self
        configure(cell, row)
        return cell
    }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? { TranscriptRowView() }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }

    private func configure(_ cell: TranscriptCell, _ row: Int) {
        guard row < entries.count else { return }
        var entry = entries[row]
        if entry.layout == nil {
            // Scrolled to a row the background has not reached: lay it out now.
            var builder = RowBuilder(style: style, width: column, ui: ui, root: feed?.root, projectId: feed?.projectId, stale: !(feed?.sessionWorking ?? false), suppressesHeldFooter: feed?.suppressesHeldFooter ?? false, supportsRecovery: feed?.supportsRecovery ?? false, failureActions: feed?.failureActions ?? [], blockageNoticeRunId: feed?.blockageNoticeRunId, messageCheckRunId: feed?.messageCheckRunId, messageCheckLabel: feed?.messageCheckLabel, unconfirmedStopTarget: feed?.unconfirmedStopTarget, callContext: feed?.callContext ?? CallRowContext(), toolMemo: toolMemo)
            let layout = Perf.measure("transcript.layoutSync") { builder.build(entry.source, key: entry.key) }
            let estimated = entry.height
            entry = Entry(key: entry.key, source: entry.source, identity: entry.identity, layout: layout, layoutKey: currentKey(entry), height: layout.height)
            entries[row] = entry
            if abs(layout.height - estimated) > 0.5 {
                DispatchQueue.main.async { [weak self] in
                    MainActor.assumeIsolated { self?.noteHeight(of: entry.key) }
                }
            }
        }
        guard let layout = entry.layout else { return }
        cell.setInset(inset)
        cell.configure(key: entry.key, layout: layout, style: style, visible: visiblePart(of: row).offsetBy(dx: -inset, dy: 0))
        cell.applyMarks(rowMarks(entry, layout: layout))
        cell.holdTint(entry.key == findHeld)
        cell.footerPinned = pinsFooter(row)
        cell.rowHovered = entry.key == hoveredRow
    }

    private func noteHeight(of key: String) {
        guard let index = entries.firstIndex(where: { $0.key == key }) else { return }
        let anchor = captureAnchor()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            table.noteHeightOfRows(withIndexesChanged: IndexSet(integer: index))
        }
        restore(anchor)
    }

    /// The part of [row] on screen in the row's coordinates; for a row prepared just off screen, the
    /// end of it that will scroll in first.
    private func visiblePart(of row: Int) -> CGRect {
        let rect = table.rect(ofRow: row)
        let clip = scrollView.contentView.bounds
        let shown = rect.intersection(clip)
        if !shown.isNull, shown.height > 0 { return shown.offsetBy(dx: -rect.minX, dy: -rect.minY) }
        let height = clip.height
        return rect.minY >= clip.maxY
            ? CGRect(x: 0, y: 0, width: rect.width, height: height)
            : CGRect(x: 0, y: max(0, rect.height - height), width: rect.width, height: height)
    }

    /// Lets each visible row materialise the fragments that scrolled near the viewport.
    private func revealFragments() {
        let rows = table.rows(in: scrollView.contentView.bounds)
        guard rows.length > 0 else { return }
        for row in rows.location..<NSMaxRange(rows) {
            (table.view(atColumn: 0, row: row, makeIfNecessary: false) as? TranscriptCell)?.show(visiblePart(of: row))
        }
    }

    private func visibleKeys() -> [String] {
        let rows = table.rows(in: scrollView.contentView.bounds)
        guard rows.length > 0, NSMaxRange(rows) <= entries.count else { return [] }
        return (rows.location..<NSMaxRange(rows)).map { entries[$0].key }
    }

    func visibleCells() -> [TranscriptCell] {
        let rows = table.rows(in: scrollView.contentView.bounds)
        guard rows.length > 0 else { return [] }
        return (rows.location..<NSMaxRange(rows)).compactMap { table.view(atColumn: 0, row: $0, makeIfNecessary: false) as? TranscriptCell }
    }

    // MARK: Actions

    func perform(_ action: TranscriptAction, row key: String) {
        switch action {
        case let .toggleToolRun(id, open):
            guard let index = entries.firstIndex(where: { $0.key == key }) else { return }
            ui.setToolRunChoice(id, open: !open, row: key)
            relayout(index)
        case .toggleProcess, .toggle, .toggleWrap, .toggleRendered:
            guard let index = entries.firstIndex(where: { $0.key == key }) else { return }
            if case .toggleProcess = action, case let .timeline(row, _, _) = entries[index].source, let process = row as? TimelineRowProcess {
                ui.toggleProcess(process, key: key)
            } else {
                ui.toggle(action, row: key)
            }
            relayout(index)
            // An opened tool call sent as a preview loads the rest of itself: the diffs a long one left out.
            if case let .toggle(id) = action, id.hasPrefix("tool:"), ui.isOpen(id) {
                let item = String(id.dropFirst("tool:".count))
                Task { [actions] in _ = await actions.expandRow(item) }
            }
        case let .openSubagent(id, title):
            actions.openSubagent?(id, title)
        case .openSessionInfo:
            actions.openSessionInfo()
        case let .copyText(text):
            copyToPasteboard(text)
        case let .dismissCommandResult(id):
            actions.dismissCommandResult(id)
        case let .retryCommandResult(id):
            actions.retryCommandResult(id)
        case let .chooseCommandModel(use):
            actions.chooseCommandModel(use)
        case let .openCall(id):
            actions.openCall(id)
        case let .dismissSlashCard(id):
            actions.dismissSlashCard(id)
        case let .retrySlashCard(id):
            actions.retrySlashCard(id)
        case let .runSlashCommand(command):
            actions.runSlashCommand(command)
        case .retryHistory:
            actions.retryHistory()
        case let .checkRun(run):
            actions.checkRun?(run)
        case let .retryRun(run):
            actions.retryRun?(run)
        case let .cancelSteer(run):
            guard run.sessionId == feed?.sessionId, !pendingRunIds.contains(run.id) else { return }
            actions.cancelSteer?(run)
        case let .restoreFailedInput(run):
            if SessionComposerKt.canRestoreUnsentMessage(run: run) { actions.restoreInput?(run) }
        case let .openFailureRecovery(sessionId, target):
            actions.openFailureRecovery?(sessionId, target)
        case let .openFile(path, line):
            actions.openFile(path, line)
        case let .openURL(url):
            if let id = SessionLink.sessionId(url) {
                actions.openSession(id)
            } else if let target = FileLink.parse(url) {
                actions.openFile(actions.resolveFile(target.path), target.line)
            } else if url.scheme != MathText.scheme {
                NSWorkspace.shared.open(url)
            }
        case let .openImage(item):
            ImageViewer.shared.show(item)
        case let .previewAttachment(id, name):
            AttachmentPreview.present(id: id, name: name, projectId: feed?.projectId)
        case let .downloadAttachment(id, name):
            Task { [projectId = feed?.projectId] in
                if let error = await ProjectDownloads.saveAttachment(id: id, name: name, projectId: projectId) {
                    DrawnDialog.notice(String(localized: "无法下载附件"), message: error)
                }
            }
        case let .openVisualization(path, title, wide):
            actions.openVisualization(path, title, wide)
        case let .stopActivity(id, warning):
            if let warning {
                guard DrawnDialog.confirm(String(localized: "停止后台任务？"), message: warning, action: String(localized: "停止"), kind: .danger) else { return }
            }
            ui.setStopping(id, true, row: key)
            relayout(row: key)
            Task { @MainActor in
                if await actions.stopActivity(id) {
                    // The server's state is the answer; a CLI that refused leaves the task running.
                    try? await Task.sleep(for: .seconds(TranscriptUIStore.stopGrace))
                }
                ui.setStopping(id, false, row: key)
                relayout(row: key)
            }
        case let .loadSessionReference(blobRef):
            ui.beginActivityText(blobRef, row: key)
            relayout(row: key)
            Task { @MainActor [weak self, ui, referencePages = actions.referencePages] in
                let pages = await referencePages(blobRef)
                ui.finishReference(blobRef, pages: pages, row: key)
                self?.relayout(row: key)
            }
        case let .sessionReferencePage(blobRef, page):
            ui.moveReference(blobRef, page: page, row: key)
            relayout(row: key)
        case let .loadActivityText(blobRef):
            ui.beginActivityText(blobRef, row: key)
            relayout(row: key)
            Task { @MainActor in
                ui.finishActivityText(blobRef, text: await actions.activityText(blobRef), row: key)
                relayout(row: key)
            }
        }
    }

    private func relayout(row key: String) {
        guard let index = entries.firstIndex(where: { $0.key == key }) else { return }
        relayout(index)
    }

    /// Lays one row out again on the spot (a disclosure the reader just toggled), keeping the row
    /// where it is on screen.
    private func relayout(_ index: Int) {
        let entry = entries[index]
        if building { dirty = true }
        var builder = RowBuilder(style: style, width: column, ui: ui, root: feed?.root, projectId: feed?.projectId, stale: !(feed?.sessionWorking ?? false), suppressesHeldFooter: feed?.suppressesHeldFooter ?? false, supportsRecovery: feed?.supportsRecovery ?? false, failureActions: feed?.failureActions ?? [], blockageNoticeRunId: feed?.blockageNoticeRunId, messageCheckRunId: feed?.messageCheckRunId, messageCheckLabel: feed?.messageCheckLabel, unconfirmedStopTarget: feed?.unconfirmedStopTarget, callContext: feed?.callContext ?? CallRowContext(), toolMemo: toolMemo)
        let layout = Perf.measure("transcript.toggle") { builder.build(entry.source, key: entry.key) }
        let clip = scrollView.contentView.bounds
        let offset = table.rect(ofRow: index).minY - clip.minY
        let wasFollowing = following
        // Opening a row is not a request to follow the end.
        following = following && offset + layout.height <= clip.height
        entries[index] = Entry(key: entry.key, source: entry.source, identity: entry.identity, layout: layout, layoutKey: currentKey(entry), height: layout.height)
        if let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TranscriptCell { configure(cell, index) }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            table.noteHeightOfRows(withIndexesChanged: IndexSet(integer: index))
        }
        if following && wasFollowing {
            scrollToBottom(animated: false)
        } else {
            // Collapsing near the end leaves less below the row than the viewport needs: slack under
            // the last row keeps the header that was clicked where it was.
            let y = table.rect(ofRow: index).minY - offset
            setBottomSlack(slackNeeded(at: y))
            scroll(toY: y)
        }
        rehover()
        updateClock()
    }

    private func resourceReady(_ token: String) {
        var hit = false
        for entry in entries where entry.layout?.pending.contains(token) == true {
            refresh[entry.key, default: 0] += 1
            hit = true
        }
        if hit { requestBuild() }
    }

    // MARK: Scrolling

    private func userScrolled(after delay: Double, event: NSEvent? = nil) {
        if pendingFocus?.readingTurn != nil { pendingFocus = nil }
        if !userScrolling {
            userScrolling = true
            // Clear active hover/tip once at scroll start so scroll ticks skip hit-testing.
            setHoverTarget(nil)
            showTip(nil, for: nil)
        }
        // The first upward wheel delta leaves follow mode, even inside the 48-point zone used
        // for the back button. A slow gesture otherwise gets pulled down by the next streamed row.
        if let event, event.momentumPhase.isEmpty {
            if event.scrollingDeltaY > 0 {
                scrollingAway = true
                following = false
            } else if event.scrollingDeltaY < 0 {
                scrollingAway = false
            }
        }
        userScrollEnds?.cancel()
        let work = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.userScrolling = false
                // Back at the end of the rows: follow again, and give up any slack under them.
                if !self.scrollingAway, self.atRowsEnd, self.bottomSlack > 0 {
                    self.scrollToBottom(animated: true)
                } else {
                    self.following = !self.scrollingAway && self.bottomSlack == 0 && self.atRowsEnd
                }
                self.scrollingAway = false
                self.flushDeferredBuild()
                self.updateHover(nil)
            }
        }
        userScrollEnds = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// The composer passes the wheel here when its draft cannot scroll further.
    func forwardedWheel() { userScrolled(after: 0.35) }

    /// Before a send lands: follow the end when the latest turn's first row is not below the
    /// viewport, so the message and its reply stay in view; a reader back in an earlier turn stays.
    private func followSent() {
        guard revealed, !following else { return }
        if let index = entries.lastIndex(where: startsTurn), table.rect(ofRow: index).minY > scrollView.contentView.bounds.maxY - scrollView.contentInsets.bottom { return }
        scrollToBottom(animated: false)
    }

    /// A prompt on the turn rail, or the notices that woke a turn.
    private func startsTurn(_ entry: Entry) -> Bool {
        if turnKeys[entry.key] != nil { return true }
        if case let .timeline(row, _, _) = entry.source { return row is TimelineRowTrigger }
        return false
    }

    private var maxY: CGFloat {
        max(-scrollView.contentInsets.top, table.frame.height - scrollView.contentView.bounds.height + scrollView.contentInsets.bottom)
    }

    // MARK: Bottom slack

    /// Blank space added under the last row (`§bottom`) when rows near the end shrink under a reader
    /// who is not following (a block collapsed, a row laid out shorter): without it the list would
    /// clamp to its new end and move what the reader is looking at down. It is given up as soon as
    /// it is out of view: the reader scrolling up, or rows growing into it.
    private var bottomSlack: CGFloat = 0

    /// Where the rows end, without the slack.
    private var rowsEnd: CGFloat {
        guard !entries.isEmpty, table.numberOfRows == entries.count else { return table.frame.height - bottomSlack }
        return table.rect(ofRow: entries.count - 1).maxY - bottomSlack
    }

    /// Following resumes only at the actual end. The wider 48-point threshold is for chrome.
    private var atRowsEnd: Bool {
        scrollView.contentView.bounds.maxY >= rowsEnd + scrollView.contentInsets.bottom - 0.5
    }

    /// The slack that lets the list scroll to [y]: none while the rows alone reach it.
    private func slackNeeded(at y: CGFloat) -> CGFloat {
        let insets = scrollView.contentInsets
        let reach = rowsEnd - scrollView.contentView.bounds.height + insets.bottom
        return y > max(-insets.top, reach) + 0.5 ? y - reach : 0
    }

    private func setBottomSlack(_ value: CGFloat) {
        guard !entries.isEmpty, table.numberOfRows == entries.count else { return }
        let value = entries[entries.count - 1].key == "§bottom" ? max(0, ceil(value)) : 0
        guard value != bottomSlack else { return }
        bottomSlack = value
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            context.allowsImplicitAnimation = false
            table.noteHeightOfRows(withIndexesChanged: IndexSet(integer: entries.count - 1))
        }
    }

    /// Keeps only the slack still in view.
    private func trimBottomSlack() {
        guard bottomSlack > 0 else { return }
        let needed = slackNeeded(at: scrollView.contentView.bounds.minY)
        if needed < bottomSlack { setBottomSlack(needed) }
    }

    private func scroll(toY y: CGFloat) {
        let clip = scrollView.contentView
        var bounds = clip.bounds
        bounds.origin.y = y
        programmatic = true
        clip.scroll(to: clip.constrainBoundsRect(bounds).origin)
        scrollView.reflectScrolledClipView(clip)
        programmatic = false
    }

    func scrollToBottom(animated: Bool, completion: (@MainActor () -> Void)? = nil) {
        settleTimer?.invalidate()
        settleTimer = nil
        following = true
        scrollingAway = false
        if showsChrome {
            back.setShown(false)
            interactionPill.setShown(false)
        }
        if animated {
            let clip = scrollView.contentView
            var bounds = clip.bounds
            // Down to the end of the rows; slack under them goes once the list is there.
            bounds.origin.y = bottomSlack > 0 ? max(-scrollView.contentInsets.top, maxY - bottomSlack) : maxY
            let target = clip.constrainBoundsRect(bounds).origin
            programmatic = true
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.28
                context.allowsImplicitAnimation = true
                clip.animator().setBoundsOrigin(target)
            } completionHandler: {
                MainActor.assumeIsolated {
                    self.programmatic = false
                    if self.following { self.setBottomSlack(0) }
                    self.scrollView.reflectScrolledClipView(clip)
                    self.scrolled()
                    completion?()
                }
            }
        } else {
            setBottomSlack(0)
            scroll(toY: maxY)
            completion?()
        }
        scrollState.atBottom = true
    }

    /// Jumps to the row [key] (a turn on the rail, a search hit); stops following.
    func scroll(to key: String, center: Bool, animated: Bool, flash: Bool = false) {
        settleTimer?.invalidate()
        settleTimer = nil
        guard let index = entries.firstIndex(where: { $0.key == key }) else { return }
        following = false
        let rect = table.rect(ofRow: index)
        let clip = scrollView.contentView
        let y = center ? rect.midY - max(0, clip.bounds.height - scrollView.contentInsets.bottom) / 2 : rect.minY - 8
        if animated {
            var bounds = clip.bounds
            bounds.origin.y = y
            let target = clip.constrainBoundsRect(bounds).origin
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.3
                context.allowsImplicitAnimation = true
                clip.animator().setBoundsOrigin(target)
            } completionHandler: {
                MainActor.assumeIsolated { self.scrollView.reflectScrolledClipView(clip) }
            }
        } else {
            scroll(toY: y)
        }
        if flash { (table.view(atColumn: 0, row: index, makeIfNecessary: true) as? TranscriptCell)?.flash() }
    }

    /// The viewport's top edge, measured down from the top of the window's content.
    private var lastTop: CGFloat?

    private func viewportTop() -> CGFloat? {
        guard let content = view.window?.contentView else { return nil }
        return content.convert(content.bounds, to: nil).maxY - scrollView.convert(scrollView.bounds, to: nil).maxY
    }

    private func viewportChanged() {
        let top = viewportTop()
        defer { lastTop = top }
        if following { scrollToBottom(animated: false); return }
        // Something above the list came or went (a notice): the rows being read stay where they are
        // on screen. At the start of the list they move with the edge instead, so the first rows stay in view.
        if revealed, let top, let lastTop, abs(top - lastTop) > 0.5,
           scrollView.contentView.bounds.minY > -scrollView.contentInsets.top + 0.5 {
            let y = scrollView.contentView.bounds.minY + top - lastTop
            setBottomSlack(slackNeeded(at: y))
            scroll(toY: y)
        }
        scrolled()
    }

    private func scrolled() {
        trimBottomSlack()
        let clip = scrollView.contentView.bounds
        // The end of the rows in view is the bottom, whatever slack is held under them.
        let bottom = clip.maxY >= rowsEnd + scrollView.contentInsets.bottom - 48
        if scrollState.atBottom != bottom { scrollState.atBottom = bottom }
        let wasBackShown = back.shown
        if showsChrome { back.setShown(!bottom && scrollState.hasRows) }
        if showsChrome, wasBackShown != back.shown { layoutBottomChrome() }
        updateInteractionPill()
        // With slack under the rows, following resumes when the scroll ends (`userScrolled`), which lets the slack go.
        if !programmatic, userScrolling { following = !scrollingAway && atRowsEnd && bottomSlack == 0 }
        revealFragments()
        updateActiveTurn()
        updateChapters()
        if !userScrolling { updateHover(nil) }
        loadOlderIfNeeded()
        remember()
    }

    private func updateActiveTurn() {
        let turns = scrollState.turns
        guard turns.count >= 2 else { return }
        var active = turns.count - 1
        if !scrollState.atBottom {
            let clip = scrollView.contentView.bounds
            let line = clip.minY + min(96, max(0, clip.height - scrollView.contentInsets.bottom) * 0.2)
            let row = table.row(at: NSPoint(x: clip.midX, y: line))
            if row >= 0 {
                active = 0
                var index = min(row, entries.count - 1)
                while index >= 0 {
                    if let turn = turnKeys[entries[index].key] { active = turn; break }
                    index -= 1
                }
            }
        }
        if scrollState.activeTurn != active { scrollState.activeTurn = active }
        rail.active = active
    }

    /// Only the standalone answer under the reading line owns navigation. A user message,
    /// process, footer or gap never borrows the next answer's headings.
    private func updateChapters() {
        defer { layoutChapters() }
        chapterRowKey = nil
        chapterRowIndex = nil
        guard showsChrome, chapterNavigationEnabled, !entries.isEmpty else {
            return
        }
        let clip = scrollView.contentView.bounds
        let readingY = clip.minY + min(96, max(0, clip.height - scrollView.contentInsets.bottom) * 0.2)
        let index = table.row(at: NSPoint(x: clip.midX, y: readingY))
        guard entries.indices.contains(index), let layout = entries[index].layout,
              let body = layout.answerBody, layout.chapters.count >= 2 else {
            return
        }
        let localY = readingY - table.rect(ofRow: index).minY
        guard localY >= body.minY, localY < body.maxY else { return }
        chapterRowKey = entries[index].key
        chapterRowIndex = index
        chapterActive = layout.chapters.lastIndex { $0.rect.minY <= localY } ?? 0
    }

    /// Older history is read before the reader gets to it: within about two screens of the oldest
    /// loaded row. The store ignores the request while a page is in flight; this runs again when
    /// the page has landed (the feed changes), so a short transcript fills up. Rows keep their
    /// keys, so [apply] holds the reader's place while the page goes in above.
    private func loadOlderIfNeeded() {
        guard revealed, feed?.older == .idle else { return }
        let clip = scrollView.contentView.bounds
        guard clip.minY + scrollView.contentInsets.top <= Self.olderPrefetchScreens * clip.height else { return }
        // At the bottom of a long transcript nobody is near the top: only the one idle prefetch below.
        if !following || idle { actions.loadOlder() }
    }

    /// How far above the viewport (in viewports) the oldest loaded row may be before older history is read.
    private static let olderPrefetchScreens: CGFloat = 2

    /// The first rows have been on screen for a moment: read one page ahead.
    private func prefetchWhenIdle() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.idle = true
                if self.feed?.older == .idle { self.actions.loadOlder() }
            }
        }
    }

    /// Scrolls to the pending focus once its row is loaded. An exact focus not loaded yet reads
    /// older pages, one at a time as each lands, and gives up at the start of the history or after
    /// `focusPageLimit` pages.
    private func applyFocusIfReady() {
        guard let focus = pendingFocus, revealed, let match = focusRowKey(focus) else { return }
        switch match {
        case let .row(key, item):
            pendingFocus = nil
            settle(on: key, item: item, quote: focus.quote)
        case .missing:
            pendingFocus = nil
            actions.focusMissed()
        case .older:
            switch feed?.older {
            case .idle? where focusPages < Self.focusPageLimit:
                focusPages += 1
                actions.loadOlder()
            case .loading?:
                break
            default:
                pendingFocus = nil
                actions.focusMissed()
            }
        }
    }

    static let focusPageLimit = 30

    /// Scrolls to row [key], or to the words [quote] names in it, and holds the place while the rows
    /// around it settle: rows above are measured and older pages land after the first placement, and
    /// each moves the content under a fixed scroll offset. A short target is centred; a tall one
    /// starts near the top, so its beginning is what the reader sees. Scrolling by hand ends it.
    func settle(on key: String, item: String?, quote: MarkQuote?, chapter: String? = nil, find: (nth: Int, needle: String)? = nil) {
        settleTimer?.invalidate()
        settleTimer = nil
        following = false
        if chapter != nil {
            userScrollEnds?.cancel()
            userScrolling = false
            scrollingAway = false
        }
        // An item inside a folded process block: open the block so the item is drawn.
        if let item, let index = entries.firstIndex(where: { $0.key == key }), case let .timeline(row, _, _) = entries[index].source,
           let process = row as? TimelineRowProcess, !ui.processOpen(process, key: key),
           entries[index].layout?.items.contains(where: { $0.item.key == item }) != true {
            ui.toggleProcess(process, key: key)
            relayout(index)
        }
        // An item inside a folded run of tools: open the run.
        if let item, let index = entries.firstIndex(where: { $0.key == key }),
           entries[index].layout?.items.contains(where: { $0.item.key == item }) != true,
           ui.revealToolRun(containing: item, row: key) {
            relayout(index)
        }
        let deadline = Date().addingTimeInterval(1.5)
        var still = 0
        let place: @MainActor () -> Bool = { [weak self] in
            guard let self, !self.userScrolling, let index = self.entries.firstIndex(where: { $0.key == key }) else { return false }
            let chapterRect = chapter.flatMap { chapter -> CGRect? in
                guard let value = self.entries[index].layout?.chapterAnchors.first(where: { $0.id == chapter }) else { return nil }
                return value.rect.offsetBy(dx: 0, dy: self.table.rect(ofRow: index).minY)
            }
            if chapter != nil, chapterRect == nil { return false }
            let words = quote ?? find.flatMap { self.findQuote(row: index, nth: $0.nth, needle: $0.needle) }
            let rect = chapterRect ?? words.flatMap { self.quoteRect(row: index, quote: $0) } ?? item.flatMap { self.itemRect(row: index, item: $0) } ?? self.table.rect(ofRow: index)
            let clip = self.scrollView.contentView
            var bounds = clip.bounds
            let readable = max(0, bounds.height - self.scrollView.contentInsets.bottom)
            bounds.origin.y = chapter != nil || rect.height > readable * 0.6 ? rect.minY - 56 : rect.midY - readable / 2
            let target = clip.constrainBoundsRect(bounds).origin.y
            if abs(target - clip.bounds.minY) > 1 { self.scroll(toY: target); still = 0 } else { still += 1 }
            let pending = chapter != nil && (self.building || self.entries[index].layout?.pending.isEmpty == false)
            return (still < 12 || pending) && Date() < deadline
        }
        let more = place()
        if chapter == nil, let index = entries.firstIndex(where: { $0.key == key }),
           find == nil || findQuote(row: index, nth: find!.nth, needle: find!.needle) == nil {
            (table.view(atColumn: 0, row: index, makeIfNecessary: true) as? TranscriptCell)?.flash()
        }
        guard more else { return }
        settleTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] timer in
            MainActor.assumeIsolated {
                guard place() else {
                    timer.invalidate()
                    if self?.settleTimer === timer { self?.settleTimer = nil }
                    return
                }
            }
        }
    }

    /// Where item [key] of a process block is drawn in row [index], in the table's coordinates.
    private func itemRect(row index: Int, item key: String) -> CGRect? {
        guard let layout = entries[index].layout, let span = layout.items.first(where: { $0.item.key == key }), !span.fragments.isEmpty else { return nil }
        let drawn = span.fragments.map { layout.fragments[$0].frame }.reduce(CGRect.null) { $0.union($1) }
        let row = table.rect(ofRow: index)
        return drawn.offsetBy(dx: row.minX, dy: row.minY)
    }

    /// Where the words [quote] names are drawn in row [index], in the table's coordinates; nil when
    /// the row does not hold them. A table cell counts as its whole table.
    private func quoteRect(row index: Int, quote: MarkQuote) -> CGRect? {
        guard let layout = entries[index].layout else { return nil }
        let text = RowText(layout)
        guard let range = text.locate(quote) else { return nil }
        var union: CGRect?
        for (block, local) in text.pieces(range) {
            let fragment = layout.fragments[block.fragment]
            var rect = fragment.frame
            switch fragment.kind {
            case .text, .codeBody:
                let manager = block.layout.manager
                let glyphs = manager.glyphRange(forCharacterRange: local, actualCharacterRange: nil)
                var drawn = manager.boundingRect(forGlyphRange: glyphs, in: block.layout.container)
                if case let .codeBody(spec) = fragment.kind { drawn = drawn.offsetBy(dx: spec.inset, dy: spec.inset) }
                rect = drawn.offsetBy(dx: fragment.frame.minX, dy: fragment.frame.minY)
            default: break
            }
            union = union.map { $0.union(rect) } ?? rect
        }
        let row = table.rect(ofRow: index)
        return union?.offsetBy(dx: row.minX, dy: row.minY)
    }

    /// Where [focus] is among the loaded rows (`TimelineGrouping.rowOfItem`); nil until the rows are there.
    var focusRowKey: (TranscriptFocus) -> TranscriptFocusMatch? = { _ in nil }

    override func mouseMoved(with event: NSEvent) { updateHover(event.locationInWindow, moved: true) }
    override func mouseEntered(with event: NSEvent) { updateHover(event.locationInWindow, moved: true) }
    override func mouseExited(with event: NSEvent) { handleMouseExited() }
}
