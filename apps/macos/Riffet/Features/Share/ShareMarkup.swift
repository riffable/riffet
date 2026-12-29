import AppKit
import CoreImage
import RiffetKit
import SwiftUI

enum ShareTool: String, CaseIterable {
    case split = "scissors"
    case select = "cursorarrow", mosaic = "checkerboard.rectangle", cover = "rectangle.fill"
    case brush = "paintbrush.pointed", blur = "drop"
    case pen = "pencil", marker = "highlighter", arrow = "arrow.up.right"
    case box = "rectangle", oval = "oval", number = "1.circle", text = "textformat", crop = "crop"

    var name: String {
        switch self {
        case .split: String(localized: "插入分页")
        case .select: String(localized: "选择")
        case .mosaic: String(localized: "马赛克")
        case .cover: String(localized: "遮盖")
        case .brush: String(localized: "马赛克画笔")
        case .blur: String(localized: "模糊")
        case .pen: String(localized: "画笔")
        case .marker: String(localized: "荧光笔")
        case .arrow: String(localized: "箭头")
        case .box: String(localized: "矩形")
        case .oval: String(localized: "椭圆")
        case .number: String(localized: "序号")
        case .text: String(localized: "文字")
        case .crop: String(localized: "裁剪")
        }
    }
}

struct ShareStroke: Identifiable {
    let id = UUID()
    let tool: ShareTool
    let color: Color
    let thickness: CGFloat
    let caption: String
    var points: [CGPoint]

    var resizable: Bool { [.mosaic, .cover, .blur, .crop, .box, .oval].contains(tool) }
    var handle: CGPoint { CGPoint(x: rect.maxX, y: rect.maxY) }
    var first: CGPoint { points.first ?? .zero }
    var end: CGPoint { points.last ?? .zero }
    var font: NSFont { ShareType.sans(12 + thickness * 2, .medium) }

    var rect: CGRect {
        if tool == .text || tool == .number {
            let size = (caption as NSString).size(withAttributes: [.font: font])
            if tool == .text { return CGRect(origin: first, size: size) }
            let r = max(size.width, size.height) * 0.7
            return CGRect(x: first.x - r, y: first.y - r, width: r * 2, height: r * 2)
        }
        return points.dropFirst().reduce(CGRect(origin: first, size: .zero)) {
            $0.union(CGRect(origin: $1, size: .zero))
        }
    }

    var line: Path {
        var p = Path()
        p.addLines(points)
        if tool == .arrow {
            let angle = atan2(end.y - first.y, end.x - first.x)
            for delta in [-0.55, 0.55] {
                p.move(to: end)
                p.addLine(to: CGPoint(x: end.x - cos(angle + delta) * thickness * 4, y: end.y - sin(angle + delta) * thickness * 4))
            }
        }
        return p
    }

    var path: Path {
        switch tool {
        case .oval, .number: Path(ellipseIn: rect)
        case .arrow, .pen, .marker, .brush: line
        default: Path(rect)
        }
    }

    var style: StrokeStyle {
        StrokeStyle(lineWidth: tool == .brush ? thickness * 9 : tool == .marker ? thickness * 5 : thickness, lineCap: .round, lineJoin: .round)
    }

    func translated(_ offset: CGSize) -> Self {
        var next = self
        next.points = points.map { CGPoint(x: $0.x + offset.width, y: $0.y + offset.height) }
        return next
    }

    @MainActor private static let filters = CIContext(options: [.cacheIntermediates: false])

    @MainActor
    private func filtered(_ image: CGImage, region: CGRect) -> CGImage? {
        if tool == .blur {
            let input = CIImage(cgImage: image)
            let blurred = input.clampedToExtent().applyingGaussianBlur(sigma: Double(thickness))
            return Self.filters.createCGImage(blurred, from: input.extent)
        }
        let step = thickness * 3
        guard let sample = SharePages.bitmap(max(1, Int(region.width / step)), max(1, Int(region.height / step))) else { return nil }
        sample.interpolationQuality = .high
        sample.draw(image, in: CGRect(x: 0, y: 0, width: sample.width, height: sample.height))
        return sample.makeImage()
    }

    /// Coordinates throughout the editor start at the upper-left of the untrimmed bitmap.
    @MainActor
    func paint(_ ctx: CGContext) -> Bool {
        ctx.saveGState()
        defer { ctx.restoreGState() }
        ctx.translateBy(x: 0, y: CGFloat(ctx.height))
        ctx.scaleBy(x: 1, y: -1)
        let ink = NSColor(color).withAlphaComponent(1)
        ctx.setFillColor(ink.cgColor)
        switch tool {
        case .mosaic, .brush, .blur:
            let padding = tool == .brush ? style.lineWidth / 2 : 0
            let region = rect.insetBy(dx: -padding, dy: -padding).integral.intersection(CGRect(x: 0, y: 0, width: ctx.width, height: ctx.height))
            if region.isEmpty { return true }
            guard let source = ctx.makeImage()?.cropping(to: region),
                  let pixels = filtered(source, region: region) else { return false }
            if tool == .brush {
                ctx.addPath(path.cgPath.copy(strokingWithWidth: style.lineWidth, lineCap: .round, lineJoin: .round, miterLimit: 1))
                ctx.clip()
            }
            ctx.translateBy(x: region.minX, y: region.maxY)
            ctx.scaleBy(x: 1, y: -1)
            ctx.interpolationQuality = .none
            ctx.setBlendMode(.copy)
            ctx.draw(pixels, in: CGRect(origin: .zero, size: region.size))
        case .cover:
            ctx.fill(rect.integral)
        case .text, .number:
            if tool == .number { ctx.fillEllipse(in: rect) }
            let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: tool == .number ? NSColor.white : ink]
            let size = (caption as NSString).size(withAttributes: attributes)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
            (caption as NSString).draw(at: CGPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2), withAttributes: attributes)
            NSGraphicsContext.restoreGraphicsState()
        case .select, .crop, .split:
            break
        default:
            ctx.setAlpha(tool == .marker ? 0.32 : 1)
            ctx.setStrokeColor(ink.cgColor)
            ctx.setLineWidth(style.lineWidth)
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            ctx.addPath(path.cgPath)
            ctx.strokePath()
        }
        return true
    }
}

struct ShareMarkup {
    struct Change {
        let id = UUID()
        let page: Int
        let previous: [ShareStroke]
        let next: [ShareStroke]
    }

    var tool = ShareTool.select
    var color: Color = .red
    var thickness = 4.0
    var caption = ""
    var selected: UUID?
    private(set) var pages: [Int: [ShareStroke]] = [:]
    private(set) var undo: [Change] = []
    private(set) var redo: [Change] = []
    var locked: Bool { pages.values.contains { !$0.isEmpty } }

    /// A new layout invalidates any redo coordinates, but keeps the active tool and its settings.
    mutating func resetHistory() {
        pages.removeAll()
        undo.removeAll()
        redo.removeAll()
        selected = nil
    }

    mutating func commit(_ strokes: [ShareStroke], on page: Int) {
        undo.append(Change(page: page, previous: pages[page] ?? [], next: strokes))
        if undo.count > Int(BudgetsKt.PROSE_BUDGET_SHARE_UNDO_STEPS) { undo.removeFirst() }
        redo.removeAll()
        pages[page] = strokes
    }

    mutating func restore(forward: Bool) -> Int? {
        guard let change = forward ? redo.popLast() : undo.popLast() else { return nil }
        if forward { undo.append(change) } else { redo.append(change) }
        pages[change.page] = forward ? change.next : change.previous
        selected = nil
        return change.page
    }

    mutating func remove(_ page: Int) {
        commit((pages[page] ?? []).filter { $0.id != selected }, on: page)
        selected = nil
    }

    func crop(_ page: Int) -> CGRect? { pages[page]?.first { $0.tool == .crop }?.rect.integral }

    @MainActor
    func flatten(_ base: CGImage, page: Int, trim: Bool) -> CGImage? {
        guard let strokes = pages[page], !strokes.isEmpty else { return base }
        guard let ctx = SharePages.bitmap(base.width, base.height) else { return nil }
        ctx.draw(base, in: CGRect(x: 0, y: 0, width: base.width, height: base.height))
        // A blur or pixel tile can straddle the mask. Paint opaque masks before sampling
        // and again at the end, so filters can neither read nor overwrite a redacted area.
        let masks = strokes.filter { $0.tool == .cover }
        for mask in masks where !mask.paint(ctx) { return nil }
        for stroke in strokes where stroke.tool != .cover && !stroke.paint(ctx) { return nil }
        for mask in masks where !mask.paint(ctx) { return nil }
        guard let image = ctx.makeImage() else { return nil }
        if trim, let rect = crop(page) { return image.cropping(to: rect) }
        return image
    }
}

struct ShareCanvas: View {
    let page: Int
    let image: CGImage
    let scale: CGFloat
    @Binding var markup: ShareMarkup
    let split: (CGFloat) -> Void
    @State private var draft: ShareStroke?
    @Environment(\.palette) private var palette
    private var strokes: [ShareStroke] { markup.pages[page] ?? [] }
    private var size: CGSize { CGSize(width: image.width, height: image.height) }

    var body: some View {
        Image(decorative: image, scale: 1)
            .resizable()
            .interpolation(.high)
            .overlay {
                Canvas { context, viewSize in
                    let zoom = viewSize.width / size.width
                    context.scaleBy(x: zoom, y: zoom)
                    if let crop = markup.crop(page) {
                        var cut = Path(CGRect(origin: .zero, size: size))
                        cut.addRect(crop)
                        context.fill(cut, with: .color(.black.opacity(0.45)), style: FillStyle(eoFill: true))
                    }
                    if let selected = strokes.first(where: { $0.id == markup.selected }) {
                        context.stroke(Path(selected.rect.insetBy(dx: -3, dy: -3)), with: .color(palette.accent),
                                       style: StrokeStyle(lineWidth: 1 / zoom, dash: [4 / zoom]))
                    }
                    if let chosen = strokes.first(where: { $0.id == markup.selected }), chosen.resizable {
                        let diameter = 10 / zoom
                        let knob = CGRect(x: chosen.handle.x - diameter / 2, y: chosen.handle.y - diameter / 2, width: diameter, height: diameter)
                        context.fill(Path(ellipseIn: knob), with: .color(palette.accent))
                    }
                    if let draft {
                        if draft.tool == .split {
                            var guide = Path()
                            guide.move(to: CGPoint(x: 0, y: draft.end.y))
                            guide.addLine(to: CGPoint(x: size.width, y: draft.end.y))
                            context.stroke(guide, with: .color(palette.accent), style: StrokeStyle(lineWidth: 2 / zoom, dash: [5 / zoom]))
                        } else if [.mosaic, .cover, .blur].contains(draft.tool) {
                            context.fill(draft.path, with: .color(draft.color))
                        } else {
                            context.stroke(draft.path, with: .color(draft.color.opacity(draft.tool == .marker ? 0.32 : 1)), style: draft.style)
                        }
                    }
                }
            }
            .frame(width: CGFloat(image.width) * scale, height: CGFloat(image.height) * scale)
            .contentShape(Rectangle())
            .clipped()
            .gesture(DragGesture(minimumDistance: 0).onChanged(update).onEnded(finish))
    }

    private func bounded(_ point: CGPoint) -> CGPoint {
        CGPoint(x: min(max(0, point.x / scale), size.width), y: min(max(0, point.y / scale), size.height))
    }

    private func update(_ value: DragGesture.Value) {
        let start = bounded(value.startLocation)
        let current = bounded(value.location)
        let tool = markup.tool
        if tool == .select {
            if var selected = strokes.first(where: { $0.id == markup.selected }), selected.resizable,
               hypot(selected.handle.x - start.x, selected.handle.y - start.y) <= 9 / scale {
                let rect = selected.rect
                selected.points = [rect.origin, CGPoint(x: max(rect.minX + 1, current.x), y: max(rect.minY + 1, current.y))]
                draft = selected
                return
            }
            guard let hit = strokes.reversed().first(where: { $0.rect.insetBy(dx: -4 / scale, dy: -4 / scale).contains(start) }) else {
                markup.selected = nil
                return
            }
            markup.selected = hit.id
            let offset = CGSize(width: min(size.width - hit.rect.maxX, max(-hit.rect.minX, current.x - start.x)),
                                height: min(size.height - hit.rect.maxY, max(-hit.rect.minY, current.y - start.y)))
            draft = hit.translated(offset)
            return
        }
        markup.selected = nil
        if draft == nil {
            let number = strokes.filter { $0.tool == .number }.count + 1
            draft = ShareStroke(tool: tool, color: tool == .cover ? .black : markup.color,
                                thickness: markup.thickness * size.width / 540,
                                caption: tool == .number ? String(number) : markup.caption, points: [start])
        }
        if tool == .pen || tool == .marker || tool == .brush {
            draft?.points.append(current)
        } else {
            draft?.points = [start, current]
        }
    }

    private func finish(_ value: DragGesture.Value) {
        update(value)
        defer { draft = nil }
        guard let stroke = draft else { return }
        if stroke.tool == .split { split(stroke.end.y); return }
        var next = strokes
        if markup.tool == .select {
            guard value.translation != .zero, let index = next.firstIndex(where: { $0.id == stroke.id }) else { return }
            next[index] = stroke
        } else {
            if stroke.resizable, stroke.rect.isEmpty { return }
            if stroke.tool == .text && stroke.caption.isEmpty { return }
            if stroke.tool == .crop {
                next.removeAll { $0.tool == .crop }
                next.insert(stroke, at: 0)
            } else { next.append(stroke) }
        }
        markup.commit(next, on: page)
    }
}
