import AppKit
import SwiftUI
import RiffetKit

/// Structured inline slash command card rendered inside the transcript for both:
/// - Contract-backed `local_command` transcript activities (`/context`, `/cost`, etc.)
/// - Transient workbench query cards (`/context`, `/usage`, `/status`, `/mcp`, `/skills`, `/help`, `/goal`)
///
/// Visual language: single-step paper/subtle separation (`bgSubtle` + 1px `line`, `Radius.card`),
/// restrained tabular digits (`.monospacedDigit()`), no nested cards, no high-saturation fills.
struct SlashCardSpec: Equatable, Sendable {
    enum Kind: String, Equatable, Sendable {
        case context, cost, usage, status, mcp, skills, help, goal

        var symbol: String {
            switch self {
            case .context: "gauge.with.dots.needle.67percent"
            case .cost: "chart.bar"
            case .usage: "speedometer"
            case .status: "info.circle"
            case .mcp: "puzzlepiece.extension"
            case .skills: "sparkles"
            case .help: "command"
            case .goal: "target"
            }
        }

        var defaultTitle: String {
            switch self {
            case .context: String(localized: "上下文用量")
            case .cost: String(localized: "会话费用")
            case .usage: String(localized: "账号额度")
            case .status: String(localized: "会话状态")
            case .mcp: String(localized: "MCP 服务")
            case .skills: String(localized: "会话技能")
            case .help: String(localized: "可用命令")
            case .goal: String(localized: "当前目标")
            }
        }
    }

    enum Tone: String, Equatable, Sendable {
        case neutral, success, warning, danger
    }

    struct MetricRow: Equatable, Sendable {
        let label: String
        let value: String
        var secondary: String? = nil
        var mono: Bool = false
        var tone: Tone = .neutral
        var dot: Tone? = nil
    }

    struct ProgressBarItem: Equatable, Sendable {
        let label: String
        let ratio: Double
        let valueText: String
        var detail: String? = nil
        var tone: Tone = .neutral
    }

    struct GridCategory: Equatable, Sendable {
        let id: String
        let label: String
        let tokens: Int64
        let share: String
        let role: String // "used" | "buffer" | "free"
        let colorIndex: Int
    }

    let id: String
    let kind: Kind
    let command: String
    let title: String
    var summary: String? = nil
    var subtitle: String? = nil
    var loading: Bool = false
    var error: String? = nil
    var dismissible: Bool = true
    var canRetry: Bool = false
    var actionTitle: String? = nil
    var actionCommand: String? = nil
    /// 10x10 micro-grid categories for `/context`.
    var contextGrid: [GridCategory] = []
    var contextUsed: Int64 = 0
    var contextSize: Int64 = 0
    var bars: [ProgressBarItem] = []
    var rows: [MetricRow] = []
    var note: String? = nil
    var emptyMessage: String? = nil
}

/// Pure AppKit fragment view for `SlashCardSpec`; hover and tooltips are routed through `TranscriptController`.
@MainActor
final class SlashCardView: FragmentView, HoverTarget {
    private var spec: SlashCardSpec?
    private var dismissRect: CGRect = .zero
    private var actionRect: CGRect = .zero
    private var hoveringDismiss = false
    private var hoveringAction = false
    private var spinner: NSProgressIndicator?

    func configure(_ spec: SlashCardSpec) {
        let changed = self.spec != spec
        self.spec = spec
        help = nil
        syncSpinner(running: spec.loading)
        if changed { needsDisplay = true }
    }

    func setHovered(_ on: Bool) {
        if !on && (hoveringDismiss || hoveringAction) {
            hoveringDismiss = false
            hoveringAction = false
            needsDisplay = true
        }
    }

    func cursor(at point: NSPoint) -> NSCursor {
        if dismissRect.contains(point) || actionRect.contains(point) { return .pointingHand }
        return .arrow
    }

    override func mouseMoved(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let d = dismissRect.contains(point)
        let a = actionRect.contains(point)
        if d != hoveringDismiss || a != hoveringAction {
            hoveringDismiss = d
            hoveringAction = a
            needsDisplay = true
        }
    }

    override func mouseUp(with event: NSEvent) {
        guard let spec else { return }
        let point = convert(event.locationInWindow, from: nil)
        if dismissRect.contains(point) {
            host?.perform(.dismissSlashCard(spec.id))
            return
        }
        if actionRect.contains(point) {
            if spec.canRetry {
                host?.perform(.retrySlashCard(spec.id))
            } else if let cmd = spec.actionCommand {
                host?.perform(.runSlashCommand(cmd))
            }
        }
    }

    override func layout() {
        super.layout()
        if let spinner {
            let side = RiffetTextSize.sm.size
            spinner.frame = CGRect(x: bounds.midX - side / 2, y: Space.xl + Space.lg, width: side, height: side)
        }
    }

    private func syncSpinner(running: Bool) {
        if running {
            if spinner == nil {
                let indicator = NSProgressIndicator()
                indicator.style = .spinning
                indicator.controlSize = .small
                indicator.isIndeterminate = true
                indicator.usesThreadedAnimation = true
                indicator.startAnimation(nil)
                addSubview(indicator)
                spinner = indicator
                needsLayout = true
            }
        } else if let spinner {
            spinner.stopAnimation(nil)
            spinner.removeFromSuperview()
            self.spinner = nil
        }
    }

    nonisolated static func measureHeight(_ spec: SlashCardSpec, style: TranscriptStyle, width: CGFloat) -> CGFloat {
        let pad = Space.lg
        let headerH = (RiffetTextSize.xl.size * style.scale).rounded()
        var h = pad + headerH
        if spec.loading {
            return ceil(h + Space.xxl + pad)
        }
        if let error = spec.error, !error.isEmpty {
            let attr = NSAttributedString(string: error, attributes: [.font: style.font(RiffetTextSize.xs.size)])
            let layout = TextLayout(attr, width: max(80, width - pad * 2))
            return ceil(h + Space.sm + layout.size.height + pad)
        }
        if let empty = spec.emptyMessage, !empty.isEmpty, spec.contextGrid.isEmpty, spec.bars.isEmpty, spec.rows.isEmpty {
            return ceil(h + Space.md + (RiffetTextSize.base.size * style.scale).rounded() + pad)
        }
        if !spec.contextGrid.isEmpty {
            let gridSide: CGFloat = 10 * 10 + 9 * 3 + Space.sm * 2
            let legendRowsH = CGFloat(spec.contextGrid.count) * ((RiffetTextSize.lg.size + Space.xs) * style.scale).rounded()
            h += Space.md + max(gridSide, legendRowsH)
        }
        if !spec.bars.isEmpty {
            let barItemH = (RiffetTextSize.lg.size * style.scale).rounded() + Space.xs + 6 + Space.sm
            h += Space.md + CGFloat(spec.bars.count) * barItemH
        }
        if !spec.rows.isEmpty {
            h += Space.md
            for row in spec.rows {
                let rowBase = (RiffetTextSize.lg.size * style.scale).rounded() + Space.xs
                let extra = row.secondary?.isEmpty == false ? (RiffetTextSize.sm.size * style.scale).rounded() + Space.xxs : 0
                h += rowBase + extra + Space.xs
            }
        }
        if let note = spec.note, !note.isEmpty {
            h += Space.sm + 1 + Space.sm + (RiffetTextSize.sm.size * style.scale).rounded()
        }
        return ceil(h + pad)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let spec, let style = host?.style, let ctx = NSGraphicsContext.current?.cgContext else { return }
        let pad = Space.lg
        let radius = style.radii.card
        let cardRect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let cardPath = CGPath(roundedRect: cardRect, cornerWidth: radius, cornerHeight: radius, transform: nil)

        ctx.saveGState()
        ctx.addPath(cardPath)
        ctx.setFillColor(style.color(\.bgSubtle).cgColor)
        ctx.fillPath()
        ctx.addPath(cardPath)
        ctx.setStrokeColor(style.color(\.line).cgColor)
        ctx.setLineWidth(1)
        ctx.strokePath()
        ctx.restoreGState()

        let headerH = (RiffetTextSize.xl.size * style.scale).rounded()
        var cursorY = pad

        // Header trailing controls: dismiss x, optional action chip, summary metric.
        var trailingX = bounds.width - pad
        if spec.dismissible {
            let btnSide = RiffetTextSize.xl.size
            dismissRect = CGRect(x: trailingX - btnSide, y: cursorY + (headerH - btnSide) / 2, width: btnSide, height: btnSide)
            if hoveringDismiss {
                let p = CGPath(roundedRect: dismissRect, cornerWidth: Space.xs, cornerHeight: Space.xs, transform: nil)
                ctx.saveGState(); ctx.addPath(p); ctx.setFillColor(style.color(\.bgHover).cgColor); ctx.fillPath(); ctx.restoreGState()
            }
            let sym = RiffetTextSize.x2xs.size
            let symRect = CGRect(x: dismissRect.midX - sym / 2, y: dismissRect.midY - sym / 2, width: sym, height: sym)
            symbolImage("xmark", size: style.s(RiffetTextSize.x2xs.size), weight: .medium, color: hoveringDismiss ? style.color(\.fg) : style.color(\.fg3))?
                .drawSymbol(in: symRect, of: self)
            trailingX = dismissRect.minX - Space.xs
        } else {
            dismissRect = .zero
        }

        let buttonTitle: String? = spec.canRetry ? String(localized: "重试") : spec.actionTitle
        if let buttonTitle {
            let btnAttr = NSAttributedString(string: buttonTitle, attributes: [
                .font: style.font(RiffetTextSize.x2xs.size, .medium),
                .foregroundColor: style.color(\.fg2),
            ])
            let btnW = ceil(btnAttr.lineWidth) + Space.md
            let btnH = RiffetTextSize.xl.size
            actionRect = CGRect(x: trailingX - btnW, y: cursorY + (headerH - btnH) / 2, width: btnW, height: btnH)
            let p = CGPath(roundedRect: actionRect, cornerWidth: style.radii.control, cornerHeight: style.radii.control, transform: nil)
            ctx.saveGState()
            ctx.addPath(p)
            ctx.setFillColor((hoveringAction ? style.color(\.bgActive) : style.color(\.bg)).cgColor)
            ctx.fillPath()
            ctx.addPath(p)
            ctx.setStrokeColor(style.color(\.line).cgColor)
            ctx.setLineWidth(1)
            ctx.strokePath()
            ctx.restoreGState()
            btnAttr.drawLine(in: actionRect.insetBy(dx: Space.sm * 0.75, dy: 0))
            trailingX = actionRect.minX - Space.sm
        } else {
            actionRect = .zero
        }

        if let summary = spec.summary, !summary.isEmpty {
            let sumAttr = NSAttributedString(string: summary, attributes: [
                .font: style.figures(RiffetTextSize.xs.size, .medium),
                .foregroundColor: style.color(\.fg2),
            ])
            let w = ceil(sumAttr.lineWidth)
            sumAttr.drawLine(in: CGRect(x: trailingX - w, y: cursorY, width: w, height: headerH))
            trailingX = trailingX - w - Space.sm
        }

        // Header leading: symbol + title + /command.
        let iconSide = RiffetTextSize.base.size
        let iconRect = CGRect(x: pad, y: cursorY + (headerH - iconSide) / 2, width: iconSide, height: iconSide)
        symbolImage(spec.kind.symbol, size: style.s(RiffetTextSize.xs.size), color: style.color(\.fg3))?.drawSymbol(in: iconRect, of: self)

        let titleAttr = NSAttributedString(string: spec.title, attributes: [
            .font: style.font(RiffetTextSize.sm.size, .medium),
            .foregroundColor: style.color(\.fg),
        ])
        let titleX = iconRect.maxX + Space.sm
        let titleW = min(ceil(titleAttr.lineWidth), max(40, trailingX - titleX))
        titleAttr.drawLine(in: CGRect(x: titleX, y: cursorY, width: titleW, height: headerH))

        let cmdAttr = NSAttributedString(string: (spec.command.hasPrefix("/") ? spec.command : "/\(spec.command)"), attributes: [
            .font: style.mono(RiffetTextSize.x2xs.size),
            .foregroundColor: style.color(\.fg3),
        ])
        let cmdX = titleX + titleW + Space.sm
        let cmdW = min(ceil(cmdAttr.lineWidth), max(0, trailingX - cmdX))
        if cmdW > Space.md {
            cmdAttr.drawLine(in: CGRect(x: cmdX, y: cursorY, width: cmdW, height: headerH))
        }
        cursorY += headerH

        guard !spec.loading else { return }

        if let error = spec.error, !error.isEmpty {
            cursorY += Space.sm
            let errAttr = NSAttributedString(string: error, attributes: [
                .font: style.font(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.danger),
            ])
            let layout = TextLayout(errAttr, width: max(80, bounds.width - pad * 2))
            let range = layout.manager.glyphRange(for: layout.container)
            layout.manager.drawGlyphs(forGlyphRange: range, at: NSPoint(x: pad, y: cursorY))
            return
        }

        if let empty = spec.emptyMessage, !empty.isEmpty, spec.contextGrid.isEmpty, spec.bars.isEmpty, spec.rows.isEmpty {
            cursorY += Space.md
            let emptyAttr = NSAttributedString(string: empty, attributes: [
                .font: style.font(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.fg3),
            ])
            emptyAttr.drawLine(in: CGRect(x: pad, y: cursorY, width: bounds.width - pad * 2, height: (RiffetTextSize.base.size * style.scale).rounded()))
            return
        }

        // 10x10 context usage grid + legend breakdown.
        if !spec.contextGrid.isEmpty {
            cursorY += Space.md
            cursorY += drawContextGrid(spec, style: style, x: pad, y: cursorY, width: bounds.width - pad * 2, ctx: ctx)
        }

        // Usage / status progress bars.
        if !spec.bars.isEmpty {
            cursorY += Space.md
            let barH: CGFloat = 6
            let labelH = (RiffetTextSize.lg.size * style.scale).rounded()
            for bar in spec.bars {
                let leftAttr = NSAttributedString(string: bar.label, attributes: [
                    .font: style.font(RiffetTextSize.xs.size),
                    .foregroundColor: style.color(\.fg2),
                ])
                let rightText = [bar.valueText, bar.detail].compactMap { $0 }.joined(separator: " · ")
                let rightAttr = NSAttributedString(string: rightText, attributes: [
                    .font: style.figures(RiffetTextSize.xs.size),
                    .foregroundColor: style.color(\.fg3),
                ])
                let rightW = min(ceil(rightAttr.lineWidth), (bounds.width - pad * 2) * 0.65)
                leftAttr.drawLine(in: CGRect(x: pad, y: cursorY, width: max(40, bounds.width - pad * 2 - rightW - Space.sm), height: labelH))
                rightAttr.drawLine(in: CGRect(x: bounds.width - pad - rightW, y: cursorY, width: rightW, height: labelH))
                cursorY += labelH + Space.xs
                let trackRect = CGRect(x: pad, y: cursorY, width: bounds.width - pad * 2, height: barH)
                let trackPath = CGPath(roundedRect: trackRect, cornerWidth: barH / 2, cornerHeight: barH / 2, transform: nil)
                ctx.saveGState()
                ctx.addPath(trackPath)
                ctx.setFillColor(style.color(\.line).cgColor)
                ctx.fillPath()
                let fillW = max(bar.ratio > 0 ? barH : 0, trackRect.width * bar.ratio)
                if fillW > 0 {
                    let fillRect = CGRect(x: trackRect.minX, y: trackRect.minY, width: min(trackRect.width, fillW), height: barH)
                    let fillPath = CGPath(roundedRect: fillRect, cornerWidth: barH / 2, cornerHeight: barH / 2, transform: nil)
                    ctx.addPath(fillPath)
                    ctx.setFillColor(toneColor(bar.tone, style: style).cgColor)
                    ctx.fillPath()
                }
                ctx.restoreGState()
                cursorY += barH + Space.sm
            }
        }

        // Structured key-value / directory rows with quiet hairlines.
        if !spec.rows.isEmpty {
            cursorY += Space.md
            let rowBase = (RiffetTextSize.lg.size * style.scale).rounded()
            let subH = (RiffetTextSize.sm.size * style.scale).rounded()
            for (index, row) in spec.rows.enumerated() {
                if index > 0 {
                    ctx.saveGState()
                    ctx.setFillColor(style.color(\.lineSoft).cgColor)
                    ctx.fill(CGRect(x: pad, y: cursorY - Space.xxs, width: bounds.width - pad * 2, height: 1))
                    ctx.restoreGState()
                }
                var labelX = pad
                if let dot = row.dot {
                    let dotSide: CGFloat = 6
                    ctx.saveGState()
                    ctx.setFillColor(toneColor(dot, style: style).cgColor)
                    ctx.fillEllipse(in: CGRect(x: labelX, y: cursorY + (rowBase - dotSide) / 2, width: dotSide, height: dotSide))
                    ctx.restoreGState()
                    labelX += dotSide + Space.sm
                }
                let valAttr = NSAttributedString(string: row.value, attributes: [
                    .font: row.mono ? style.mono(RiffetTextSize.xs.size) : style.figures(RiffetTextSize.xs.size),
                    .foregroundColor: row.tone == .neutral ? style.color(\.fg2) : toneColor(row.tone, style: style),
                ])
                let valW = row.value.isEmpty ? 0 : min(ceil(valAttr.lineWidth), (bounds.width - pad * 2) * 0.58)
                let lblAttr = NSAttributedString(string: row.label, attributes: [
                    .font: row.mono ? style.mono(RiffetTextSize.xs.size, .medium) : style.font(RiffetTextSize.xs.size),
                    .foregroundColor: row.value.isEmpty ? style.color(\.fg2) : style.color(\.fg3),
                ])
                let lblW = max(40, bounds.width - pad - labelX - (valW > 0 ? valW + Space.sm : 0))
                lblAttr.drawLine(in: CGRect(x: labelX, y: cursorY, width: lblW, height: rowBase))
                if valW > 0 {
                    valAttr.drawLine(in: CGRect(x: bounds.width - pad - valW, y: cursorY, width: valW, height: rowBase))
                }
                cursorY += rowBase + Space.xs
                if let sec = row.secondary, !sec.isEmpty {
                    let secAttr = NSAttributedString(string: sec, attributes: [
                        .font: style.font(RiffetTextSize.x2xs.size),
                        .foregroundColor: style.color(\.fg3),
                    ])
                    secAttr.drawLine(in: CGRect(x: labelX, y: cursorY - Space.xxs, width: bounds.width - pad - labelX, height: subH))
                    cursorY += subH + Space.xxs
                }
                cursorY += Space.xs
            }
        }

        if let note = spec.note, !note.isEmpty {
            cursorY += Space.sm
            ctx.saveGState()
            ctx.setFillColor(style.color(\.line).cgColor)
            ctx.fill(CGRect(x: pad, y: cursorY, width: bounds.width - pad * 2, height: 1))
            ctx.restoreGState()
            cursorY += 1 + Space.sm
            let noteAttr = NSAttributedString(string: note, attributes: [
                .font: style.font(RiffetTextSize.x2xs.size),
                .foregroundColor: style.color(\.fg3),
            ])
            noteAttr.drawLine(in: CGRect(x: pad, y: cursorY, width: bounds.width - pad * 2, height: (RiffetTextSize.sm.size * style.scale).rounded()))
        }
    }

    private func drawContextGrid(_ spec: SlashCardSpec, style: TranscriptStyle, x: CGFloat, y: CGFloat, width: CGFloat, ctx: CGContext) -> CGFloat {
        let cellSide: CGFloat = 10
        let cellGap: CGFloat = 3
        let gridInner = cellSide * 10 + cellGap * 9
        let boxSide = gridInner + Space.sm * 2
        let boxRect = CGRect(x: x, y: y, width: boxSide, height: boxSide)
        let boxPath = CGPath(roundedRect: boxRect, cornerWidth: style.radii.control, cornerHeight: style.radii.control, transform: nil)

        ctx.saveGState()
        ctx.addPath(boxPath)
        ctx.setFillColor(style.color(\.bg).cgColor)
        ctx.fillPath()
        ctx.addPath(boxPath)
        ctx.setStrokeColor(style.color(\.line).cgColor)
        ctx.setLineWidth(1)
        ctx.strokePath()
        ctx.restoreGState()

        // Build 100 cells matching Web's buildContextGrid.
        let totalSize = max(Int64(1), spec.contextSize)
        var cells: [(role: String, colorIndex: Int)] = []
        let usedCats = spec.contextGrid.filter { $0.role == "used" && $0.tokens > 0 }
        let bufferCats = spec.contextGrid.filter { $0.role == "buffer" && $0.tokens > 0 }
        var bufferCount = 0
        for cat in bufferCats {
            bufferCount += max(1, Int((Double(cat.tokens) / Double(totalSize) * 100.0).rounded()))
        }
        bufferCount = min(100, bufferCount)
        let maxUsed = max(0, 100 - bufferCount)
        for cat in usedCats {
            let count = max(1, Int((Double(cat.tokens) / Double(totalSize) * 100.0).rounded()))
            for _ in 0..<count where cells.count < maxUsed {
                cells.append(("used", cat.colorIndex))
            }
        }
        let freeCount = max(0, 100 - cells.count - bufferCount)
        for _ in 0..<freeCount { cells.append(("free", -1)) }
        for _ in 0..<bufferCount { cells.append(("buffer", -1)) }

        for index in 0..<min(100, cells.count) {
            let row = index / 10
            let col = index % 10
            let cx = boxRect.minX + Space.sm + CGFloat(col) * (cellSide + cellGap)
            let cy = boxRect.minY + Space.sm + CGFloat(row) * (cellSide + cellGap)
            let rect = CGRect(x: cx, y: cy, width: cellSide, height: cellSide)
            let p = CGPath(roundedRect: rect, cornerWidth: Space.xxs, cornerHeight: Space.xxs, transform: nil)
            let cell = cells[index]
            ctx.saveGState()
            if cell.role == "used" {
                ctx.addPath(p)
                ctx.setFillColor(chartColor(cell.colorIndex, style: style).cgColor)
                ctx.fillPath()
            } else if cell.role == "buffer" {
                ctx.addPath(p)
                ctx.setFillColor(style.color(\.bgMuted).cgColor)
                ctx.fillPath()
                ctx.addPath(p)
                ctx.setStrokeColor(style.color(\.lineStrong).cgColor)
                ctx.setLineWidth(0.75)
                ctx.strokePath()
            } else {
                ctx.addPath(p)
                ctx.setStrokeColor(style.color(\.lineStrong, 0.7).cgColor)
                ctx.setLineWidth(0.75)
                ctx.strokePath()
            }
            ctx.restoreGState()
        }

        // Category legend beside the grid.
        let legendX = boxRect.maxX + Space.lg
        let legendW = max(80, x + width - legendX)
        let rowH = ((RiffetTextSize.lg.size + Space.xs) * style.scale).rounded()
        var ly = y
        for cat in spec.contextGrid {
            let swatchSide = Space.sm
            let swatchRect = CGRect(x: legendX, y: ly + (rowH - swatchSide) / 2, width: swatchSide, height: swatchSide)
            let sp = CGPath(roundedRect: swatchRect, cornerWidth: Space.xxs, cornerHeight: Space.xxs, transform: nil)
            ctx.saveGState()
            if cat.role == "used" {
                ctx.addPath(sp)
                ctx.setFillColor(chartColor(cat.colorIndex, style: style).cgColor)
                ctx.fillPath()
            } else {
                ctx.addPath(sp)
                ctx.setStrokeColor(style.color(\.lineStrong).cgColor)
                ctx.setLineWidth(1)
                ctx.strokePath()
            }
            ctx.restoreGState()

            let shareAttr = NSAttributedString(string: cat.share, attributes: [
                .font: style.figures(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.fg3),
            ])
            let shareW: CGFloat = 42
            shareAttr.drawLine(in: CGRect(x: legendX + legendW - shareW, y: ly, width: shareW, height: rowH))

            let tokAttr = NSAttributedString(string: SlashCardBuilder.compactTokens(cat.tokens), attributes: [
                .font: style.figures(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.fg3),
            ])
            let tokW = ceil(tokAttr.lineWidth)
            tokAttr.drawLine(in: CGRect(x: legendX + legendW - shareW - Space.sm - tokW, y: ly, width: tokW, height: rowH))

            let nameX = swatchRect.maxX + Space.sm
            let nameW = max(30, legendX + legendW - shareW - Space.sm - tokW - Space.sm - nameX)
            let nameAttr = NSAttributedString(string: cat.label, attributes: [
                .font: style.font(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.fg2),
            ])
            nameAttr.drawLine(in: CGRect(x: nameX, y: ly, width: nameW, height: rowH))
            ly += rowH
        }
        return max(boxSide, ly - y)
    }

    private func toneColor(_ tone: SlashCardSpec.Tone, style: TranscriptStyle) -> NSColor {
        switch tone {
        case .neutral: style.color(\.fg2)
        case .success: style.color(\.success)
        case .warning: style.color(\.warning)
        case .danger: style.color(\.danger)
        }
    }

    private func chartColor(_ index: Int, style: TranscriptStyle) -> NSColor {
        let roles: [KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable] = [
            \.chart1, \.chart2, \.chart3, \.chart4, \.chart5, \.chart6, \.chart7, \.chart8,
        ]
        return style.color(roles[abs(index) % roles.count])
    }
}

/// SwiftUI view rendering `SlashCardSpec` for Mac offscreen light/dark screenshot acceptance.
struct TranscriptSlashCardPreview: View {
    let spec: SlashCardSpec
    var onDismiss: () -> Void = {}
    var onRetry: () -> Void = {}
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            HStack(spacing: Space.sm) {
                Image(icon: spec.kind.symbol)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                Text(spec.title)
                    .font(RiffetFont.text(RiffetTextSize.sm, weight: .medium))
                    .foregroundStyle(palette.fg)
                Text((spec.command.hasPrefix("/") ? spec.command : "/\(spec.command)"))
                    .font(RiffetFont.mono(RiffetTextSize.x2xs.size))
                    .foregroundStyle(palette.fg3)
                Spacer(minLength: Space.xs)
                if let summary = spec.summary {
                    Text(summary)
                        .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(palette.fg2)
                }
                if spec.canRetry {
                    Button("重试", action: onRetry).buttonStyle(ChipButtonStyle())
                }
                if spec.dismissible {
                    Button(action: onDismiss) {
                        Image(icon: "xmark").font(RiffetFont.footnote)
                    }
                    .buttonStyle(IconButtonStyle(size: RiffetTextSize.xl.size))
                    .tip("关闭")
                    .accessibilityLabel("关闭")
                }
            }
            if spec.loading {
                HStack { Spacer(); Spinner(size: .small); Spacer() }.padding(.vertical, Space.md)
            } else if let error = spec.error {
                Text(error).font(RiffetFont.caption).foregroundStyle(palette.danger)
            } else if let empty = spec.emptyMessage, spec.contextGrid.isEmpty, spec.bars.isEmpty, spec.rows.isEmpty {
                Text(empty).font(RiffetFont.caption).foregroundStyle(palette.fg3)
            } else {
                if !spec.bars.isEmpty {
                    VStack(alignment: .leading, spacing: Space.sm) {
                        ForEach(Array(spec.bars.enumerated()), id: \.offset) { _, bar in
                            VStack(alignment: .leading, spacing: Space.xs) {
                                HStack {
                                    Text(bar.label).font(RiffetFont.caption).foregroundStyle(palette.fg2)
                                    Spacer()
                                    Text([bar.valueText, bar.detail].compactMap { $0 }.joined(separator: " · "))
                                        .font(RiffetFont.caption)
                                        .monospacedDigit()
                                        .foregroundStyle(palette.fg3)
                                }
                                GeometryReader { geo in
                                    ZStack(alignment: .leading) {
                                        Capsule().fill(palette.line)
                                        Capsule().fill(toneColor(bar.tone)).frame(width: geo.size.width * bar.ratio)
                                    }
                                }
                                .frame(height: Space.xs + Space.xxs)
                            }
                        }
                    }
                }
                if !spec.rows.isEmpty {
                    VStack(alignment: .leading, spacing: Space.xs) {
                        ForEach(Array(spec.rows.enumerated()), id: \.offset) { idx, row in
                            if idx > 0 { Rectangle().fill(palette.lineSoft).frame(height: 1) }
                            HStack(spacing: Space.sm) {
                                if let dot = row.dot {
                                    Circle().fill(toneColor(dot)).frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                                }
                                VStack(alignment: .leading, spacing: Space.xxs) {
                                    Text(row.label)
                                        .font(row.mono ? RiffetFont.codeSmall : RiffetFont.caption)
                                        .foregroundStyle(row.value.isEmpty ? palette.fg2 : palette.fg3)
                                    if let sec = row.secondary, !sec.isEmpty {
                                        Text(sec).font(RiffetFont.footnote).foregroundStyle(palette.fg3)
                                    }
                                }
                                Spacer(minLength: Space.sm)
                                if !row.value.isEmpty {
                                    Text(row.value)
                                        .font(row.mono ? RiffetFont.codeSmall : RiffetFont.caption)
                                        .monospacedDigit()
                                        .foregroundStyle(row.tone == .neutral ? palette.fg2 : toneColor(row.tone))
                                }
                            }
                            .padding(.vertical, Space.xxs)
                        }
                    }
                }
                if let note = spec.note {
                    Rectangle().fill(palette.line).frame(height: 1)
                    Text(note).font(RiffetFont.footnote).foregroundStyle(palette.fg3)
                }
            }
        }
        .padding(Space.lg)
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Radius.card, style: .continuous)
                .strokeBorder(palette.line, lineWidth: 1)
        )
    }

    private func toneColor(_ tone: SlashCardSpec.Tone) -> Color {
        switch tone {
        case .neutral: palette.fg2
        case .success: palette.success
        case .warning: palette.warning
        case .danger: palette.danger
        }
    }
}
