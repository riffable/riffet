import AppKit
import SwiftUI
import RiffetKit

struct SharePageFormat: Equatable, Codable {
    enum Ratio: String, CaseIterable, Codable {
        case long, square = "1:1", portrait = "3:4", photo = "4:5", story = "9:16", landscape = "4:3", slide = "16:9", custom
        var title: String {
            switch self {
            case .long: String(localized: "长图")
            case .custom: String(localized: "自定义")
            default: rawValue
            }
        }
    }
    var ratio = Ratio.long
    var pixels = 1440
    var customWidth = "1440"
    var customHeight = "1920"

    var width: Int { ratio == .custom ? Int(customWidth) ?? 0 : pixels }
    var height: Int {
        if ratio == .custom { return Int(customHeight) ?? 0 }
        let parts = ratio.rawValue.split(separator: ":").compactMap { Double($0) }
        guard parts.count == 2 else { return 0 }
        return Int((Double(width) * parts[1] / parts[0]).rounded())
    }
    var maxHeight: Int {
        min(Int(BudgetsKt.PROSE_BUDGET_SHARE_MAX_PIXELS_TALL), Int(BudgetsKt.PROSE_BUDGET_SHARE_MAX_PIXELS_AREA) / max(1, width))
    }
    var valid: Bool {
        (320...4096).contains(width) && (ratio == .long || (height >= width / 2 && height <= maxHeight))
    }
}

/// Freeze a single SwiftUI layout into an in-memory vector drawing. A late image load cannot
/// move text under an existing mask. Only the flattened raster ever reaches disk or the clipboard.
@MainActor
struct SharePages {
    let width: Int
    let height: Int
    let scale: CGFloat
    private let paper: CGImage
    private let document: CGPDFDocument
    private let bodyHeight: CGFloat
    private var slices: [Range<Int>]
    private let automatic: [Range<Int>]
    var manual: Bool { slices != automatic }
    private let inset: CGPoint
    private let pageInk: NSColor?
    var count: Int { slices.count }

    init?(card: ShareCard) {
        let page = card.options.page
        guard page.valid else { return nil }
        let width = page.width
        let scale = CGFloat(width) / card.metrics.width
        let renderer = ImageRenderer(content: card)
        let data = NSMutableData()
        guard let sink = CGDataConsumer(data: data) else { return nil }
        var size = CGSize.zero
        renderer.render(rasterizationScale: scale) { dimensions, draw in
            var rect = CGRect(origin: .zero, size: dimensions)
            guard let pdf = CGContext(consumer: sink, mediaBox: &rect, nil) else { return }
            pdf.beginPDFPage(nil)
            draw(pdf)
            pdf.endPDFPage()
            pdf.closePDF()
            size = dimensions
        }
        guard size.height > 0, let provider = CGDataProvider(data: data),
              let document = CGPDFDocument(provider), let source = document.page(at: 1) else { return nil }
        let bodyHeight = Int(ceil(size.height * scale))
        let inset = Int(ceil((card.metrics.pad + 24 * card.options.inset) * scale))
        let height = page.ratio == .long ? min(bodyHeight + 2 * inset, page.maxHeight) : page.height
        let capacity = height - 2 * inset
        guard capacity > 0 else { return nil }
        var slices: [Range<Int>] = []
        var top = 0
        while top < bodyHeight {
            let end = top + capacity
            let cut = end >= bodyHeight ? bodyHeight : Self.breakAt(
                end, from: top, source: source, size: size, scale: scale
            )
            slices.append(top..<cut)
            top = cut
        }
        let paper = ImageRenderer(content: card.cardBackground.frame(width: CGFloat(width) / scale, height: CGFloat(height) / scale))
        paper.scale = scale
        guard let image = paper.cgImage else { return nil }
        self.pageInk = card.options.pageNumber ? NSColor(card.colors.ink3) : nil
        self.paper = image
        self.width = width
        self.height = height
        self.scale = scale
        self.document = document
        self.bodyHeight = size.height
        self.slices = slices
        self.automatic = slices
        self.inset = CGPoint(x: (CGFloat(width) - size.width * scale) / 2, y: CGFloat(inset))
    }

    /// Inspect a narrow band near the page end. Prefer paragraph gaps to line gaps. Inside
    /// a code block, a uniform wash across a row also counts as a gap. A full-bleed image
    /// can span the boundary; adjacent slices always include every row exactly once.
    private static func breakAt(_ end: Int, from top: Int, source: CGPDFPage, size: CGSize, scale: CGFloat) -> Int {
        let width = Int(size.width.rounded(.up))
        let rows = min(96, Int(CGFloat(end - top) / scale / 3))
        guard rows > 0, let ctx = bitmap(width, rows), let data = ctx.data else { return end }
        ctx.translateBy(x: 0, y: CGFloat(end) / scale - size.height)
        ctx.drawPDFPage(source)
        let pixels = data.assumingMemoryBound(to: UInt32.self)
        var cut = end
        var best = 0
        var gap = 0
        for row in 0..<rows {
            let y = rows - row - 1
            let line = pixels.advanced(by: y * width)
            var transitions = 0
            for x in 1..<width where line[x] != line[x - 1] {
                transitions += 1
                if transitions > 6 { break }
            }
            if transitions > 6 { gap = 0; continue }
            gap += 1
            let score = min(gap, 14) * 10 - row
            if score > best {
                best = score
                cut = end - Int((CGFloat(row + 1) - CGFloat(gap) / 2) * scale)
            }
        }
        return cut
    }

    nonisolated static func bitmap(_ width: Int, _ height: Int) -> CGContext? {
        CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                  space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    }

    private func topMargin(for slice: Range<Int>) -> CGFloat {
        count == 1 ? CGFloat((height - slice.count) / 2) : inset.y
    }

    mutating func resetBreaks() { slices = automatic }

    mutating func split(_ index: Int, at y: CGFloat) -> Bool {
        guard slices.indices.contains(index), let source = document.page(at: 1) else { return false }
        let slice = slices[index]
        let desired = slice.lowerBound + Int(y - topMargin(for: slice))
        guard desired > slice.lowerBound, desired < slice.upperBound else { return false }
        let sourceSize = source.getBoxRect(.mediaBox).size
        let cut = Self.breakAt(desired, from: slice.lowerBound, source: source, size: sourceSize, scale: scale)
        guard cut > slice.lowerBound, cut < slice.upperBound else { return false }
        slices.replaceSubrange(index...index, with: [slice.lowerBound..<cut, cut..<slice.upperBound])
        return true
    }

    func image(_ index: Int) -> CGImage? {
        guard let ctx = Self.bitmap(width, height), let source = document.page(at: 1), slices.indices.contains(index) else { return nil }
        ctx.draw(paper, in: CGRect(x: 0, y: 0, width: width, height: height))
        let slice = slices[index]
        let y = topMargin(for: slice)
        let bottom = CGFloat(height) - y - CGFloat(slice.count)
        if let pageInk, count > 1 {
            let text = "\(index + 1) / \(count)" as NSString
            let attributes: [NSAttributedString.Key: Any] = [.font: ShareType.sans(10 * scale, .medium), .foregroundColor: pageInk]
            let size = text.size(withAttributes: attributes)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
            text.draw(at: CGPoint(x: (CGFloat(width) - size.width) / 2, y: (inset.y - size.height) / 2), withAttributes: attributes)
            NSGraphicsContext.restoreGraphicsState()
        }
        ctx.clip(to: CGRect(x: 0, y: bottom, width: CGFloat(width), height: CGFloat(slice.count)))
        ctx.translateBy(x: inset.x, y: bottom + CGFloat(slice.upperBound) - bodyHeight * scale)
        ctx.scaleBy(x: scale, y: scale)
        ctx.drawPDFPage(source)
        return ctx.makeImage()
    }
}
