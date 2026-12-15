import Foundation
import SwiftUI

// Restrained paper-and-ink native rich views for `riffet-prose` (`RPRS` v1).
// Shared between macOS 15 and iOS 18 with flat `ForEach` rendering (static generic depth <= 2)
// so iOS pages stay strictly within stack-depth and frame-size budgets.
// Concrete block renderers live in `ProseRichBlocks.swift`.

// MARK: - Shared Layout, Typography, Localization & Render Context

enum ProseSpacing {
    #if canImport(AppKit)
    static let xxs: CGFloat = Space.xxs; static let xs: CGFloat = Space.xs; static let sm: CGFloat = Space.sm
    static let md: CGFloat = Space.md; static let lg: CGFloat = Space.lg; static let xl: CGFloat = Space.xl
    #else
    static let xxs: CGFloat = 2; static let xs: CGFloat = 4; static let sm: CGFloat = 8
    static let md: CGFloat = 12; static let lg: CGFloat = 16; static let xl: CGFloat = 24
    #endif

    static let hairline: CGFloat = 1; static let headerRule: CGFloat = 1.5; static let calloutRule: CGFloat = 2
    static let tabRule: CGFloat = 2; static let edgeFadeWidth: CGFloat = 20; static let stepGlyphWidth: CGFloat = 16
    static let diffGutterWidth: CGFloat = 34; static let diffMarkerWidth: CGFloat = 14
    static let kbdRimHeight: CGFloat = 1.5; static let kbdHorizontalPad: CGFloat = 6; static let kbdVerticalPad: CGFloat = 2
    static let pillHorizontalPad: CGFloat = 5; static let pillVerticalPad: CGFloat = 1
    static let quoteBarWidth: CGFloat = 2; static let listIndentStep: CGFloat = 18; static let listMarkerWidth: CGFloat = 20
}

enum ProseRadius {
    #if canImport(AppKit)
    static let xs: CGFloat = Space.xs; static let sm: CGFloat = Radius.control
    static let md: CGFloat = Radius.container; static let lg: CGFloat = Radius.card
    #else
    static let xs: CGFloat = 4; static let sm: CGFloat = RiffetMetrics.selectionRadius
    static let md: CGFloat = RiffetMetrics.rowRadius; static let lg: CGFloat = RiffetMetrics.controlRadius
    #endif
}

enum ProseMotion {
    #if canImport(AppKit)
    static let fast: Animation = Motion.fast
    static let standard: Animation = Motion.standard
    #else
    static let fast: Animation = .snappy
    static let standard: Animation = .snappy
    #endif
}

/// Shared callbacks and body scale threaded through prose views without inflating view struct sizes.
struct ProseRenderContext {
    var bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize()
    var selectionCoordinator: DocumentSelectionCoordinator? = nil
    var onOpenURL: ((URL) -> Void)? = nil
    var onOpenFile: ((String, Int?) -> Void)? = nil
    var onOpenArtifact: ((String, String) -> Void)? = nil
    var onFallbackToServerMath: ((String) -> Void)? = nil
}

/// Explicit point-value type scale anchored to `bodyFontSize` (15pt macOS / 16pt iOS),
/// avoiding ambiguous system `.caption`/`.subheadline` presets across platforms.
enum ProseTypography {
    static func body(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(11, bodySize); return Font.system(size: size, weight: weight)
    }
    static func subheadline(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(11, bodySize - 1); return Font.system(size: size, weight: weight)
    }
    static func footnote(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(10, bodySize - 2); return Font.system(size: size, weight: weight)
    }
    static func caption(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(10, bodySize - 3); return Font.system(size: size, weight: weight)
    }
    static func caption2(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(9, bodySize - 4); return Font.system(size: size, weight: weight)
    }
    static func script(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(9, (bodySize * 0.75).rounded()); return Font.system(size: size, weight: weight)
    }
    static func metricValue(_ bodySize: CGFloat) -> Font {
        let size = max(16, bodySize + 5); return Font.system(size: size, weight: .semibold).monospacedDigit()
    }
    static func heading(level: UInt8, bodySize: CGFloat) -> Font {
        let delta: CGFloat = switch level { case 1: 6; case 2: 3; case 3: 1; default: 0 }
        let size = max(12, bodySize + delta); return Font.system(size: size, weight: .medium)
    }
    static func monoBody(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(11, bodySize - 1); return Font.system(size: size, weight: weight, design: .monospaced)
    }
    static func monoCode(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(10, bodySize - 2); return Font.system(size: size, weight: weight, design: .monospaced)
    }
    static func monoCodeItalic(_ bodySize: CGFloat) -> Font { monoCode(bodySize).italic() }
    static func monoCaption(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(10, bodySize - 3); return Font.system(size: size, weight: weight, design: .monospaced)
    }
    static func monoCaption2(_ bodySize: CGFloat, weight: Font.Weight = .regular) -> Font {
        let size = max(9, bodySize - 4); return Font.system(size: size, weight: weight, design: .monospaced)
    }
}

enum ProseLocalized {
    static func calloutTone(_ tone: ProseCalloutTone) -> String {
        #if canImport(UIKit)
        switch tone {
        case .note: String(localized: "注", bundle: .riffet)
        case .tip: String(localized: "提示", bundle: .riffet)
        case .important: String(localized: "重要", bundle: .riffet)
        case .warning: String(localized: "警告", bundle: .riffet)
        case .caution: String(localized: "注意", bundle: .riffet)
        }
        #else
        switch tone {
        case .note: String(localized: "注")
        case .tip: String(localized: "提示")
        case .important: String(localized: "重要")
        case .warning: String(localized: "警告")
        case .caution: String(localized: "注意")
        }
        #endif
    }

    static func englishCalloutTone(_ tone: ProseCalloutTone) -> String {
        switch tone {
        case .note: "Note"; case .tip: "Tip"; case .important: "Important"
        case .warning: "Warning"; case .caution: "Caution"
        }
    }

    static var diagramFallbackTitle: String {
        #if canImport(UIKit)
        String(localized: "图表", bundle: .riffet)
        #else
        String(localized: "图表")
        #endif
    }
}

// MARK: - URL Allowlist, Artifact Routing & Selection Overlay

/// Strict external URL protocol allowlist: permits only `http`, `https`, `mailto`, and `tel`
/// (lowercased scheme), blocking `javascript:`, `file:`, `intent:`, `smb:`, `riffet:`, `data:`, etc.
enum ProseURLSafety {
    private static let allowedSchemes: Set<String> = ["http", "https", "mailto", "tel"]

    static func safeExternalURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        for scalar in trimmed.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F { return nil }
        }
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              allowedSchemes.contains(scheme) else { return nil }
        switch scheme {
        case "http", "https":
            guard let host = url.host, !host.isEmpty else { return nil }
        case "mailto", "tel":
            guard trimmed.count > scheme.count + 1 else { return nil }
        default:
            return nil
        }
        return url
    }
}

/// Internal URL encoding for `.artifact` inline links routed through `OpenURLAction`.
enum ProseArtifactLink {
    static let scheme = "riffet-artifact"

    static func url(path: String, href: String) -> URL? {
        var components = URLComponents()
        components.scheme = scheme
        components.host = "open"
        var items: [URLQueryItem] = []
        if !path.isEmpty { items.append(URLQueryItem(name: "path", value: path)) }
        if !href.isEmpty { items.append(URLQueryItem(name: "href", value: href)) }
        guard !items.isEmpty else { return nil }
        components.queryItems = items
        return components.url
    }

    static func parse(_ url: URL) -> (path: String, href: String)? {
        guard url.scheme == scheme,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        let path = items.first(where: { $0.name == "path" })?.value ?? ""
        let href = items.first(where: { $0.name == "href" })?.value ?? ""
        guard !path.isEmpty || !href.isEmpty else { return nil }
        return (path, href)
    }
}

/// Projects UTF-16 `NSRange` overlays onto multi-piece `AttributedString` values safely across CJK & emoji.
enum ProseSelectionOverlay {
    static func apply(to attr: inout AttributedString, localRange: NSRange, color: Color) {
        let startUTF16 = max(0, localRange.location)
        let endUTF16 = max(startUTF16, localRange.location + localRange.length)
        guard startUTF16 < endUTF16 else { return }

        let scalars = attr.unicodeScalars
        var utf16Pos = 0
        var aStart: AttributedString.Index?
        var aEnd: AttributedString.Index?
        var idx = scalars.startIndex
        while idx < scalars.endIndex {
            if aStart == nil, utf16Pos >= startUTF16 { aStart = idx }
            let nextPos = utf16Pos + scalars[idx].utf16.count
            idx = scalars.index(after: idx)
            utf16Pos = nextPos
            if utf16Pos >= endUTF16 { aEnd = idx; break }
        }
        if let s = aStart {
            let e = aEnd ?? scalars.endIndex
            if s < e { attr[s..<e].backgroundColor = color }
        }
    }
}

// MARK: - Width & Outline Helpers

/// Separates comfortable prose measure (~68ch, scaled with body font size) from wide/full blocks.
enum ProseWidthHelper {
    static let targetProseCharacters: CGFloat = 68
    static let averageCharWidthInEm: CGFloat = 0.58

    static func defaultBodyFontSize() -> CGFloat {
        #if canImport(AppKit)
        return 15
        #else
        return 16
        #endif
    }

    static func proseMeasure(fontSize: CGFloat = defaultBodyFontSize()) -> CGFloat {
        (max(11, fontSize) * targetProseCharacters * averageCharWidthInEm).rounded()
    }

    static func maxWidth(for widthClass: ProseWidthClass, fontSize: CGFloat = defaultBodyFontSize(), containerWidth: CGFloat) -> CGFloat {
        widthClass == .prose ? min(containerWidth, proseMeasure(fontSize: fontSize)) : containerWidth
    }

    static func frameMaxWidth(for widthClass: ProseWidthClass, fontSize: CGFloat = defaultBodyFontSize()) -> CGFloat {
        widthClass == .prose ? proseMeasure(fontSize: fontSize) : .infinity
    }

    /// Counts display width units matching Rust `crates/riffet-prose/src/parser.rs` (`> 0x2E7F ? 2 : 1`).
    static func displayCharUnits(_ text: String) -> Int {
        var units = 0
        for scalar in text.unicodeScalars { units += scalar.value > 0x2E7F ? 2 : 1 }
        return units
    }
}

/// One chapter item extracted from `ProseDocument.headings` for macOS/iOS answer TOCs.
struct ProseOutlineItem: Identifiable, Hashable, Sendable {
    let id: String; let level: Int; let indentDepth: Int; let ordinal: UInt32
    let blockId: UInt64; let visUtf16: UInt32; let srcUtf16: UInt32
    let title: String; let slug: String
}

/// Consumes `ProseDocument.headings` directly to power long-answer chapter navigation on iOS & macOS.
enum ProseOutlineExtractor {
    static func extract(from document: ProseDocument, minHeadings: Int = 1) -> [ProseOutlineItem] {
        guard document.headings.count >= max(1, minHeadings) else { return [] }
        let clamped = document.headings.map { max(1, min(6, Int($0.level))) }
        let baseLevel = clamped.min() ?? 1
        return zip(document.headings, clamped).map { e, level in
            ProseOutlineItem(
                id: e.id, level: level, indentDepth: max(0, level - baseLevel), ordinal: e.ordinal,
                blockId: e.blockId, visUtf16: e.visUtf16, srcUtf16: e.srcUtf16, title: e.title, slug: e.slug
            )
        }
    }

    static func shouldShowOutline(for document: ProseDocument, threshold: Int = 3) -> Bool {
        document.headings.count >= threshold
    }

    static func activeItem(in items: [ProseOutlineItem], atVisUtf16 offset: UInt32) -> ProseOutlineItem? {
        var current: ProseOutlineItem?
        for item in items {
            if item.visUtf16 <= offset { current = item } else { break }
        }
        return current ?? items.first
    }
}

// MARK: - Standalone Inline Capsules & Single-Flow Inline Runs

/// Physical keycap capsule for standalone `<kbd>` display.
struct ProseKbdCapsule: View {
    let label: String
    var bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize()
    @Environment(\.palette) private var palette

    var body: some View {
        Text(verbatim: label)
            .font(ProseTypography.monoCaption(bodyFontSize))
            .foregroundStyle(palette.fg)
            .padding(.horizontal, ProseSpacing.kbdHorizontalPad)
            .padding(.vertical, ProseSpacing.kbdVerticalPad)
            .background(
                ZStack {
                    RoundedRectangle(cornerRadius: ProseRadius.xs).fill(palette.lineStrong).offset(y: ProseSpacing.kbdRimHeight)
                    RoundedRectangle(cornerRadius: ProseRadius.xs).fill(palette.bgSubtle)
                        .overlay(RoundedRectangle(cornerRadius: ProseRadius.xs).strokeBorder(palette.line, lineWidth: ProseSpacing.hairline))
                }
            )
            .accessibilityLabel(Text(verbatim: label))
    }
}

/// Superscript-style source citation capsule with safe external URL popover.
struct ProseCitationPill: View {
    let id: String
    let label: String
    let url: String
    var bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize()
    var onOpenURL: ((URL) -> Void)?

    @Environment(\.palette) private var palette
    @State private var showPopover = false

    private var displayLabel: String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? id : trimmed
    }

    var body: some View {
        let safeTarget = ProseURLSafety.safeExternalURL(url)
        Button { showPopover.toggle() } label: {
            Text(verbatim: displayLabel)
                .font(ProseTypography.caption2(bodyFontSize, weight: .medium).monospacedDigit())
                .foregroundStyle(palette.accent)
                .padding(.horizontal, ProseSpacing.pillHorizontalPad)
                .padding(.vertical, ProseSpacing.pillVerticalPad)
                .background(Capsule(style: .continuous).fill(palette.accentSoft))
        }
        .buttonStyle(.plain)
        .offset(y: -ProseSpacing.xxs)
        .popover(isPresented: $showPopover) {
            VStack(alignment: .leading, spacing: ProseSpacing.xs) {
                Text(verbatim: displayLabel)
                    .font(ProseTypography.subheadline(bodyFontSize, weight: .medium))
                    .foregroundStyle(palette.fg)
                if !url.isEmpty {
                    Text(verbatim: url).font(ProseTypography.monoCaption(bodyFontSize)).foregroundStyle(palette.fg3).lineLimit(3)
                } else if !id.isEmpty {
                    Text(verbatim: id).font(ProseTypography.monoCaption(bodyFontSize)).foregroundStyle(palette.fg3)
                }
                if let target = safeTarget {
                    Button {
                        showPopover = false
                        if let verified = ProseURLSafety.safeExternalURL(target.absoluteString) {
                            onOpenURL?(verified)
                        }
                    } label: {
                        HStack(spacing: ProseSpacing.xs) {
                            Image(systemName: "arrow.up.right").font(ProseTypography.caption(bodyFontSize))
                            Text(verbatim: target.host() ?? target.absoluteString)
                                .font(ProseTypography.caption(bodyFontSize, weight: .medium))
                                .lineLimit(1)
                        }
                        .foregroundStyle(palette.accent)
                        .padding(.top, ProseSpacing.xxs)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(ProseSpacing.md)
            .frame(minWidth: 180, maxWidth: 320, alignment: .leading)
        }
    }
}

/// Renders `[ProseInlineRun]` as one continuous flowing `Text` paragraph — including inline math
/// bitmaps (`MathSceneRenderer.renderImage` + `.baselineOffset`), `<kbd>` chips, citation badges,
/// strict `ProseLinkKind` dispatch, and `DocumentSelectionCoordinator` highlight tinting.
struct ProseInlineRunsView: View {
    let runs: [ProseInlineRun]
    var baseFont: Font? = nil
    var baseColor: Color? = nil
    var inkRole: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable = \.fg
    var ctx: ProseRenderContext = ProseRenderContext()

    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale
    @State private var reportedMathFallbacks: Set<String> = []

    init(
        runs: [ProseInlineRun],
        baseFont: Font? = nil,
        baseColor: Color? = nil,
        inkRole: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable = \.fg,
        ctx: ProseRenderContext
    ) {
        self.runs = runs; self.baseFont = baseFont; self.baseColor = baseColor
        self.inkRole = inkRole; self.ctx = ctx
    }

    init(
        runs: [ProseInlineRun],
        baseFont: Font? = nil,
        baseColor: Color? = nil,
        inkRole: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable = \.fg,
        bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize(),
        selectionCoordinator: DocumentSelectionCoordinator? = nil,
        onOpenURL: ((URL) -> Void)? = nil,
        onOpenFile: ((String, Int?) -> Void)? = nil,
        onOpenArtifact: ((String, String) -> Void)? = nil,
        onFallbackToServerMath: ((String) -> Void)? = nil
    ) {
        self.runs = runs; self.baseFont = baseFont; self.baseColor = baseColor; self.inkRole = inkRole
        self.ctx = ProseRenderContext(
            bodyFontSize: bodyFontSize, selectionCoordinator: selectionCoordinator,
            onOpenURL: onOpenURL, onOpenFile: onOpenFile,
            onOpenArtifact: onOpenArtifact, onFallbackToServerMath: onFallbackToServerMath
        )
    }

    private var resolvedBaseColor: Color { baseColor ?? palette[dynamicMember: inkRole] }
    private var inkRGBA: RiffetRGBA { (colorScheme == .dark ? palette.values.dark : palette.values.light)[keyPath: inkRole] }

    private var unsupportedMathTexs: [String] {
        runs.compactMap { run in
            guard case let .mathInline(tex, scene) = run.payload, !tex.isEmpty else { return nil }
            let active = scene ?? ProseEngine.shared.mathLayout(tex, displayMode: false)
            return active?.supported == true ? nil : tex
        }
    }

    var body: some View {
        buildFlowText()
            .font(baseFont ?? ProseTypography.body(ctx.bodyFontSize))
            .lineSpacing(max(2, (ctx.bodyFontSize * 0.42).rounded()))
            .foregroundStyle(resolvedBaseColor)
            .environment(\.openURL, OpenURLAction(handler: handleOpenURL))
            .task(id: unsupportedMathTexs) {
                for tex in unsupportedMathTexs where !reportedMathFallbacks.contains(tex) {
                    reportedMathFallbacks.insert(tex)
                    ctx.onFallbackToServerMath?(tex)
                }
            }
    }

    private func handleOpenURL(_ url: URL) -> OpenURLAction.Result {
        if let file = FileLink.parse(url) {
            if let onOpenFile = ctx.onOpenFile { onOpenFile(file.path, file.line); return .handled }
            if let onOpenURL = ctx.onOpenURL { onOpenURL(url); return .handled }
            return .discarded
        }
        if let artifact = ProseArtifactLink.parse(url) {
            if let onOpenArtifact = ctx.onOpenArtifact { onOpenArtifact(artifact.path, artifact.href); return .handled }
            if let safe = ProseURLSafety.safeExternalURL(artifact.href) {
                if let onOpenURL = ctx.onOpenURL { onOpenURL(safe); return .handled }
                return .systemAction(safe)
            }
            return .discarded
        }
        if let safe = ProseURLSafety.safeExternalURL(url.absoluteString) {
            if let onOpenURL = ctx.onOpenURL { onOpenURL(safe); return .handled }
            return .systemAction(safe)
        }
        return .discarded
    }

    private func buildFlowText() -> Text {
        var combined: Text? = nil
        var buffer = AttributedString()
        let defaultInk = resolvedBaseColor
        let currentInkRGBA = inkRGBA
        let inkCGColor = MathSceneRenderer.srgbCGColor(currentInkRGBA)

        func flushBuffer() {
            guard !buffer.characters.isEmpty else { return }
            let chunk = Text(buffer)
            combined = combined == nil ? chunk : (combined! + chunk)
            buffer = AttributedString()
        }

        for run in runs {
            if case let .mathInline(tex, scene) = run.payload {
                let activeScene = scene ?? ProseEngine.shared.mathLayout(tex, displayMode: false)
                let key = "\(tex)|\(ctx.bodyFontSize)|\(displayScale)|\(currentInkRGBA.hex)|\(ProseMathDefaults.inlinePadding)"
                if let activeScene, activeScene.supported,
                   let rendered = MathSceneRenderer.renderImage(
                       activeScene, fontSize: ctx.bodyFontSize, scale: displayScale,
                       color: inkCGColor, padding: ProseMathDefaults.inlinePadding, cacheKey: key
                   ) {
                    flushBuffer()
                    let imgText = Text(MathSceneRenderer.swiftUIImage(rendered.image)).baselineOffset(rendered.bounds.origin.y)
                    combined = combined == nil ? imgText : (combined! + imgText)
                    continue
                }
            }
            if let piece = buildAttributedPiece(for: run, defaultInk: defaultInk) {
                buffer.append(piece)
            }
        }
        flushBuffer()
        return combined ?? Text(verbatim: "")
    }

    private func buildAttributedPiece(for run: ProseInlineRun, defaultInk: Color) -> AttributedString? {
        let text = displayText(for: run)
        guard !text.isEmpty else { return nil }

        var piece = AttributedString(text)
        piece.foregroundColor = defaultInk

        var intent: InlinePresentationIntent = []
        if run.style.contains(.strong) { intent.insert(.stronglyEmphasized) }
        if run.style.contains(.emphasis) { intent.insert(.emphasized) }
        if run.style.contains(.strikethrough) { piece.strikethroughStyle = .single }

        applyPayloadStyle(run.payload, to: &piece, intent: &intent, defaultInk: defaultInk)
        if !intent.isEmpty { piece.inlinePresentationIntent = intent }
        if let localRange = ctx.selectionCoordinator?.runSelectionRange(for: run) {
            ProseSelectionOverlay.apply(to: &piece, localRange: localRange, color: palette.accentSoft)
        }
        return piece
    }

    private func displayText(for run: ProseInlineRun) -> String {
        switch run.payload {
        case let .lineBreak(hard): return hard ? "\n" : " "
        case let .footnoteRef(label, index): return "[\(label.isEmpty ? String(index) : label)]"
        case let .citation(id, label, _):
            let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
            return "\u{2009}\(trimmed.isEmpty ? (id.isEmpty ? "1" : id) : trimmed)\u{2009}"
        case .kbd: return "\u{2009}\(run.text)\u{2009}"
        case let .mathInline(tex, _): return tex.isEmpty ? run.text : tex
        case let .imageInline(alt, src, _, localPath): return alt.isEmpty ? (localPath.isEmpty ? src : localPath) : alt
        case let .mention(_, target): return run.text.isEmpty ? "@\(target)" : run.text
        case let .link(href, kind, filePath, _, title):
            guard run.text.isEmpty else { return run.text }
            switch kind {
            case .file: return filePath ?? href
            case .artifact: return title.isEmpty ? (filePath ?? href) : title
            case .web, .text: return href
            }
        default: return run.text
        }
    }

    private func applyPayloadStyle(
        _ payload: ProseInlinePayload,
        to piece: inout AttributedString,
        intent: inout InlinePresentationIntent,
        defaultInk: Color
    ) {
        let size = ctx.bodyFontSize
        switch payload {
        case let .code(filePath, fileLine):
            intent.insert(.code)
            piece.font = ProseTypography.monoCode(size)
            if let path = filePath, !path.isEmpty,
               let fileURL = FileLink.url(path: path, line: fileLine > 0 ? Int(fileLine) : nil) {
                piece.foregroundColor = defaultInk
                piece.underlineStyle = Text.LineStyle(pattern: .dash, color: palette.lineStrong)
                piece.link = fileURL
            } else {
                piece.foregroundColor = palette.fg2
            }
        case let .link(href, kind, filePath, fileLine, _):
            switch kind {
            case .web:
                if let safeURL = ProseURLSafety.safeExternalURL(href) {
                    piece.foregroundColor = palette.accent
                    piece.underlineStyle = Text.LineStyle(pattern: .solid, color: palette.lineStrong)
                    piece.link = safeURL
                }
            case .file:
                let parsed = FileLink.target(href: href)
                let resolvedPath = (filePath?.isEmpty == false ? filePath : nil) ?? parsed?.path ?? ""
                let resolvedLine = fileLine > 0 ? Int(fileLine) : parsed?.line
                if !resolvedPath.isEmpty, let fileURL = FileLink.url(path: resolvedPath, line: resolvedLine) {
                    piece.foregroundColor = palette.accent
                    piece.underlineStyle = Text.LineStyle(pattern: .dash, color: palette.lineStrong)
                    piece.link = fileURL
                }
            case .artifact:
                if let artifactURL = ProseArtifactLink.url(path: filePath ?? "", href: href) {
                    piece.foregroundColor = palette.accent
                    piece.underlineStyle = Text.LineStyle(pattern: .solid, color: palette.lineStrong)
                    piece.link = artifactURL
                }
            case .text:
                break
            }
        case .kbd:
            piece.font = ProseTypography.monoCaption(size, weight: .medium)
            piece.foregroundColor = palette.fg
            piece.backgroundColor = palette.bgSubtle
        case let .citation(_, _, url):
            piece.baselineOffset = 4
            piece.font = ProseTypography.caption2(size, weight: .medium).monospacedDigit()
            piece.foregroundColor = palette.accent
            piece.backgroundColor = palette.accentSoft
            if let safeURL = ProseURLSafety.safeExternalURL(url) { piece.link = safeURL }
        case .mathInline:
            piece.font = ProseTypography.monoCode(size)
            piece.foregroundColor = palette.fg2
        case .imageInline:
            piece.foregroundColor = palette.fg3
        case .sup:
            piece.baselineOffset = 4; piece.font = ProseTypography.script(size)
        case .sub:
            piece.baselineOffset = -3; piece.font = ProseTypography.script(size)
        case .footnoteRef:
            piece.baselineOffset = 4
            piece.font = ProseTypography.caption2(size, weight: .medium).monospacedDigit()
            piece.foregroundColor = palette.accent
        case .mention:
            piece.foregroundColor = palette.accent
        case .text, .lineBreak:
            break
        }
    }
}

// MARK: - Flat Non-Recursive Block Rendering (iOS Stack-Depth Safe: Depth <= 2)

/// Flattens nested container blocks beyond depth 1 into a linear leaf list while preserving
/// `Callout` titles, `Details` summaries, and `Tabs` tab labels.
enum ProseBlockFlattener {
    static func flattenLeaves(_ blocks: [ProseDisplayBlock]) -> [ProseDisplayBlock] {
        var result: [ProseDisplayBlock] = []
        result.reserveCapacity(blocks.count)
        var stack: [ProseDisplayBlock] = blocks.reversed()
        while let current = stack.popLast() {
            switch current.payload {
            case let .callout(tone, title, children):
                for child in children.reversed() { stack.append(child) }
                let toneLabel = ProseLocalized.calloutTone(tone)
                let englishTone = ProseLocalized.englishCalloutTone(tone)
                let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                let heading = (trimmed.isEmpty || trimmed.caseInsensitiveCompare(englishTone) == .orderedSame || trimmed == toneLabel)
                    ? toneLabel : "\(toneLabel) · \(trimmed)"
                stack.append(syntheticLabelBlock(heading, from: current))
            case let .details(_, summary, children):
                for child in children.reversed() { stack.append(child) }
                if !summary.isEmpty {
                    let boldSummary = summary.map {
                        ProseInlineRun(
                            style: $0.style.union(.strong), srcUtf16Start: $0.srcUtf16Start, srcUtf16End: $0.srcUtf16End,
                            visUtf16Start: $0.visUtf16Start, visUtf16End: $0.visUtf16End, text: $0.text, payload: $0.payload
                        )
                    }
                    stack.append(syntheticRunsBlock(boldSummary, from: current))
                }
            case let .tabs(tabs):
                for tab in tabs.reversed() {
                    for child in tab.blocks.reversed() { stack.append(child) }
                    let label = tab.label.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !label.isEmpty { stack.append(syntheticLabelBlock(label, from: current)) }
                }
            default:
                result.append(current)
            }
        }
        return result
    }

    private static func syntheticLabelBlock(_ text: String, from parent: ProseDisplayBlock) -> ProseDisplayBlock {
        let run = ProseInlineRun(
            style: [.strong, .nonCopyable], srcUtf16Start: parent.srcUtf16Start, srcUtf16End: parent.srcUtf16Start,
            visUtf16Start: parent.visUtf16Start, visUtf16End: parent.visUtf16Start, text: text, payload: .text
        )
        return syntheticRunsBlock([run], from: parent)
    }

    private static func syntheticRunsBlock(_ runs: [ProseInlineRun], from parent: ProseDisplayBlock) -> ProseDisplayBlock {
        ProseDisplayBlock(
            id: parent.id, hash: parent.hash, widthClass: .prose, quoteDepth: parent.quoteDepth,
            listDepth: parent.listDepth, listMarkerKind: .none, listOrder: 0, flags: parent.flags,
            srcUtf16Start: parent.srcUtf16Start, srcUtf16End: parent.srcUtf16Start,
            visUtf16Start: parent.visUtf16Start, visUtf16End: parent.visUtf16Start,
            payload: .prose(runs: runs)
        )
    }
}

/// Stably keyed block wrapper combining wire `block.id` with a duplicate-occurrence disambiguator.
struct ProseKeyedBlock: Identifiable {
    let id: String
    let index: Int
    let block: ProseDisplayBlock
}

/// Per-block vertical rhythm and quote-bar continuity helpers shared across top-level and nested block lists.
enum ProseBlockLayout {
    static func keyed(_ blocks: [ProseDisplayBlock]) -> [ProseKeyedBlock] {
        var counts: [UInt64: Int] = [:]
        counts.reserveCapacity(blocks.count)
        return blocks.enumerated().map { index, block in
            let occ = counts[block.id, default: 0]
            counts[block.id] = occ + 1
            return ProseKeyedBlock(id: "\(block.id)-\(occ)", index: index, block: block)
        }
    }

    static func gapBetween(_ prev: ProseDisplayBlock, _ cur: ProseDisplayBlock) -> CGFloat {
        if case .heading = cur.payload { return ProseSpacing.xl }
        if prev.quoteDepth > 0 && cur.quoteDepth > 0 && cur.flags.contains(.quoteGroupStart) { return ProseSpacing.md }
        if case .heading = prev.payload { return ProseSpacing.sm }
        if case .rule = cur.payload { return ProseSpacing.lg }
        if case .rule = prev.payload { return ProseSpacing.lg }
        if case .table = prev.payload { return ProseSpacing.md }
        if prev.listDepth == 0 && cur.listDepth > 0 && prev.flags.contains(.tightSpacing) { return ProseSpacing.xs }
        if prev.listDepth > 0 && cur.listDepth > 0 {
            if cur.flags.contains(.listGroupStart) { return ProseSpacing.md }
            if cur.listMarkerKind == .none && cur.listDepth == prev.listDepth { return ProseSpacing.sm }
            if cur.listDepth > prev.listDepth { return ProseSpacing.xs }
            if cur.flags.contains(.tightListItem) || (prev.listDepth == cur.listDepth && prev.flags.contains(.tightListItem)) { return ProseSpacing.xs }
            return ProseSpacing.md
        }
        return ProseSpacing.md
    }

    static func continuedQuoteDepth(prev: ProseDisplayBlock, cur: ProseDisplayBlock) -> Int {
        guard prev.quoteDepth > 0, cur.quoteDepth > 0, !cur.flags.contains(.quoteGroupStart) else { return 0 }
        let prevInside = prev.flags.contains(.quoteInsideList) && prev.listDepth > 0
        let curInside = cur.flags.contains(.quoteInsideList) && cur.listDepth > 0
        if prevInside || curInside {
            guard prevInside && curInside, prev.listDepth == cur.listDepth, cur.listMarkerKind == .none else { return 0 }
        }
        return Int(min(prev.quoteDepth, cur.quoteDepth))
    }
}

/// Vertical quote bars that bridge gaps continuously across paragraphs in the same blockquote.
struct ProseQuoteBarsView: View {
    let depth: Int
    let continuedDepth: Int
    let topGap: CGFloat
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: ProseSpacing.xs) {
            ForEach(0..<min(depth, 4), id: \.self) { level in
                Rectangle()
                    .fill(palette.lineStrong)
                    .frame(width: ProseSpacing.quoteBarWidth)
                    .padding(.top, level < continuedDepth ? 0 : topGap)
            }
        }
    }
}

/// Shared flat quote-bar, list-marker, and list-continuation indentation prefix.
struct ProseBlockLeadingChrome: View {
    let block: ProseDisplayBlock
    let bodyFontSize: CGFloat
    var includeQuoteBars: Bool = true
    var continuedQuoteDepth: Int = 0
    var topGap: CGFloat = 0
    @Environment(\.palette) private var palette

    private static let bulletGlyphs = ["•", "◦", "▪"]

    private var listMarkerText: String? {
        switch block.listMarkerKind {
        case .none, .taskUnchecked, .taskChecked: nil
        case .bullet:
            Self.bulletGlyphs[max(0, min(Int(block.listDepth) - 1, Self.bulletGlyphs.count - 1))]
        case .ordered:
            "\(block.listOrder)."
        }
    }

    var body: some View {
        if includeQuoteBars && block.quoteDepth > 0 {
            ProseQuoteBarsView(depth: Int(block.quoteDepth), continuedDepth: continuedQuoteDepth, topGap: topGap)
        }
        if block.listMarkerKind == .taskChecked || block.listMarkerKind == .taskUnchecked {
            Image(systemName: block.listMarkerKind == .taskChecked ? "checkmark.square.fill" : "square")
                .font(ProseTypography.subheadline(bodyFontSize))
                .foregroundStyle(block.listMarkerKind == .taskChecked ? palette.fg2 : palette.fg3)
                .frame(minWidth: ProseSpacing.listMarkerWidth, alignment: .leading)
        } else if let marker = listMarkerText {
            Text(verbatim: marker)
                .font(ProseTypography.body(bodyFontSize).monospacedDigit())
                .foregroundStyle(palette.fg3)
                .fixedSize(horizontal: true, vertical: false)
                .frame(minWidth: ProseSpacing.listMarkerWidth, alignment: .trailing)
        } else if block.listDepth > 0 && block.listMarkerKind == .none {
            Spacer().frame(width: ProseSpacing.listMarkerWidth)
        }
    }
}

/// Wraps one display block with proper quote/list nesting order (`quoteInsideList`) and continuous quote bars.
struct ProseBlockRowView<Content: View>: View {
    let block: ProseDisplayBlock
    let bodyFontSize: CGFloat
    let topGap: CGFloat
    let continuedQuoteDepth: Int
    @ViewBuilder let content: () -> Content

    var body: some View {
        let hasList = block.listDepth > 0 || block.listMarkerKind != .none
        let listIndent = CGFloat(max(0, Int(block.listDepth) - 1)) * ProseSpacing.listIndentStep
        let quoteInsideList = block.flags.contains(.quoteInsideList) && block.listDepth > 0 && block.quoteDepth > 0
        let outerTopPad: CGFloat = continuedQuoteDepth > 0 ? 0 : topGap
        let innerTopGap: CGFloat = continuedQuoteDepth > 0 ? topGap : 0

        Group {
            if quoteInsideList {
                HStack(alignment: .top, spacing: ProseSpacing.sm) {
                    ProseBlockLeadingChrome(block: block, bodyFontSize: bodyFontSize, includeQuoteBars: false)
                    HStack(alignment: .top, spacing: ProseSpacing.sm) {
                        ProseQuoteBarsView(depth: Int(block.quoteDepth), continuedDepth: continuedQuoteDepth, topGap: innerTopGap)
                        content()
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, innerTopGap)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.leading, listIndent)
            } else if block.quoteDepth > 0 {
                HStack(alignment: .top, spacing: ProseSpacing.sm) {
                    ProseQuoteBarsView(depth: Int(block.quoteDepth), continuedDepth: continuedQuoteDepth, topGap: innerTopGap)
                    Group {
                        if hasList {
                            HStack(alignment: .top, spacing: ProseSpacing.sm) {
                                ProseBlockLeadingChrome(block: block, bodyFontSize: bodyFontSize, includeQuoteBars: false)
                                content().frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .padding(.leading, listIndent)
                        } else {
                            content().frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(.top, innerTopGap)
                }
                .fixedSize(horizontal: false, vertical: true)
            } else if hasList {
                HStack(alignment: .top, spacing: ProseSpacing.sm) {
                    ProseBlockLeadingChrome(block: block, bodyFontSize: bodyFontSize, includeQuoteBars: false)
                    content().frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, listIndent)
            } else {
                content().frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.top, outerTopPad)
    }
}

/// Depth-2 flat leaf block renderer used inside `ProseCalloutView`, `ProseDetailsView`, and `ProseTabsView`.
struct ProseChildBlockListView: View {
    let blocks: [ProseDisplayBlock]
    var ctx: ProseRenderContext = ProseRenderContext()

    var body: some View {
        let keyed = ProseBlockLayout.keyed(blocks)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(keyed) { entry in
                let prev: ProseDisplayBlock? = entry.index > 0 ? blocks[entry.index - 1] : nil
                let gap = prev.map { ProseBlockLayout.gapBetween($0, entry.block) } ?? 0
                let continued = prev.map { ProseBlockLayout.continuedQuoteDepth(prev: $0, cur: entry.block) } ?? 0
                ProseBlockRowView(
                    block: entry.block,
                    bodyFontSize: ctx.bodyFontSize,
                    topGap: gap,
                    continuedQuoteDepth: continued
                ) {
                    ProseLeafBlockView(block: entry.block, ctx: ctx)
                }
            }
        }
    }
}

/// Top-level flat `ForEach` document block renderer (depth 1 -> depth 2 max).
struct ProseDocumentBlocksView: View {
    let blocks: [ProseDisplayBlock]
    var constrainProseMeasure: Bool = false
    var ctx: ProseRenderContext

    init(
        blocks: [ProseDisplayBlock],
        bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize(),
        constrainProseMeasure: Bool = false,
        selectionCoordinator: DocumentSelectionCoordinator? = nil,
        onOpenURL: ((URL) -> Void)? = nil,
        onOpenFile: ((String, Int?) -> Void)? = nil,
        onOpenArtifact: ((String, String) -> Void)? = nil,
        onFallbackToServerMath: ((String) -> Void)? = nil
    ) {
        self.blocks = blocks
        self.constrainProseMeasure = constrainProseMeasure
        self.ctx = ProseRenderContext(
            bodyFontSize: bodyFontSize, selectionCoordinator: selectionCoordinator,
            onOpenURL: onOpenURL, onOpenFile: onOpenFile,
            onOpenArtifact: onOpenArtifact, onFallbackToServerMath: onFallbackToServerMath
        )
    }

    var body: some View {
        let keyed = ProseBlockLayout.keyed(blocks)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(keyed) { entry in
                let prev: ProseDisplayBlock? = entry.index > 0 ? blocks[entry.index - 1] : nil
                let gap = prev.map { ProseBlockLayout.gapBetween($0, entry.block) } ?? 0
                let continued = prev.map { ProseBlockLayout.continuedQuoteDepth(prev: $0, cur: entry.block) } ?? 0
                let maxWidth: CGFloat = constrainProseMeasure
                    ? ProseWidthHelper.frameMaxWidth(for: entry.block.widthClass, fontSize: ctx.bodyFontSize)
                    : .infinity
                ProseBlockRowView(
                    block: entry.block,
                    bodyFontSize: ctx.bodyFontSize,
                    topGap: gap,
                    continuedQuoteDepth: continued
                ) {
                    blockContent(for: entry.block)
                }
                .frame(maxWidth: maxWidth, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockContent(for block: ProseDisplayBlock) -> some View {
        switch block.payload {
        case let .callout(tone, title, children):
            ProseCalloutView(tone: tone, title: title, blocks: children, ctx: ctx)
        case let .details(openDefault, summary, children):
            ProseDetailsView(openDefault: openDefault, summary: summary, blocks: children, ctx: ctx)
        case let .tabs(tabs):
            ProseTabsView(tabs: tabs, ctx: ctx)
        default:
            ProseLeafBlockView(block: block, ctx: ctx)
        }
    }
}
