import AppKit

/// Attributed text for the transcript, set on the `MarkdownStyle` scale (which the web's `.md`
/// surface mirrors): medium for emphasis, quiet list markers, inline code in the code face.
/// Runs on the layout queue; formulas it has no snapshot for yet are listed in `pending`.
struct TranscriptText {
    let style: TranscriptStyle
    /// Resource tokens the text was built without (formulas still rendering).
    private(set) var pending: Set<String> = []

    init(style: TranscriptStyle) {
        self.style = style
    }

    // MARK: Plain runs

    func plain(_ string: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor, mono: Bool = false, lineHeight: CGFloat? = nil, linkify: Bool = false) -> NSAttributedString {
        let font = mono ? style.mono(size, weight) : style.font(size, weight)
        var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
        let lineSpacing = lineHeight.map { style.lineGap(size: size, lineHeight: $0) }
        if let lineSpacing {
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = lineSpacing
            attributes[.paragraphStyle] = paragraph
        }
        guard linkify else { return NSAttributedString(string: string, attributes: attributes) }
        let pieces = BareURLs.split(string, includeEmails: false)
        let hasLinks = pieces.contains(where: { $0.link != nil })
        let result = NSMutableAttributedString()
        if hasLinks {
            var linkAttributes = attributes
            linkAttributes[.foregroundColor] = style.color(style.link)
            linkAttributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
            linkAttributes[.underlineColor] = style.color(\.lineStrong)
            for piece in pieces {
                if let link = piece.link {
                    var run = linkAttributes
                    run[.link] = link
                    result.append(NSAttributedString(string: piece.text, attributes: run))
                } else {
                    result.append(NSAttributedString(string: piece.text, attributes: attributes))
                }
            }
        } else {
            result.append(NSAttributedString(string: string, attributes: attributes))
        }
        Self.applySoftBreakParagraphStyles(to: result, lineSpacing: lineSpacing)
        return result
    }

    /// Applies per-paragraph wrapping for linkified user messages without altering the underlying
    /// characters (so copy, selection, find highlights, and `@mention` offsets remain exact).
    /// Paragraphs containing a bare URL (≥ 24 chars) or an unspaced ASCII identifier (≥ 28 chars)
    /// switch to character wrapping so long tokens start immediately after preceding prose instead
    /// of pushing to the next line and tearing a large gap.
    private static func applySoftBreakParagraphStyles(to attributed: NSMutableAttributedString, lineSpacing: CGFloat?) {
        let ns = attributed.string as NSString
        guard ns.length > 0 else { return }
        let wordStyle = NSMutableParagraphStyle()
        wordStyle.lineBreakMode = .byWordWrapping
        wordStyle.lineBreakStrategy = .standard
        if let lineSpacing { wordStyle.lineSpacing = lineSpacing }

        let charStyle = NSMutableParagraphStyle()
        charStyle.lineBreakMode = .byCharWrapping
        charStyle.lineBreakStrategy = .standard
        if let lineSpacing { charStyle.lineSpacing = lineSpacing }

        var offset = 0
        while offset < ns.length {
            let range = ns.paragraphRange(for: NSRange(location: offset, length: 0))
            let paragraphText = ns.substring(with: range)
            let needsCharWrap = hasLongLink(in: attributed, range: range) || hasLongUnspacedASCII(in: paragraphText)
            attributed.addAttribute(.paragraphStyle, value: needsCharWrap ? charStyle : wordStyle, range: range)
            offset = NSMaxRange(range)
        }
    }

    private static func hasLongLink(in attributed: NSAttributedString, range: NSRange) -> Bool {
        var found = false
        attributed.enumerateAttribute(.link, in: range, options: []) { value, sub, stop in
            if value != nil, sub.length >= 24 {
                found = true
                stop.pointee = true
            }
        }
        return found
    }

    private static func hasLongUnspacedASCII(in text: String) -> Bool {
        var run = 0
        for scalar in text.unicodeScalars {
            if scalar.value > 0x20 && scalar.value < 0x7F {
                run += 1
                if run >= 28 { return true }
            } else {
                run = 0
            }
        }
        return false
    }

    /// An SF Symbol as a text attachment, centred on the cap height of a [size]pt line.
    func symbol(_ name: String, size: CGFloat, color: NSColor, weight: NSFont.Weight = .regular, plain: String = "") -> NSAttributedString {
        let font = style.font(size)
        guard let image = SymbolCache.image(name, size: style.s(size), weight: weight, color: color) else {
            return NSAttributedString(string: plain)
        }
        let attachment = NSTextAttachment()
        attachment.image = image
        attachment.bounds = CGRect(x: 0, y: (font.capHeight - image.size.height) / 2, width: image.size.width, height: image.size.height)
        let result = NSMutableAttributedString(attachment: attachment)
        result.addAttribute(.riffetPlain, value: plain, range: NSRange(location: 0, length: result.length))
        return result
    }

    // MARK: Markdown prose

    private struct Paragraph {
        let text: NSMutableAttributedString
        let lineGap: CGFloat
        /// Space above it, from the block before.
        let gapBefore: CGFloat
        var firstIndent: CGFloat = 0
        var indent: CGFloat = 0
        var tabs: [NSTextTab] = []
    }

    /// A run of prose blocks as paragraphs of one attributed string. [size] and [lineHeight] let a
    /// surface read at its own scale (a folded reasoning row keeps its 13/20 type when opened);
    /// [color] overrides the muted/answer body colours.
    mutating func prose(_ blocks: [MarkdownBlock], muted: Bool, quoted: Bool, gap: CGFloat, size: CGFloat = MarkdownStyle.bodySize, lineHeight: CGFloat? = nil, color: NSColor? = nil, headings: Bool = false) -> NSAttributedString {
        let lineHeight = lineHeight ?? style.bodyLineHeight
        var paragraphs: [Paragraph] = []
        let body = color ?? (muted || quoted ? style.color(\.fg2) : style.color(\.fg))
        var previous: MarkdownBlock?
        for block in blocks {
            let start = paragraphs.count
            let afterHeading = if case .heading? = previous { true } else { false }
            emit(block, into: &paragraphs, indent: 0, gap: Self.gap(before: block, after: previous, base: gap), afterHeading: afterHeading, body: body, size: size, lineHeight: lineHeight)
            previous = block
            if headings, case let .heading(level, _) = block, start < paragraphs.count {
                let value = paragraphs[start].text
                value.addAttribute(.riffetHeading, value: level, range: NSRange(location: 0, length: value.length))
            }
        }
        let result = NSMutableAttributedString()
        for index in paragraphs.indices {
            let paragraph = paragraphs[index]
            let spec = NSMutableParagraphStyle()
            spec.lineSpacing = paragraph.lineGap
            spec.paragraphSpacing = index + 1 < paragraphs.count ? paragraphs[index + 1].gapBefore : 0
            spec.firstLineHeadIndent = paragraph.firstIndent
            spec.headIndent = paragraph.indent
            spec.tabStops = paragraph.tabs
            let start = result.length
            result.append(paragraph.text)
            if index + 1 < paragraphs.count {
                result.append(NSAttributedString(string: "\n", attributes: [.font: style.font(size)]))
            }
            result.addAttribute(.paragraphStyle, value: spec, range: NSRange(location: start, length: result.length - start))
        }
        return result
    }

    /// The space above [block] in a prose run: a list hugs the sentence that introduces it, and what
    /// follows a heading hugs the heading. [base] is the run's paragraph gap.
    static func gap(before block: MarkdownBlock, after previous: MarkdownBlock?, base: CGFloat) -> CGFloat {
        switch (previous, block) {
        case (.heading?, _): MarkdownStyle.headingGapBelow
        case (.paragraph?, .list): min(base, MarkdownStyle.listLeadGap)
        default: base
        }
    }

    private mutating func emit(_ block: MarkdownBlock, into paragraphs: inout [Paragraph], indent: CGFloat, gap: CGFloat, afterHeading: Bool = false, body: NSColor, size: CGFloat = MarkdownStyle.bodySize, lineHeight: CGFloat? = nil) {
        let lineHeight = lineHeight ?? style.bodyLineHeight
        switch block {
        case let .paragraph(text):
            var paragraph = Paragraph(text: inline(text, size: size, weight: .regular, color: body), lineGap: style.lineGap(size: size, lineHeight: lineHeight), gapBefore: gap)
            paragraph.firstIndent = indent
            paragraph.indent = indent
            paragraphs.append(paragraph)
        case let .heading(level, text):
            let metrics = MarkdownStyle.heading(level)
            // Medium: PingFang's semibold is near black, and size plus the space above already rank a heading.
            let content = inline(text, size: metrics.0, weight: .medium, color: style.color(\.fg))
            // Tightened on top of the kern inline set (the room beside code, full-width punctuation).
            content.enumerateAttribute(.kern, in: NSRange(location: 0, length: content.length)) { value, range, _ in
                content.addAttribute(.kern, value: ((value as? NSNumber)?.doubleValue ?? 0) - 0.07, range: range)
            }
            // The extra room above belongs to a heading that follows something; a heading that
            // follows a heading keeps the gap it was given.
            var paragraph = Paragraph(text: content, lineGap: style.lineGap(size: metrics.0, lineHeight: metrics.1), gapBefore: afterHeading ? gap : gap + MarkdownStyle.headingGapExtra)
            paragraph.firstIndent = indent
            paragraph.indent = indent
            paragraphs.append(paragraph)
        case let .list(ordered, start, items):
            for (index, item) in items.enumerated() {
                list(item, marker: marker(ordered: ordered, number: start + index, checkbox: item.checkbox, size: size, nested: indent > 0), ordered: ordered, into: &paragraphs, indent: indent, gap: index == 0 ? gap : MarkdownStyle.listItemGap, body: body, size: size, lineHeight: lineHeight)
            }
        default:
            break
        }
    }

    /// One list item: the marker in its own column (a bullet centred at 14pt, a number ending at
    /// 18pt), the text at 24pt, and every further line and block hanging at the text.
    private mutating func list(_ item: MarkdownListItem, marker: NSAttributedString, ordered: Bool, into paragraphs: inout [Paragraph], indent: CGFloat, gap: CGFloat, body: NSColor, size: CGFloat = MarkdownStyle.bodySize, lineHeight: CGFloat? = nil) {
        let lineHeight = lineHeight ?? style.bodyLineHeight
        let content = indent + MarkdownStyle.listContent
        let tabs = [
            NSTextTab(textAlignment: ordered ? .right : .center, location: indent + (ordered ? MarkdownStyle.orderedMarkerRight : MarkdownStyle.unorderedMarkerCentre)),
            NSTextTab(textAlignment: .left, location: content),
        ]
        let lead = NSMutableAttributedString(string: "\t", attributes: [.font: style.font(size)])
        lead.append(marker)
        lead.append(NSAttributedString(string: "\t", attributes: [.font: style.font(size)]))
        let first = paragraphs.count
        for (index, block) in item.blocks.enumerated() {
            // A list nested in the item sits as close as the next item would.
            let inner: CGFloat = if case .list = block { MarkdownStyle.listItemGap } else { MarkdownStyle.listBlockGap }
            emit(block, into: &paragraphs, indent: content, gap: index == 0 ? gap : inner, body: body, size: size, lineHeight: lineHeight)
        }
        let opensWithText: Bool
        if first < paragraphs.count, case .list = item.blocks.first { opensWithText = false } else { opensWithText = first < paragraphs.count }
        if opensWithText {
            paragraphs[first].text.insert(lead, at: 0)
            paragraphs[first].firstIndent = indent
            paragraphs[first].tabs = tabs
        } else {
            var paragraph = Paragraph(text: lead, lineGap: style.lineGap(size: size, lineHeight: lineHeight), gapBefore: gap)
            paragraph.firstIndent = indent
            paragraph.indent = content
            paragraph.tabs = tabs
            paragraphs.insert(paragraph, at: first)
        }
    }

    /// A list item's marker. A number is in the body face with even-width figures, so it shares
    /// the text's baseline and a column of numbers lines up; a bullet is a drawn dot centred on the
    /// cap height (a hollow one in a nested list), the same size in every font.
    func marker(ordered: Bool, number: Int, checkbox: Bool?, size: CGFloat = MarkdownStyle.bodySize, nested: Bool = false) -> NSAttributedString {
        if let checked = checkbox {
            return symbol(checked ? "checkmark.square.fill" : "square", size: 13, color: checked ? style.color(style.mark) : style.color(\.fg4), plain: checked ? "[x] " : "[ ] ")
        }
        let font = style.font(size)
        if ordered {
            let feature: [NSFontDescriptor.FeatureKey: Int] = [.typeIdentifier: kNumberSpacingType, .selectorIdentifier: kMonospacedNumbersSelector]
            let digits = NSFont(descriptor: font.fontDescriptor.addingAttributes([.featureSettings: [feature]]), size: font.pointSize) ?? font
            return NSAttributedString(string: "\(number).", attributes: [.font: digits, .foregroundColor: style.color(\.fg3)])
        }
        let side = max(4, (font.pointSize * 0.36 * 2).rounded() / 2)
        let color = style.color(\.fg3)
        let attachment = NSTextAttachment()
        attachment.image = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
            color.set()
            if nested {
                NSBezierPath(ovalIn: rect.insetBy(dx: 0.5, dy: 0.5)).stroke()
            } else {
                NSBezierPath(ovalIn: rect).fill()
            }
            return true
        }
        attachment.bounds = CGRect(x: 0, y: (font.capHeight - side) / 2, width: side, height: side)
        let result = NSMutableAttributedString(attachment: attachment)
        result.addAttributes([.font: font, .riffetPlain: nested ? "◦" : "•"], range: NSRange(location: 0, length: result.length))
        return result
    }

    /// Emphasis at the web's weights, inline code in the code face, links and file mentions, and
    /// formulas as their rendered images.
    mutating func inline(_ text: AttributedString, size: CGFloat, weight: NSFont.Weight, color: NSColor) -> NSMutableAttributedString {
        let result = NSMutableAttributedString()
        // The code face marks inline code, a step smaller and a step lighter than the prose.
        var codeRanges: [NSRange] = []
        for run in text.runs {
            let piece = String(text[run.range].characters)
            if let link = run.link, let tex = MathText.tex(link) {
                result.append(formula(tex, size: size))
                continue
            }
            let intent = run.inlinePresentationIntent ?? []
            let inlineTag = run[MarkdownInlineTagKey.self]
            let strong = intent.contains(.stronglyEmphasized)
            let code = intent.contains(.code)
            var attributes: [NSAttributedString.Key: Any] = [.foregroundColor: color]
            if inlineTag == .sup || inlineTag == .sub {
                let scriptSize = max(9, size * 0.75)
                let font = style.font(scriptSize, strong ? .medium : weight)
                attributes[.font] = intent.contains(.emphasized) ? style.italic(font) : font
                attributes[.baselineOffset] = inlineTag == .sup ? size * 0.35 : -size * 0.18
            } else if code {
                // In the prose's own ink on a faint chip (DECISIONS 2026-12-12); the chip, not a
                // lighter ink, sets it apart.
                attributes[.font] = style.mono(MarkdownStyle.inlineCodeSize * size / MarkdownStyle.bodySize, strong ? .semibold : .regular)
                attributes[.riffetCodeChip] = style.color(\.fg, MarkdownStyle.inlineCodeChip)
            } else {
                // Medium, not semibold: PingFang's semibold turns a bolded sentence into a black bar.
                // Text that is already heavier (headings) keeps its weight.
                let font = style.font(size, strong && weight.rawValue < NSFont.Weight.medium.rawValue ? .medium : weight)
                attributes[.font] = intent.contains(.emphasized) ? style.italic(font) : font
            }
            if intent.contains(.strikethrough) || run.strikethroughStyle != nil {
                attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            }
            if inlineTag == .mention {
                attributes[.foregroundColor] = style.color(style.link)
            } else if let link = run.link {
                attributes[.link] = link
                if link.scheme == FileLink.scheme && code {
                    // A file mention, as the web's `.md-file-mention`: the foreground stays the
                    // caller's (body) colour and a dashed underline is the only affordance, so a
                    // paragraph full of paths reads as prose with references, not as link soup.
                    attributes[.underlineStyle] = NSUnderlineStyle.patternDash.union(.single).rawValue
                    attributes[.underlineColor] = style.color(\.lineStrong)
                } else {
                    attributes[.foregroundColor] = style.color(style.link)
                    attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
                    attributes[.underlineColor] = style.color(\.lineStrong)
                }
            }
            if code { codeRanges.append(NSRange(location: result.length, length: (piece as NSString).length)) }
            result.append(NSAttributedString(string: piece, attributes: attributes))
        }
        spaceCode(in: result, codeRanges, size: size)
        autospace(result, codeRanges, size: size)
        return result
    }

    /// Room for each inline code chip: its padding and a sliver of margin on both sides, as kern on
    /// the character before the code and on the code's last character. Text that already leaves room
    /// gives less: a space, or the blank half of a full-width mark (the right half of ，。」）, the
    /// left half of 「（). Full-width punctuation touching code also gets an explicit zero kern: left
    /// alone, the text system squeezes it to half width (`了：`code`` reads `了:code`). The chip is
    /// drawn by `CodeChipLayoutManager`.
    private func spaceCode(in result: NSMutableAttributedString, _ ranges: [NSRange], size: CGFloat) {
        let characters = result.mutableString
        let room = MarkdownStyle.inlineCodePad + MarkdownStyle.inlineCodeMargin
        let space = style.font(size).advancement(forGlyph: style.font(size).glyph(withName: "space")).width
        func blankRight(_ unit: unichar) -> Bool { "，。、；：！？」』）】》〉”’".utf16.contains(unit) } // i18n-ignore punctuation classes, not text
        func blankLeft(_ unit: unichar) -> Bool { "「『（【《〈“‘".utf16.contains(unit) } // i18n-ignore punctuation classes, not text
        func whitespace(_ unit: unichar) -> Bool { unit == 0x20 || unit == 0xA0 || unit == 0x202F }
        func punctuation(_ unit: unichar) -> Bool { (0x3000...0x303F).contains(unit) || (0xFF00...0xFF60).contains(unit) || (0x2018...0x201D).contains(unit) }
        func hold(_ index: Int) {
            guard punctuation(characters.character(at: index)), result.attribute(.kern, at: index, effectiveRange: nil) == nil else { return }
            result.addAttribute(.kern, value: 0, range: NSRange(location: index, length: 1))
        }
        func add(_ value: CGFloat, at index: Int) {
            guard value > 0 else { return }
            let current = result.attribute(.kern, at: index, effectiveRange: nil) as? CGFloat ?? 0
            result.addAttribute(.kern, value: current + value, range: NSRange(location: index, length: 1))
        }
        for range in ranges where range.length > 0 {
            if range.location > 0 {
                let unit = characters.character(at: range.location - 1)
                hold(range.location - 1)
                add(blankRight(unit) ? 0 : whitespace(unit) ? room - space : room, at: range.location - 1)
            }
            let after = NSMaxRange(range)
            let next = after < characters.length ? characters.character(at: after) : nil
            if next != nil { hold(after) }
            add(next.map { blankLeft($0) ? 0 : whitespace($0) ? room - space : room } ?? room, at: after - 1)
        }
    }

    /// An eighth of the body between a Chinese, Japanese or Korean character and a Latin letter or
    /// digit written against it, as the web's `text-autospace`; a space already there, punctuation
    /// and inline code (which has its chip) get nothing.
    private func autospace(_ result: NSMutableAttributedString, _ codeRanges: [NSRange], size: CGFloat) {
        let characters = result.mutableString
        guard characters.length > 1 else { return }
        func ideograph(_ unit: unichar) -> Bool {
            (0x3040...0x30FF).contains(unit) || (0x3400...0x4DBF).contains(unit) || (0x4E00...0x9FFF).contains(unit)
                || (0xAC00...0xD7AF).contains(unit) || (0xF900...0xFAFF).contains(unit)
        }
        func latin(_ unit: unichar) -> Bool { (0x30...0x39).contains(unit) || (0x41...0x5A).contains(unit) || (0x61...0x7A).contains(unit) }
        func code(_ index: Int) -> Bool { codeRanges.contains { NSLocationInRange(index, $0) } }
        let gap = style.s(size) / 8
        for index in 0..<(characters.length - 1) {
            let a = characters.character(at: index), b = characters.character(at: index + 1)
            guard (ideograph(a) && latin(b)) || (latin(a) && ideograph(b)), !code(index), !code(index + 1) else { continue }
            guard result.attribute(.attachment, at: index, effectiveRange: nil) == nil else { continue }
            let current = result.attribute(.kern, at: index, effectiveRange: nil) as? CGFloat ?? 0
            result.addAttribute(.kern, value: current + gap, range: NSRange(location: index, length: 1))
        }
    }

    private mutating func formula(_ tex: String, size: CGFloat) -> NSAttributedString {
        let request = MathRequest(tex: tex, theme: style.palette.values.id, dark: style.dark, display: false, scale: style.scale, color: style.hex(\.fg))
        if let rendered = MathImages.image(request) {
            let attachment = NSTextAttachment()
            attachment.image = rendered.image
            attachment.bounds = CGRect(x: 0, y: -rendered.descent, width: rendered.image.size.width, height: rendered.image.size.height)
            let result = NSMutableAttributedString(attachment: attachment)
            result.addAttribute(.riffetPlain, value: "$\(tex)$", range: NSRange(location: 0, length: result.length))
            return result
        }
        pending.insert(MathImages.token(request))
        // Rendered before (another colour, size or launch): hold its room, so the line does not reflow
        // when the snapshot lands.
        if let known = MathImages.size(request), !MathImages.isFailed(request) {
            let attachment = NSTextAttachment()
            attachment.image = NSImage(size: known.size, flipped: false) { _ in true }
            attachment.bounds = CGRect(x: 0, y: -known.descent, width: known.size.width, height: known.size.height)
            let result = NSMutableAttributedString(attachment: attachment)
            result.addAttribute(.riffetPlain, value: "$\(tex)$", range: NSRange(location: 0, length: result.length))
            return result
        }
        return NSAttributedString(string: tex, attributes: [.font: style.mono(size - 1.5), .foregroundColor: style.color(\.fg3)])
    }

    /// A table cell or a heading outside a prose run: one paragraph of inline Markdown.
    mutating func cell(_ text: AttributedString, size: CGFloat, lineHeight: CGFloat, weight: NSFont.Weight, color: NSColor, alignment: NSTextAlignment = .left) -> NSAttributedString {
        let result = inline(text, size: size, weight: weight, color: color)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = style.lineGap(size: size, lineHeight: lineHeight)
        paragraph.alignment = alignment
        result.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: result.length))
        return result
    }

    /// Measure cells and separators together so row selection and drawing share the same geometry.
    mutating func table(header: [AttributedString], rows: [[AttributedString]], alignments: [MarkdownTableAlignment], width: CGFloat) -> TableSpec? {
        let columns = max(header.count, rows.map(\.count).max() ?? 0)
        guard columns > 0 else { return nil }
        let maxText: CGFloat = 336
        func nsAlignment(_ column: Int) -> NSTextAlignment {
            guard column < alignments.count else { return .left }
            switch alignments[column] {
            case .center: return .center
            case .right: return .right
            case .left: return .left
            }
        }
        func attributed(_ value: AttributedString?, header: Bool, alignment: NSTextAlignment) -> NSAttributedString {
            cell(value ?? AttributedString(""), size: 13, lineHeight: 20, weight: header ? .medium : .regular, color: header ? style.color(\.fg2) : style.color(\.fg), alignment: alignment)
        }
        func naturalLayout(_ value: AttributedString?, header: Bool, alignment: NSTextAlignment) -> TextLayout {
            let attr = attributed(value, header: header, alignment: alignment)
            let natural = TextLayout(attr, width: maxText, wraps: false)
            return natural.size.width <= maxText ? natural : TextLayout(attr, width: maxText)
        }
        var headerCells = (0..<columns).map { naturalLayout($0 < header.count ? header[$0] : nil, header: true, alignment: nsAlignment($0)) }
        var bodyCells = rows.map { row in (0..<columns).map { naturalLayout($0 < row.count ? row[$0] : nil, header: false, alignment: nsAlignment($0)) } }
        var widths = headerCells.map { $0.size.width }
        for row in bodyCells {
            for (index, layout) in row.enumerated() { widths[index] = max(widths[index], layout.size.width) }
        }
        widths = widths.map { ceil(min(maxText, max(Space.lg, $0))) }
        // Give wrapped columns the available room before increasing the height of every row.
        let available = width - CGFloat(columns - 1) * TableSpec.gap
        let spare = max(0, available - widths.reduce(0, +))
        let wide = widths.indices.filter { widths[$0] >= maxText }
        for column in wide { widths[column] += floor(spare / CGFloat(wide.count)) }
        for column in 0..<columns {
            let align = nsAlignment(column)
            guard align != .left || widths[column] > maxText else { continue }
            let cellWidth = widths[column]
            headerCells[column] = TextLayout(attributed(column < header.count ? header[column] : nil, header: true, alignment: align), width: cellWidth)
            for rowIndex in rows.indices {
                bodyCells[rowIndex][column] = TextLayout(attributed(column < rows[rowIndex].count ? rows[rowIndex][column] : nil, header: false, alignment: align), width: cellWidth)
            }
        }
        // GFM key/value tables use a syntactic header with no labels.
        if !rows.isEmpty, header.allSatisfy({ $0.characters.allSatisfy(\.isWhitespace) }) { headerCells = [] }
        let displayed = headerCells.isEmpty ? bodyCells : [headerCells] + bodyCells
        let heights = displayed.map { ($0.map(\.size.height).max() ?? 0) + 2 * Space.sm }
        return TableSpec(header: headerCells, rows: bodyCells, columns: widths, rowHeights: heights)
    }

    // MARK: Code

    /// Source text in the code face, coloured by [runs] when the highlighter has them.
    func code(_ text: String, runs: [CodeHighlighter.Run]?, size: CGFloat = MarkdownStyle.codeSize, prefix: String? = nil) -> NSAttributedString {
        let font = style.mono(size)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 3
        let base: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: style.color(\.fg), .paragraphStyle: paragraph]
        let result = NSMutableAttributedString()
        if let prefix { result.append(NSAttributedString(string: prefix, attributes: base.merging([.foregroundColor: style.color(\.fg3)]) { $1 })) }
        guard let runs else {
            result.append(NSAttributedString(string: text, attributes: base))
            return result
        }
        let italic = style.italic(font)
        let commentItalic = (style.dark ? style.codeTheme.dark : style.codeTheme.light).commentItalic
        for run in runs {
            var attributes = base
            if let token = run.token {
                attributes[.foregroundColor] = color(token)
                if token == .comment && commentItalic { attributes[.font] = italic }
            }
            result.append(NSAttributedString(string: run.text, attributes: attributes))
        }
        return result
    }

    private func color(_ token: CodeHighlighter.Token) -> NSColor {
        switch token {
        case .comment: style.codeColor(\.comment)
        case .punctuation: style.color(\.fg3)
        case .keyword: style.codeColor(\.keyword)
        case .string: style.codeColor(\.string)
        case .number: style.codeColor(\.number)
        case .constant: style.codeColor(\.constant)
        case .declaration: style.codeColor(\.declaration)
        case .type: style.codeColor(\.type)
        case .property: style.codeColor(\.property)
        case .namespace: style.codeColor(\.namespace)
        case .tag: style.codeColor(\.tag)
        case .attribute: style.codeColor(\.attribute)
        case .annotation: style.codeColor(\.annotation)
        case .escape: style.codeColor(\.escape)
        case .heading: style.codeColor(\.heading)
        }
    }
}
