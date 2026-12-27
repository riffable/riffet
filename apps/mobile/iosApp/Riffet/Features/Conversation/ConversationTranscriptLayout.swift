import SwiftUI
import UIKit

/// Only image and tool readers observe these transitions. Sizing hosts and prefetched cells
/// have no visible owner yet. A drag pauses admission without releasing an existing reader.
@MainActor @Observable
final class TranscriptLoadState {
    var parent: TranscriptLoadState?
    var displayed = false
    var scrolling = false
    var visible: Bool { displayed && (parent?.visible ?? true) }
    var allowed: Bool { visible && !scrolling && (parent?.allowed ?? true) }
}

extension EnvironmentValues {
    @Entry var transcriptLoadState: TranscriptLoadState? = nil
}

/// A stable observed root forwards the complete parent environment without recreating cell
/// configurations on every SwiftUI update. Publication happens outside representable updates.
@MainActor @Observable
final class TranscriptHostingEnvironment {
    let loads = TranscriptLoadState()
    var values: EnvironmentValues
    var viewportHeight: CGFloat?
    init(values: EnvironmentValues) { self.values = values }
}

struct TranscriptHostedRow: View {
    let row: ConversationTranscriptList.Row
    let environment: TranscriptHostingEnvironment
    let loads: TranscriptLoadState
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
            .environment(\.transcriptLoadState, loads)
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
final class TranscriptCollectionView: UICollectionView {
    var didLayout: (() -> Void)?
    var didChangeContentSize: (() -> Void)?
    /// A VoiceOver page scroll is the reader scrolling, though nothing is dragged.
    var didScrollForAccessibility: (() -> Void)?
    override var contentSize: CGSize {
        didSet { if contentSize != oldValue { didChangeContentSize?() } }
    }
    override func layoutSubviews() { super.layoutSubviews(); didLayout?() }
    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        guard super.accessibilityScroll(direction) else { return false }
        if direction == .up || direction == .down { didScrollForAccessibility?() }
        return true
    }
}

/// Hosted rows are clipped to their frame: a height that has not been adopted yet can
/// never paint over the neighbouring row.
@MainActor
final class TranscriptCell: UICollectionViewCell {
    let loads = TranscriptLoadState()
    var knownHeight: () -> CGFloat? = { nil }
    var didFit: () -> Void = {}
    override init(frame: CGRect) { super.init(frame: frame); clipsToBounds = true }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    override func prepareForReuse() {
        super.prepareForReuse()
        loads.displayed = false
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
    /// During a snapshot UIKit already has the new frames, before the collection publishes its contentSize.
    var tailOffset: ((CGFloat) -> CGFloat?)?
    var readingOffset: ((CGFloat) -> CGFloat?)?
    override func targetContentOffset(forProposedContentOffset proposedContentOffset: CGPoint) -> CGPoint {
        guard let y = tailOffset?(contentHeight) ?? readingOffset?(contentHeight) else {
            return super.targetContentOffset(forProposedContentOffset: proposedContentOffset)
        }
        return CGPoint(x: proposedContentOffset.x, y: y)
    }
    static let estimate: CGFloat = 96
    private var heights: [String: (width: CGFloat, height: CGFloat)] = [:]
    private var frames: [UICollectionViewLayoutAttributes] = []
    private var contentHeight: CGFloat = 0
    /// The column rows are laid out and measured at, centred in `boundsWidth`.
    private var width: CGFloat = 0
    private var boundsWidth: CGFloat = 0
    private var columnX: CGFloat = 0
    private var rebuild = true
    // Several cells can report before UIKit prepares the next set of frames. Account for
    // each height once, including when a cell is fitted twice during the same update.
    private var pendingHeights: [Int: CGFloat] = [:]
    private var pendingDelta: CGFloat = 0
    var hasPendingLayout: Bool { rebuild || !pendingHeights.isEmpty }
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
        else if let from = pendingHeights.keys.min() { start = from; reflowedFrames = frames; frames.removeSubrange(from...) }
        else { return }
        rebuild = false
        pendingHeights.removeAll(keepingCapacity: true)
        pendingDelta = 0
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
        let current = pendingHeights[path.item] ?? frames[path.item].frame.height
        if abs(preferredAttributes.size.height - current) > 0.5 { return true }
        // Same height: remember it as measured so it is no longer an estimate.
        if let id = identifier(path) { heights[id] = (width, current) }
        return false
    }

    override func invalidationContext(forPreferredLayoutAttributes preferredAttributes: UICollectionViewLayoutAttributes,
                                      withOriginalAttributes originalAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutInvalidationContext {
        let context = super.invalidationContext(forPreferredLayoutAttributes: preferredAttributes, withOriginalAttributes: originalAttributes)
        record(height: preferredAttributes.size.height, at: originalAttributes.indexPath, in: context)
        invalidateFollowing(originalAttributes.indexPath.item, in: context)
        return context
    }

    /// Apply a whole batch of hosted and background measurements in the same invalidation.
    func adopt(_ updates: [(IndexPath, CGFloat)]) {
        let context = UICollectionViewLayoutInvalidationContext()
        var changed: [IndexPath] = []
        for (path, height) in updates {
            guard path.section == 0, path.item < frames.count,
                  abs(height - (pendingHeights[path.item] ?? frames[path.item].frame.height)) > 0.5 else { continue }
            changed.append(path)
            record(height: height, at: path, in: context)
        }
        guard let first = changed.min() else { return }
        context.invalidateItems(at: changed)
        invalidateFollowing(first.item, in: context)
        invalidateLayout(with: context)
    }

    private func record(height: CGFloat, at path: IndexPath, in context: UICollectionViewLayoutInvalidationContext) {
        guard path.section == 0, path.item < frames.count, let id = identifier(path) else { return }
        let frame = frames[path.item].frame
        heights[id] = (width, height)
        let delta = height - (pendingHeights[path.item] ?? frame.height)
        guard delta != 0 else { return }
        let previous = contentHeight + pendingDelta
        pendingHeights[path.item] = height
        pendingDelta += delta
        // Apply the offset with the height change. A short transcript only starts moving
        // once its measured height exceeds the viewport.
        if let before = tailOffset?(previous), let after = tailOffset?(previous + delta) {
            context.contentOffsetAdjustment.y += after - before
        } else if keepsReaderStill(for: frame) {
            context.contentOffsetAdjustment.y += delta
        }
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
