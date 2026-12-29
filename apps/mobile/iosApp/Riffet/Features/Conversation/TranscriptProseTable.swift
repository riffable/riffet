import SwiftUI
import UIKit

/// Immutable geometry for one long table. Use the same widths and attributed text as a short
/// table. Each column has one width and each row takes the height of its tallest wrapped cell.
final class TranscriptProseTable: @unchecked Sendable {
    static let inset: CGFloat = 10
    let key: String
    let columns: [CGFloat]
    let rows: [CGFloat]
    let cells: [[TranscriptProseText]]
    let cellCount: Int
    var width: CGFloat { columns.last ?? 0 }
    var height: CGFloat { rows.last ?? 0 }

    init(key: String, header: [AttributedString], rows: [[AttributedString]], alignments: [MarkdownTableAlignment],
         size: Double, text: (AttributedString, Bool, NSTextAlignment, CGFloat) -> TranscriptProseText) {
        self.key = key
        let widths = ConversationTableLayout.widths(header: header, rows: rows, pointSize: size)
        var x: CGFloat = 0
        columns = widths.map { x += $0; return x }
        var cells: [[TranscriptProseText]] = []
        var ends: [CGFloat] = []
        var y: CGFloat = 0
        var count = 0
        for index in 0...rows.count {
            let values = index == 0 ? header : rows[index - 1]
            var lineHeight: CGFloat = (size * ConversationProse.tableLeading).rounded()
            let line = values.enumerated().map { column, value in
                let alignment: NSTextAlignment
                switch column < alignments.count ? alignments[column] : .left {
                case .center: alignment = .center
                case .right: alignment = .right
                case .left: alignment = .left
                }
                let cell = text(value, index == 0, alignment, max(1, widths[column] - 2 * Self.inset))
                lineHeight = max(lineHeight, cell.height)
                return cell
            }
            y += lineHeight + 2 * Self.inset
            ends.append(y)
            count += line.count
            cells.append(line)
        }
        self.cells = cells
        self.rows = ends
        cellCount = count
    }

    /// Both axes store cumulative ends. A shared boundary belongs to the following row or column.
    static func visible(_ ends: [CGFloat], from start: CGFloat, to end: CGFloat) -> Range<Int> {
        var lo = 0, hi = ends.count
        while lo < hi {
            let mid = (lo + hi) / 2
            if ends[mid] <= start { lo = mid + 1 } else { hi = mid }
        }
        var stop = lo
        while stop < ends.count, (stop == 0 ? 0 : ends[stop - 1]) < end { stop += 1 }
        return lo..<stop
    }
}

/// The transcript owns vertical scrolling. Only the horizontal axis scrolls inside this view.
/// Cells reuse the paragraph pool and its link, long-press selection, quote and VoiceOver handling.
@MainActor
final class TranscriptProseTableView: UIScrollView {
    private weak var owner: TranscriptProseView?
    private(set) var table: TranscriptProseTable?
    private var visibleBand = CGRect.zero
    private var rows = 0..<0
    private var columns = 0..<0
    private var labels: [IndexPath: TranscriptTextPieceView] = [:]
    private var stripes: [Int: UIView] = [:]

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentInsetAdjustmentBehavior = .never
        alwaysBounceVertical = false
        showsVerticalScrollIndicator = false
        layer.cornerRadius = RiffetMetrics.rowRadius
        layer.cornerCurve = .continuous
        layer.borderWidth = 0.5
        accessibilityIdentifier = "markdownTable"
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    func show(_ next: TranscriptProseTable, owner: TranscriptProseView) {
        guard table !== next else { return }
        reset()
        self.owner = owner
        table = next
        contentSize = CGSize(width: next.width, height: next.height)
        layer.borderColor = (owner.environment?.values.palette.uiColor(\.line) ?? .separator).cgColor
    }

    func reset() {
        for view in labels.values { owner?.releaseTableText(view) }
        for stripe in stripes.values { stripe.removeFromSuperview() }
        labels.removeAll()
        stripes.removeAll()
        rows = 0..<0
        columns = 0..<0
        table = nil
        owner = nil
        visibleBand = .zero
    }

    func updateVisible(_ rect: CGRect) {
        visibleBand = rect
        placeCells()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        placeCells()
    }

    private func placeCells() {
        guard let owner, let table, !visibleBand.isEmpty, bounds.width > 0 else { return }
        let nextRows = TranscriptProseTable.visible(table.rows, from: visibleBand.minY, to: visibleBand.maxY)
        let nextColumns = TranscriptProseTable.visible(table.columns, from: bounds.minX, to: bounds.maxX)
        guard rows != nextRows || columns != nextColumns else { return }
        rows = nextRows
        columns = nextColumns
        for (id, view) in labels where !rows.contains(id.section) || !columns.contains(id.item) {
            // The selection text view is in this scroll view alongside its hidden drawing.
            if view.isHidden { continue }
            labels[id] = nil
            owner.releaseTableText(view)
        }
        var spare: [UIView] = []
        for (row, view) in stripes where !rows.contains(row) {
            stripes[row] = nil
            spare.append(view)
        }
        let pad = TranscriptProseTable.inset
        let palette = owner.environment?.values.palette
        for row in rows {
            let top = row == 0 ? 0 : table.rows[row - 1]
            if stripes[row] == nil {
                let stripe = spare.popLast() ?? UIView()
                stripe.isUserInteractionEnabled = false
                stripe.accessibilityIdentifier = row == 0 ? nil : "markdownTable.row.\(row - 1)"
                stripe.backgroundColor = row == 0 ? palette?.uiColor(\.bgSubtle) : .separator
                let height = row == 0 ? table.rows[row] : 1 / max(1, traitCollection.displayScale)
                stripe.frame = CGRect(x: 0, y: top, width: table.width, height: height)
                stripes[row] = stripe
                if stripe.superview == nil { insertSubview(stripe, at: 0) }
            }
            let values = table.cells[row]
            for column in columns where column < values.count {
                let id = IndexPath(item: column, section: row)
                guard labels[id] == nil else { continue }
                let text = values[column]
                let left = column == 0 ? 0 : table.columns[column - 1]
                let view = owner.makeTextView(text)
                view.frame = CGRect(x: left + pad, y: top + pad, width: table.columns[column] - left - 2 * pad, height: text.height)
                labels[id] = view
                addSubview(view)
            }
        }
        for view in spare { view.removeFromSuperview() }
    }
}
