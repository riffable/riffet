import Foundation
import SwiftUI

// Concrete native block renderers for `riffet-prose` (`RPRS` v1):
// 14-role syntax-highlighted code blocks with Cursor file citations, smart borderless tables,
// callouts, details disclosures, underline tabs, metric strips, step timelines, word diffs,
// user quote chips, and depth-2 leaf block dispatch. Shared between macOS 15 and iOS 18.

// MARK: - 14-Role Syntax Palette & Code Block View

/// Maps all 14 semantic `ProseSyntaxRole` palette roles (+ punctuation/link) onto the active
/// Riffet code theme harmonized against the UI `Palette`.
enum ProseSyntaxPalette {
    static func roleKeyPath(for role: ProseSyntaxRole) -> (KeyPath<RiffetCodePaletteValues, RiffetRGBA> & Sendable)? {
        switch role {
        case .comment: return \RiffetCodePaletteValues.comment
        case .keyword: return \RiffetCodePaletteValues.keyword
        case .string: return \RiffetCodePaletteValues.string
        case .number: return \RiffetCodePaletteValues.number
        case .constant: return \RiffetCodePaletteValues.constant
        case .declaration: return \RiffetCodePaletteValues.declaration
        case .type: return \RiffetCodePaletteValues.type
        case .property: return \RiffetCodePaletteValues.property
        case .namespace: return \RiffetCodePaletteValues.namespace
        case .tag: return \RiffetCodePaletteValues.tag
        case .attribute: return \RiffetCodePaletteValues.attribute
        case .annotation: return \RiffetCodePaletteValues.annotation
        case .escape: return \RiffetCodePaletteValues.escape
        case .heading: return \RiffetCodePaletteValues.heading
        case .plain, .punctuation, .link: return nil
        }
    }

    static func color(
        for role: ProseSyntaxRole,
        palette: Palette,
        codeTheme: RiffetCodeThemeValues,
        codeRevision: String = "builtin"
    ) -> Color? {
        switch role {
        case .plain: return nil
        case .punctuation: return palette.fg3
        case .link: return palette.accent
        default:
            guard let keyPath = roleKeyPath(for: role) else { return nil }
            #if canImport(AppKit)
            return Color(nsColor: palette.codeNSColor(keyPath, codeTheme: codeTheme, codeRevision: codeRevision))
            #else
            return palette.codeColor(keyPath, codeTheme: codeTheme)
            #endif
        }
    }

    /// Converts Rust UTF-8 `highlightLines` (`ProseHighlightToken.byteLen`) into a styled `AttributedString`.
    static func buildAttributedCode(
        _ code: String,
        highlightLines: [[ProseHighlightToken]],
        bodyFontSize: CGFloat,
        palette: Palette,
        codeTheme: RiffetCodeThemeValues,
        codeRevision: String = "builtin",
        dark: Bool
    ) -> AttributedString {
        guard !highlightLines.isEmpty else {
            var plain = AttributedString(code)
            plain.foregroundColor = palette.fg
            return plain
        }

        var output = AttributedString()
        let rawLines = code.split(separator: "\n", omittingEmptySubsequences: false)
        let commentItalic = (dark ? codeTheme.dark : codeTheme.light).commentItalic
        let italicFont = ProseTypography.monoCodeItalic(bodyFontSize)

        for (lineIndex, lineSlice) in rawLines.enumerated() {
            if lineIndex > 0 { output.append(AttributedString("\n")) }
            guard !lineSlice.isEmpty else { continue }

            let tokens = lineIndex < highlightLines.count ? highlightLines[lineIndex] : []
            if tokens.isEmpty {
                var plain = AttributedString(lineSlice); plain.foregroundColor = palette.fg
                output.append(plain); continue
            }

            let utf8 = lineSlice.utf8
            var cursor = utf8.startIndex
            let end = utf8.endIndex
            var remainingBytes = utf8.count

            for token in tokens {
                let wantBytes = Int(token.byteLen)
                guard wantBytes > 0, remainingBytes > 0, cursor < end else { continue }
                let step = min(wantBytes, remainingBytes)
                var next = utf8.index(cursor, offsetBy: step)
                var consumed = step
                while next < end, (utf8[next] & 0xC0) == 0x80 {
                    next = utf8.index(after: next); consumed += 1
                }
                remainingBytes = max(0, remainingBytes - consumed)

                let segment = String(decoding: utf8[cursor..<next], as: UTF8.self)
                if !segment.isEmpty {
                    var piece = AttributedString(segment)
                    piece.foregroundColor = color(for: token.role, palette: palette, codeTheme: codeTheme, codeRevision: codeRevision) ?? palette.fg
                    if token.italic || (token.role == .comment && commentItalic) { piece.font = italicFont }
                    output.append(piece)
                }
                cursor = next
            }

            if cursor < end {
                let tailText = String(decoding: utf8[cursor..<end], as: UTF8.self)
                if !tailText.isEmpty {
                    var tail = AttributedString(tailText); tail.foregroundColor = palette.fg
                    output.append(tail)
                }
            }
        }
        return output
    }
}

/// Fenced code renderer consuming Rust `highlightLines` (UTF-8 byte boundaries) and Cursor `citePath · Lstart–end` headers.
struct ProseCodeBlockView: View {
    let block: ProseDisplayBlock
    let lang: String
    let code: String
    let citePath: String?
    let citeStart: UInt32
    let citeEnd: UInt32
    let highlightLines: [[ProseHighlightToken]]
    var ctx: ProseRenderContext = ProseRenderContext()

    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale

    private var resolvedCitePath: String? {
        let trimmed = citePath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }

    private var citeHeaderText: String? {
        guard let path = resolvedCitePath else { return nil }
        if citeStart > 0 && citeEnd >= citeStart { return "\(path) · L\(citeStart)–\(citeEnd)" }
        if citeStart > 0 { return "\(path) · L\(citeStart)" }
        return path
    }

    private func attributedCode() -> AttributedString {
        #if canImport(AppKit)
        let selection = DisplayPreferences.shared.codeTheme
        let codeTheme = ThemeStore.shared.resolveCodeTheme(selection: selection)
        let codeRevision = ThemeStore.shared.resolveCodeThemeRevision(selection: selection)
        #else
        let codeTheme = RiffetCodeThemeCatalog.resolve(selection: nil, uiThemeId: palette.values.id)
        let codeRevision = "builtin"
        #endif
        var attr = ProseSyntaxPalette.buildAttributedCode(
            code, highlightLines: highlightLines, bodyFontSize: ctx.bodyFontSize,
            palette: palette, codeTheme: codeTheme, codeRevision: codeRevision, dark: colorScheme == .dark
        )
        if let range = ctx.selectionCoordinator?.blockSelectionRange(for: block) {
            ProseSelectionOverlay.apply(to: &attr, localRange: range, color: palette.accentSoft)
        }
        return attr
    }

    var body: some View {
        let pixelHairline = 1 / max(1, displayScale)
        VStack(alignment: .leading, spacing: ProseSpacing.xs) {
            if let path = resolvedCitePath, let header = citeHeaderText {
                Button {
                    let line = citeStart > 0 ? Int(citeStart) : nil
                    if let onOpenFile = ctx.onOpenFile { onOpenFile(path, line) }
                    else if let url = FileLink.url(path: path, line: line) { ctx.onOpenURL?(url) }
                } label: {
                    HStack(spacing: ProseSpacing.xs) {
                        Text(verbatim: header)
                            .font(ProseTypography.monoCaption(ctx.bodyFontSize, weight: .medium))
                            .foregroundStyle(palette.accent)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: ProseSpacing.xs)
                        if !lang.isEmpty {
                            Text(verbatim: lang).font(ProseTypography.monoCaption2(ctx.bodyFontSize)).foregroundStyle(palette.fg3)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Rectangle().fill(palette.lineSoft).frame(height: pixelHairline)
            } else if !lang.isEmpty {
                Text(verbatim: lang).font(ProseTypography.monoCaption(ctx.bodyFontSize)).foregroundStyle(palette.fg3)
                Rectangle().fill(palette.lineSoft).frame(height: pixelHairline)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                Text(attributedCode())
                    .font(ProseTypography.monoCode(ctx.bodyFontSize))
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
        .padding(ProseSpacing.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: ProseRadius.sm).fill(palette.bgSubtle))
    }
}

// MARK: - Table View (Restrained Paper & Ink)

/// Borderless, no-header-fill table with 1px horizontal row dividers, weighted header rule,
/// faithful Rust IR column widths (`minEmX10` + scanned `isShort`), and horizontal scroll edge fades.
struct ProseTableView: View {
    let columns: [ProseTableColumnSpec]
    let rows: [[ProseTableCell]]
    var ctx: ProseRenderContext = ProseRenderContext()

    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale
    @State private var scrollEdges = ScrollEdges(leading: false, trailing: false)

    private struct ScrollEdges: Equatable { let leading: Bool; let trailing: Bool }

    /// Computes column widths in points directly from Rust IR `minEmX10` (already damped & padded;
    /// no secondary `* 0.65` compression or duplicate horizontal padding) and scans `rows` for
    /// `isShort && minEmX10 == 0` columns using full-width/half-width char units (`> 0x2E7F ? 2 : 1`).
    static func columnWidths(for columns: [ProseTableColumnSpec], rows: [[ProseTableCell]] = [], emSize: CGFloat) -> [CGFloat] {
        let safeEm = Double(max(11, emSize))
        let colCount = columns.count
        let padH = Double(ProseSpacing.sm)
        return columns.enumerated().map { colIndex, spec in
            if spec.minEmX10 > 0 {
                return CGFloat((Double(spec.minEmX10) / 10.0) * safeEm).rounded()
            }
            let hPad: Double = colCount <= 1 ? 0 : ((colIndex == 0 || colIndex + 1 == colCount) ? padH : padH * 2)
            if spec.isShort {
                var maxUnits = 0
                for row in rows where colIndex < row.count {
                    var cellUnits = 0
                    for run in row[colIndex].runs {
                        switch run.payload {
                        case .citation: break
                        case .imageInline: cellUnits += 8
                        case let .lineBreak(hard):
                            if hard { maxUnits = max(maxUnits, cellUnits); cellUnits = 0 } else { cellUnits += 1 }
                        default: cellUnits += ProseWidthHelper.displayCharUnits(run.text)
                        }
                    }
                    maxUnits = max(maxUnits, cellUnits)
                }
                return CGFloat(max(56.0, safeEm * (Double(maxUnits) * 0.58 + 0.8)) + hPad).rounded()
            }
            return CGFloat(max(96.0, safeEm * 7.0) + hPad).rounded()
        }
    }

    private func effectiveColumns(count: Int) -> [ProseTableColumnSpec] {
        if columns.count >= count { return Array(columns.prefix(count)) }
        return columns + Array(repeating: ProseTableColumnSpec(align: .none, isShort: false, minEmX10: 0), count: count - columns.count)
    }

    private func swiftUIAlignment(_ align: ProseTableAlign) -> Alignment {
        switch align { case .none, .left: .leading; case .center: .center; case .right: .trailing }
    }

    private func textAlignment(_ align: ProseTableAlign) -> TextAlignment {
        switch align { case .none, .left: .leading; case .center: .center; case .right: .trailing }
    }

    var body: some View {
        let colCount = max(columns.count, rows.map(\.count).max() ?? 0)
        if !rows.isEmpty, colCount > 0 {
            let specs = effectiveColumns(count: colCount)
            let cellFontSize = max(11, ctx.bodyFontSize - 1)
            let widths = Self.columnWidths(for: specs, rows: rows, emSize: cellFontSize)
            let pixelHairline = 1 / max(1, displayScale)

            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
                        let isHeader = rowIndex == 0
                        HStack(alignment: .top, spacing: 0) {
                            ForEach(0..<colCount, id: \.self) { colIndex in
                                let spec = specs[colIndex]
                                let cell = colIndex < row.count ? row[colIndex] : ProseTableCell(isShort: true, runs: [])
                                let leadingPad: CGFloat = colIndex == 0 ? 0 : ProseSpacing.sm
                                let trailingPad: CGFloat = colIndex + 1 == colCount ? 0 : ProseSpacing.sm
                                ProseInlineRunsView(
                                    runs: cell.runs,
                                    baseFont: ProseTypography.subheadline(ctx.bodyFontSize, weight: isHeader ? .medium : .regular).monospacedDigit(),
                                    inkRole: isHeader ? \.fg2 : \.fg,
                                    ctx: ctx
                                )
                                .multilineTextAlignment(textAlignment(spec.align))
                                .lineLimit(cell.isShort && spec.isShort ? 1 : nil)
                                .frame(maxWidth: .infinity, alignment: swiftUIAlignment(spec.align))
                                .padding(.leading, leadingPad)
                                .padding(.trailing, trailingPad)
                                .frame(width: widths[colIndex], alignment: swiftUIAlignment(spec.align))
                            }
                        }
                        .padding(.vertical, ProseSpacing.sm)

                        if isHeader {
                            Rectangle().fill(palette.lineStrong).frame(height: ProseSpacing.headerRule)
                        } else if rowIndex + 1 < rows.count {
                            Rectangle().fill(palette.lineSoft).frame(height: pixelHairline)
                        }
                    }
                }
            }
            .onScrollGeometryChange(for: ScrollEdges.self) { geo in
                let maxOffset = max(0, geo.contentSize.width - geo.containerSize.width)
                return ScrollEdges(leading: geo.contentOffset.x > 2, trailing: maxOffset > 2 && geo.contentOffset.x < maxOffset - 2)
            } action: { _, next in scrollEdges = next }
            .overlay(alignment: .leading) {
                if scrollEdges.leading {
                    LinearGradient(colors: [palette.bg, palette.bg.opacity(0)], startPoint: .leading, endPoint: .trailing)
                        .frame(width: ProseSpacing.edgeFadeWidth).allowsHitTesting(false)
                }
            }
            .overlay(alignment: .trailing) {
                if scrollEdges.trailing {
                    LinearGradient(colors: [palette.bg.opacity(0), palette.bg], startPoint: .leading, endPoint: .trailing)
                        .frame(width: ProseSpacing.edgeFadeWidth).allowsHitTesting(false)
                }
            }
        }
    }
}

// MARK: - Callout, Details & Tabs Containers

/// Restrained callout: only a 2px left semantic vertical bar and tinted lead label.
struct ProseCalloutView: View {
    let tone: ProseCalloutTone
    let title: String
    let blocks: [ProseDisplayBlock]
    var ctx: ProseRenderContext = ProseRenderContext()
    @Environment(\.palette) private var palette

    private var toneColor: Color {
        switch tone {
        case .note: palette.accent; case .tip: palette.success; case .important: palette.primary
        case .warning: palette.warning; case .caution: palette.danger
        }
    }

    private var toneIcon: String {
        switch tone {
        case .note: "info.circle"; case .tip: "lightbulb"; case .important: "exclamationmark.bubble"
        case .warning: "exclamationmark.triangle"; case .caution: "flame"
        }
    }

    var body: some View {
        let localizedTone = ProseLocalized.calloutTone(tone)
        let englishTone = ProseLocalized.englishCalloutTone(tone)
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let showCustom = !trimmed.isEmpty && trimmed.caseInsensitiveCompare(englishTone) != .orderedSame && trimmed != localizedTone

        HStack(alignment: .top, spacing: ProseSpacing.md) {
            Rectangle().fill(toneColor).frame(width: ProseSpacing.calloutRule)
            VStack(alignment: .leading, spacing: ProseSpacing.xs) {
                HStack(spacing: ProseSpacing.xs) {
                    Image(systemName: toneIcon).font(ProseTypography.footnote(ctx.bodyFontSize, weight: .medium)).foregroundStyle(toneColor)
                    Text(verbatim: localizedTone).font(ProseTypography.subheadline(ctx.bodyFontSize, weight: .semibold)).foregroundStyle(toneColor)
                    if showCustom {
                        Text(verbatim: trimmed).font(ProseTypography.subheadline(ctx.bodyFontSize, weight: .medium)).foregroundStyle(palette.fg)
                    }
                }
                if !blocks.isEmpty {
                    ProseChildBlockListView(blocks: ProseBlockFlattener.flattenLeaves(blocks), ctx: ctx)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, ProseSpacing.xxs)
    }
}

struct ProseDetailsView: View {
    let openDefault: Bool
    let summary: [ProseInlineRun]
    let blocks: [ProseDisplayBlock]
    var ctx: ProseRenderContext

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded: Bool

    init(openDefault: Bool, summary: [ProseInlineRun], blocks: [ProseDisplayBlock], ctx: ProseRenderContext = ProseRenderContext()) {
        self.openDefault = openDefault; self.summary = summary; self.blocks = blocks; self.ctx = ctx
        _isExpanded = State(initialValue: openDefault)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ProseSpacing.sm) {
            Button {
                if reduceMotion { isExpanded.toggle() }
                else { withAnimation(ProseMotion.fast) { isExpanded.toggle() } }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: ProseSpacing.xs) {
                    Image(systemName: "chevron.right")
                        .font(ProseTypography.caption(ctx.bodyFontSize, weight: .semibold))
                        .foregroundStyle(palette.fg3)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    ProseInlineRunsView(
                        runs: summary,
                        baseFont: ProseTypography.subheadline(ctx.bodyFontSize, weight: .medium),
                        inkRole: \.fg,
                        ctx: ctx
                    )
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded, !blocks.isEmpty {
                HStack(alignment: .top, spacing: ProseSpacing.md) {
                    Rectangle().fill(palette.lineSoft).frame(width: ProseSpacing.hairline).padding(.leading, ProseSpacing.xs)
                    ProseChildBlockListView(blocks: ProseBlockFlattener.flattenLeaves(blocks), ctx: ctx)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct ProseTabsView: View {
    let tabs: [ProseTabItem]
    var ctx: ProseRenderContext = ProseRenderContext()

    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedIndex: Int = 0

    var body: some View {
        if !tabs.isEmpty {
            let safeIndex = min(max(0, selectedIndex), tabs.count - 1)
            let pixelHairline = 1 / max(1, displayScale)
            VStack(alignment: .leading, spacing: ProseSpacing.md) {
                VStack(alignment: .leading, spacing: 0) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: ProseSpacing.lg) {
                            ForEach(Array(tabs.enumerated()), id: \.offset) { index, tab in
                                let active = index == safeIndex
                                Button {
                                    if reduceMotion { selectedIndex = index }
                                    else { withAnimation(ProseMotion.standard) { selectedIndex = index } }
                                } label: {
                                    VStack(spacing: ProseSpacing.xs) {
                                        Text(verbatim: tab.label)
                                            .font(ProseTypography.subheadline(ctx.bodyFontSize, weight: active ? .medium : .regular))
                                            .foregroundStyle(active ? palette.fg : palette.fg3)
                                        Rectangle().fill(active ? palette.accent : Color.clear).frame(height: ProseSpacing.tabRule)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    Rectangle().fill(palette.lineSoft).frame(height: pixelHairline)
                }
                ProseChildBlockListView(blocks: ProseBlockFlattener.flattenLeaves(tabs[safeIndex].blocks), ctx: ctx)
            }
        }
    }
}

// MARK: - Metrics, Steps, Code Diff & Quote Chip Views

struct ProseMetricsView: View {
    let title: String
    let items: [ProseMetricItem]
    var bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize()

    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale

    private func deltaColor(for tone: ProseMetricTone) -> Color {
        switch tone {
        case .neutral: palette.fg3; case .accent: palette.accent; case .success: palette.success
        case .warning: palette.warning; case .danger: palette.danger
        }
    }

    var body: some View {
        if !items.isEmpty {
            let pixelHairline = 1 / max(1, displayScale)
            VStack(alignment: .leading, spacing: ProseSpacing.sm) {
                if !title.isEmpty {
                    Text(verbatim: title).font(ProseTypography.caption(bodyFontSize, weight: .medium)).foregroundStyle(palette.fg3)
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                            if index > 0 {
                                Rectangle().fill(palette.lineSoft).frame(width: pixelHairline)
                                    .padding(.vertical, ProseSpacing.xs).padding(.horizontal, ProseSpacing.lg)
                            }
                            VStack(alignment: .leading, spacing: ProseSpacing.xxs) {
                                Text(verbatim: item.label).font(ProseTypography.caption(bodyFontSize)).foregroundStyle(palette.fg3)
                                Text(verbatim: item.value).font(ProseTypography.metricValue(bodyFontSize)).foregroundStyle(palette.fg)
                                if !item.delta.isEmpty {
                                    Text(verbatim: item.delta)
                                        .font(ProseTypography.caption(bodyFontSize, weight: .medium).monospacedDigit())
                                        .foregroundStyle(deltaColor(for: item.tone))
                                }
                            }
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, ProseSpacing.xs)
                }
            }
        }
    }
}

struct ProseStepsView: View {
    let items: [ProseStepItem]
    var ctx: ProseRenderContext = ProseRenderContext()
    @Environment(\.palette) private var palette

    private func iconName(for status: ProseStepStatus) -> String {
        switch status {
        case .done: "checkmark.circle.fill"; case .active: "circle.inset.filled"
        case .pending: "circle"; case .error: "xmark.circle.fill"
        }
    }

    private func iconColor(for status: ProseStepStatus) -> Color {
        switch status {
        case .done: palette.success; case .active: palette.accent
        case .pending: palette.fg4; case .error: palette.danger
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                let isLast = index + 1 == items.count
                HStack(alignment: .top, spacing: ProseSpacing.md) {
                    VStack(spacing: ProseSpacing.xs) {
                        Image(systemName: iconName(for: item.status))
                            .font(ProseTypography.subheadline(ctx.bodyFontSize))
                            .foregroundStyle(iconColor(for: item.status))
                            .frame(width: ProseSpacing.stepGlyphWidth, height: ProseSpacing.stepGlyphWidth)
                        if !isLast {
                            Rectangle().fill(palette.line).frame(width: ProseSpacing.hairline).frame(maxHeight: .infinity)
                        }
                    }
                    .frame(width: ProseSpacing.stepGlyphWidth)

                    VStack(alignment: .leading, spacing: ProseSpacing.xxs) {
                        Text(verbatim: item.title)
                            .font(ProseTypography.subheadline(ctx.bodyFontSize, weight: .medium))
                            .foregroundStyle(palette.fg)
                        if !item.detail.isEmpty {
                            ProseInlineRunsView(
                                runs: item.detail,
                                baseFont: ProseTypography.subheadline(ctx.bodyFontSize),
                                inkRole: \.fg2,
                                ctx: ctx
                            )
                        }
                    }
                    .padding(.bottom, isLast ? 0 : ProseSpacing.md)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// Unified diff renderer consuming Rust IR `wordSpans` for inline word-level highlight emphasis.
struct ProseCodeDiffView: View {
    let path: String; let added: UInt32; let removed: UInt32; let lines: [ProseDiffLine]
    var bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize()

    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale

    private func lineBackground(for kind: ProseDiffLineKind) -> Color {
        switch kind {
        case .add: palette.diffAdd; case .delete: palette.diffDel
        case .hunk: palette.bgSubtle; case .context, .meta: .clear
        }
    }

    private func markerSymbol(for kind: ProseDiffLineKind) -> String {
        switch kind { case .add: "+"; case .delete: "−"; case .hunk: "@@"; case .context, .meta: " " }
    }

    private func markerColor(for kind: ProseDiffLineKind) -> Color {
        switch kind {
        case .add: palette.diffAddMarker; case .delete: palette.diffDelMarker
        case .hunk, .meta: palette.fg3; case .context: palette.fg4
        }
    }

    private func attributedLineText(_ line: ProseDiffLine) -> AttributedString {
        var attr = AttributedString(line.text)
        attr.foregroundColor = (line.kind == .hunk || line.kind == .meta) ? palette.fg3 : palette.fg
        guard !line.wordSpans.isEmpty, line.kind == .add || line.kind == .delete else { return attr }
        let strongFill = line.kind == .add ? palette.diffAddStrong : palette.diffDelStrong
        for span in line.wordSpans where span.end > span.start {
            ProseSelectionOverlay.apply(to: &attr, localRange: NSRange(location: Int(span.start), length: Int(span.end - span.start)), color: strongFill)
        }
        return attr
    }

    var body: some View {
        let pixelHairline = 1 / max(1, displayScale)
        VStack(alignment: .leading, spacing: 0) {
            if !path.isEmpty || added > 0 || removed > 0 {
                HStack(spacing: ProseSpacing.sm) {
                    if !path.isEmpty {
                        Text(verbatim: path).font(ProseTypography.monoCaption(bodyFontSize)).foregroundStyle(palette.fg2)
                            .lineLimit(1).truncationMode(.middle)
                    }
                    Spacer(minLength: ProseSpacing.sm)
                    if added > 0 {
                        Text(verbatim: "+\(added)").font(ProseTypography.caption(bodyFontSize).monospacedDigit()).foregroundStyle(palette.success)
                    }
                    if removed > 0 {
                        Text(verbatim: "−\(removed)").font(ProseTypography.caption(bodyFontSize).monospacedDigit()).foregroundStyle(palette.danger)
                    }
                }
                .padding(.vertical, ProseSpacing.xs)
                Rectangle().fill(palette.line).frame(height: pixelHairline)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        HStack(alignment: .firstTextBaseline, spacing: ProseSpacing.xs) {
                            Text(verbatim: line.oldNo > 0 ? String(line.oldNo) : "")
                                .font(ProseTypography.caption2(bodyFontSize).monospacedDigit()).foregroundStyle(palette.fg4)
                                .frame(width: ProseSpacing.diffGutterWidth, alignment: .trailing)
                            Text(verbatim: line.newNo > 0 ? String(line.newNo) : "")
                                .font(ProseTypography.caption2(bodyFontSize).monospacedDigit()).foregroundStyle(palette.fg4)
                                .frame(width: ProseSpacing.diffGutterWidth, alignment: .trailing)
                            Text(verbatim: markerSymbol(for: line.kind))
                                .font(ProseTypography.monoCode(bodyFontSize)).foregroundStyle(markerColor(for: line.kind))
                                .frame(width: ProseSpacing.diffMarkerWidth, alignment: .center)
                            Text(attributedLineText(line))
                                .font(ProseTypography.monoCode(bodyFontSize)).fixedSize(horizontal: true, vertical: false)
                        }
                        .padding(.vertical, ProseSpacing.xxs).padding(.trailing, ProseSpacing.sm)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(lineBackground(for: line.kind))
                    }
                }
            }
        }
    }
}

/// Compact quoted-context capsule rendered at the top of a user message.
struct ProseQuoteChipView: View {
    let preview: String; let fullText: String; let runs: [ProseInlineRun]
    var ctx: ProseRenderContext = ProseRenderContext()

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    private var canExpand: Bool { !fullText.isEmpty && fullText != preview }

    var body: some View {
        Button {
            guard canExpand else { return }
            if reduceMotion { expanded.toggle() }
            else { withAnimation(ProseMotion.fast) { expanded.toggle() } }
        } label: {
            HStack(alignment: .top, spacing: ProseSpacing.sm) {
                Rectangle().fill(palette.lineStrong).frame(width: ProseSpacing.quoteBarWidth)
                VStack(alignment: .leading, spacing: ProseSpacing.xxs) {
                    if expanded {
                        if !runs.isEmpty {
                            ProseInlineRunsView(runs: runs, baseFont: ProseTypography.footnote(ctx.bodyFontSize), inkRole: \.fg2, ctx: ctx)
                        } else {
                            Text(verbatim: fullText).font(ProseTypography.footnote(ctx.bodyFontSize)).foregroundStyle(palette.fg2)
                        }
                    } else {
                        HStack(spacing: ProseSpacing.xs) {
                            Image(systemName: "quote.opening").font(ProseTypography.caption2(ctx.bodyFontSize)).foregroundStyle(palette.fg3)
                            Text(verbatim: preview.isEmpty ? fullText : preview)
                                .font(ProseTypography.footnote(ctx.bodyFontSize)).foregroundStyle(palette.fg2)
                                .lineLimit(1).truncationMode(.tail)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if canExpand {
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(ProseTypography.caption2(ctx.bodyFontSize)).foregroundStyle(palette.fg3)
                        .padding(.top, ProseSpacing.xxs)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, ProseSpacing.sm).padding(.vertical, ProseSpacing.xs)
            .background(RoundedRectangle(cornerRadius: ProseRadius.sm).fill(palette.bgSubtle))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Depth-2 Concrete Leaf Block Dispatcher

/// Concrete leaf block view (depth 2 terminal node; no recursive container instantiation).
struct ProseLeafBlockView: View {
    let block: ProseDisplayBlock
    var ctx: ProseRenderContext = ProseRenderContext()

    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        let size = ctx.bodyFontSize
        switch block.payload {
        case let .prose(runs):
            ProseInlineRunsView(
                runs: runs,
                baseFont: ProseTypography.body(size),
                inkRole: block.quoteDepth > 0 ? \.fg2 : \.fg,
                ctx: ctx
            )
        case let .heading(level, _, _, runs):
            ProseInlineRunsView(runs: runs, baseFont: ProseTypography.heading(level: level, bodySize: size), ctx: ctx)
        case let .code(lang, _, code, citePath, citeStart, citeEnd, _, highlightLines):
            ProseCodeBlockView(
                block: block, lang: lang, code: code, citePath: citePath,
                citeStart: citeStart, citeEnd: citeEnd, highlightLines: highlightLines, ctx: ctx
            )
        case let .diff(path, added, removed, lines):
            ProseCodeDiffView(path: path, added: added, removed: removed, lines: lines, bodyFontSize: size)
        case let .table(columns, rows):
            ProseTableView(columns: columns, rows: rows, ctx: ctx)
        case let .mathBlock(tex, scene):
            ProseMathBlockView(tex: tex, scene: scene, fontSize: size + 2, onFallbackToServerMath: ctx.onFallbackToServerMath)
        case let .diagram(engine, source):
            VStack(alignment: .leading, spacing: ProseSpacing.xs) {
                Text(verbatim: engine.isEmpty ? ProseLocalized.diagramFallbackTitle : engine)
                    .font(ProseTypography.monoCaption(size)).foregroundStyle(palette.fg3)
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(verbatim: source).font(ProseTypography.monoCode(size)).foregroundStyle(palette.fg2)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .padding(ProseSpacing.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: ProseRadius.sm).fill(palette.bgSubtle))
        case let .image(alt, src, title, _, _):
            VStack(alignment: .leading, spacing: ProseSpacing.xxs) {
                Text(verbatim: alt.isEmpty ? src : alt).font(ProseTypography.caption(size)).foregroundStyle(palette.fg3)
                if !title.isEmpty {
                    Text(verbatim: title).font(ProseTypography.caption2(size)).foregroundStyle(palette.fg4)
                }
            }
        case let .metrics(title, items):
            ProseMetricsView(title: title, items: items, bodyFontSize: size)
        case let .steps(items):
            ProseStepsView(items: items, ctx: ctx)
        case let .artifact(path, title, _, href):
            Button {
                if let onOpenArtifact = ctx.onOpenArtifact { onOpenArtifact(path, href) }
                else if let safe = ProseURLSafety.safeExternalURL(href) { ctx.onOpenURL?(safe) }
                else if !path.isEmpty, let onOpenFile = ctx.onOpenFile { onOpenFile(path, nil) }
                else if !path.isEmpty, let fileURL = FileLink.url(path: path, line: nil) { ctx.onOpenURL?(fileURL) }
            } label: {
                HStack(spacing: ProseSpacing.sm) {
                    Image(systemName: "doc.richtext").font(ProseTypography.subheadline(size)).foregroundStyle(palette.accent)
                    VStack(alignment: .leading, spacing: ProseSpacing.xxs) {
                        Text(verbatim: title.isEmpty ? path : title)
                            .font(ProseTypography.subheadline(size, weight: .medium)).foregroundStyle(palette.fg)
                        if !path.isEmpty, path != title {
                            Text(verbatim: path).font(ProseTypography.monoCaption(size)).foregroundStyle(palette.fg3)
                                .lineLimit(1).truncationMode(.middle)
                        }
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "arrow.up.right").font(ProseTypography.caption(size)).foregroundStyle(palette.fg3)
                }
                .padding(ProseSpacing.sm)
                .background(RoundedRectangle(cornerRadius: ProseRadius.sm).fill(palette.bgSubtle))
            }
            .buttonStyle(.plain)
        case let .quoteChip(preview, fullText, runs):
            ProseQuoteChipView(preview: preview, fullText: fullText, runs: runs, ctx: ctx)
        case .rule:
            Rectangle().fill(palette.line).frame(height: 1 / max(1, displayScale)).padding(.vertical, ProseSpacing.xs)
        case let .footnoteSection(items):
            VStack(alignment: .leading, spacing: ProseSpacing.xs) {
                Rectangle().fill(palette.lineSoft).frame(height: 1 / max(1, displayScale))
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: ProseSpacing.xs) {
                        Text(verbatim: "[\(item.label.isEmpty ? String(item.index) : item.label)]")
                            .font(ProseTypography.caption(size).monospacedDigit()).foregroundStyle(palette.fg3)
                        ProseInlineRunsView(runs: item.runs, baseFont: ProseTypography.caption(size), inkRole: \.fg2, ctx: ctx)
                    }
                }
            }
            .padding(.top, ProseSpacing.xs)
        case .callout, .details, .tabs:
            EmptyView()
        }
    }
}
