import Foundation
import SwiftUI
import JavaScriptCore
import ImageIO
import UIKit
import Observation
import RiffetKit

/// One serial parser keeps the stream from spawning a queue of competing full-document parses.
/// Callers debounce and check cancellation before publishing; completed answers share the macOS AST cache.
actor ConversationMarkdownParser {
    static let shared = ConversationMarkdownParser()
    func parse(_ source: String) -> [MarkdownSegmentModel] { MarkdownModel.segments(source) }
}

/// Throttle parsing instead of debouncing visible prose: a continuous fast stream must keep
/// advancing. There is only one pending source and one active parse for this message.
@MainActor @Observable
final class ConversationMarkdownContent {
    private(set) var segments: [MarkdownSegmentModel] = []
    private(set) var renderedSource: String?
    @ObservationIgnored private var latest = ""
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var generation = UUID()

    func update(_ source: String) {
        latest = source
        if source.isEmpty { cancel(); segments = []; renderedSource = source; return }
        guard worker == nil, renderedSource != source else { return }
        let token = generation
        worker = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let source = self.latest
                let parsed = await ConversationMarkdownParser.shared.parse(source)
                guard !Task.isCancelled, token == self.generation else { return }
                self.segments = parsed
                self.renderedSource = source
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                if self.latest == source { self.worker = nil; return }
            }
        }
    }
    func cancel() { generation = UUID(); worker?.cancel(); worker = nil }

    /// Content whose first frame already holds the parsed segments. A cell
    /// that starts empty and pops to full height once the async parse lands
    /// cannot be measured before display — and visibly grows after it. The
    /// parse is synchronous and shared (results are cached across the app),
    /// so the first frame is the real one; later source changes keep the
    /// throttled async path above.
    static func preRendered(_ source: String) -> ConversationMarkdownContent {
        let content = ConversationMarkdownContent()
        if !source.isEmpty {
            content.segments = MarkdownModel.segments(source)
            content.renderedSource = source
        }
        return content
    }
}

/// Long tool output and code remain readable without a nested vertical scroller swallowing the
/// conversation gesture. Copy always uses the complete original source, including hidden lines.
struct ConversationCodePresentation {
    static let previewLines = 60
    static let previewCharacters = 16_000

    /// Keep the full source and its bounded preview together. Expansion and unrelated SwiftUI
    /// invalidations must not recount a multi-megabyte tool result or rebuild its preview.
    final class Source {
        let text: String
        let preview: String
        let totalLines: Int
        let isTruncated: Bool
        let previewPlain: AttributedString
        lazy var expandedPlain = AttributedString(text)
        init(_ text: String) {
            self.text = text
            // Count LF bytes once, including CRLF, rather than walking every grapheme cluster.
            totalLines = text.utf8.withContiguousStorageIfAvailable { bytes in
                guard let base = bytes.baseAddress else { return 1 }
                let end = base + bytes.count
                var cursor = base
                var count = 1
                while cursor < end, let newline = memchr(cursor, 10, end - cursor) {
                    count += 1
                    cursor = UnsafePointer(newline.assumingMemoryBound(to: UInt8.self)) + 1
                }
                return count
            } ?? text.utf8.reduce(1) { $1 == 10 ? $0 + 1 : $0 }
            var lines = 1
            var end = text.startIndex
            var count = 0
            while end < text.endIndex && count < ConversationCodePresentation.previewCharacters {
                let character = text[end]
                if character == "\n" || character == "\r\n" {
                    if lines == ConversationCodePresentation.previewLines { break }
                    lines += 1
                }
                end = text.index(after: end)
                count += 1
            }
            preview = String(text[..<end])
            previewPlain = AttributedString(preview)
            isTruncated = end != text.endIndex
        }
    }
    /// This cache is deliberately not observable: filling a derived snapshot while reading the
    /// body must not publish state and start another layout pass. SwiftUI owns it via @State.
    final class Cache {
        private var source: Source?
        func presentation(text: String, expanded: Bool) -> ConversationCodePresentation {
            let value: Source
            if let source, source.text == text { value = source }
            else { value = Source(text); source = value }
            return ConversationCodePresentation(source: value, expanded: expanded)
        }
        func isCurrent(_ presentation: ConversationCodePresentation) -> Bool { source === presentation.source }
    }
    let source: Source
    let expanded: Bool
    var visibleText: String { expanded ? source.text : source.preview }
    var plainText: AttributedString { expanded ? source.expandedPlain : source.previewPlain }
    var totalLines: Int { source.totalLines }
    var isTruncated: Bool { !expanded && source.isTruncated }
    var canCollapse: Bool { expanded && source.isTruncated }
    init(text: String, expanded: Bool) { self.init(source: Source(text), expanded: expanded) }
    private init(source: Source, expanded: Bool) { self.source = source; self.expanded = expanded }
}

/// Reuse the exact Prism/refractor bundle shipped by macOS and Web, with native Text rendering.
/// There is no WKWebView per code fence and no JavaScript executing on the main thread.
actor ConversationSyntax {
    static let shared = ConversationSyntax()
    struct Key: Hashable { let text: String; let language: String }
    struct Run { let text: String; let token: String? }
    final class Result: @unchecked Sendable {
        let text: String
        let language: String
        let runs: [Run]
        private let lock = NSLock()
        private var cache: [CacheKey: AttributedString] = [:]
        private struct CacheKey: Hashable { let uiTheme: String; let codeTheme: String; let dark: Bool }
        init(text: String, language: String, runs: [Run]) {
            self.text = text; self.language = language; self.runs = runs
        }
        func attributed(palette: Palette, codeTheme: RiffetCodeThemeValues, dark: Bool) -> AttributedString {
            let key = CacheKey(uiTheme: palette.id, codeTheme: codeTheme.id, dark: dark)
            lock.lock()
            if let hit = cache[key] { lock.unlock(); return hit }
            lock.unlock()
            let built = Self.styled(runs, palette: palette, codeTheme: codeTheme, dark: dark)
            lock.lock()
            cache[key] = built
            lock.unlock()
            return built
        }
        private static func styled(_ runs: [Run], palette: Palette, codeTheme: RiffetCodeThemeValues, dark: Bool) -> AttributedString {
            let commentItalic = (dark ? codeTheme.dark : codeTheme.light).commentItalic
            var output = AttributedString()
            for run in runs {
                var part = AttributedString(run.text)
                switch run.token {
                case "comment":
                    part.foregroundColor = palette.codeColor(\.comment, codeTheme: codeTheme)
                    if commentItalic { part.inlinePresentationIntent = .emphasized }
                case "punctuation": part.foregroundColor = palette.fg3
                case "keyword": part.foregroundColor = palette.codeColor(\.keyword, codeTheme: codeTheme)
                case "string": part.foregroundColor = palette.codeColor(\.string, codeTheme: codeTheme)
                case "number": part.foregroundColor = palette.codeColor(\.number, codeTheme: codeTheme)
                case "constant": part.foregroundColor = palette.codeColor(\.constant, codeTheme: codeTheme)
                case "declaration": part.foregroundColor = palette.codeColor(\.declaration, codeTheme: codeTheme)
                case "type": part.foregroundColor = palette.codeColor(\.type, codeTheme: codeTheme)
                case "property": part.foregroundColor = palette.codeColor(\.property, codeTheme: codeTheme)
                case "namespace": part.foregroundColor = palette.codeColor(\.namespace, codeTheme: codeTheme)
                case "tag": part.foregroundColor = palette.codeColor(\.tag, codeTheme: codeTheme)
                case "attribute": part.foregroundColor = palette.codeColor(\.attribute, codeTheme: codeTheme)
                case "annotation": part.foregroundColor = palette.codeColor(\.annotation, codeTheme: codeTheme)
                case "escape": part.foregroundColor = palette.codeColor(\.escape, codeTheme: codeTheme)
                case "heading": part.foregroundColor = palette.codeColor(\.heading, codeTheme: codeTheme)
                default: break
                }
                output += part
            }
            return output
        }
    }
    /// NSCache is thread-safe; `cached` reads it from the transcript's layout queue.
    nonisolated(unsafe) private let cache: NSCache<NSString, Result> = CacheRegistry.cache("conversation.highlights", bytes: CacheRegistry.Budget.highlights)
    private var function: JSValue?

    /// A result already highlighted, without waiting on the highlighter; nil when it has not run yet.
    nonisolated func cached(_ text: String, language: String) -> Result? {
        guard let language = Self.language(language) else { return nil }
        return cache.object(forKey: "\(language)\0\(text)" as NSString)
    }

    /// Synchronous native Rust 14-role syntax highlighting (`RiffetProse.xcframework`, ~43 MB/s).
    /// Safe to call directly from the off-main `TranscriptProse` layout queue with zero `JSContext` or JSON overhead.
    nonisolated func highlightNativeSync(_ text: String, language: String) -> Result? {
        guard ProseEngine.shared.isNativeAvailable, text.utf16.count <= 160_000, let language = Self.language(language) else { return nil }
        let key = "\(language)\0\(text)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard let highlighted = ProseEngine.shared.highlight(language: language, code: text),
              !highlighted.lines.isEmpty else { return nil }
        var runs: [Run] = []
        // Split on raw UTF-8 0x0A byte to match Rust `code.split('\n')` verbatim even on CRLF (`\r\n`) inputs
        // (Swift `String.split(separator: "\n")` treats `\r\n` as a single Character and does not split it).
        let rawLines = text.utf8.split(separator: 0x0A, omittingEmptySubsequences: false)
        runs.reserveCapacity(rawLines.count * 4)
        for (lineIndex, utf8) in rawLines.enumerated() {
            if lineIndex > 0 { runs.append(Run(text: "\n", token: nil)) }
            guard !utf8.isEmpty else { continue }
            let tokens = lineIndex < highlighted.lines.count ? highlighted.lines[lineIndex] : []
            if tokens.isEmpty {
                runs.append(Run(text: String(decoding: utf8, as: UTF8.self), token: nil))
                continue
            }
            var cursor = utf8.startIndex
            let end = utf8.endIndex
            var remaining = utf8.count
            for tok in tokens {
                let want = Int(tok.byteLen)
                guard want > 0, remaining > 0, cursor < end else { continue }
                let step = min(want, remaining)
                var next = utf8.index(cursor, offsetBy: step)
                var consumed = step
                while next < end, (utf8[next] & 0xC0) == 0x80 {
                    next = utf8.index(after: next); consumed += 1
                }
                remaining = max(0, remaining - consumed)
                let piece = String(decoding: utf8[cursor..<next], as: UTF8.self)
                if !piece.isEmpty { runs.append(Run(text: piece, token: Self.nativeToken(tok.role))) }
                cursor = next
            }
            if cursor < end {
                let tail = String(decoding: utf8[cursor..<end], as: UTF8.self)
                if !tail.isEmpty { runs.append(Run(text: tail, token: nil)) }
            }
        }
        let value = Result(text: text, language: language, runs: runs)
        cache.setObject(value, forKey: key, cost: text.utf16.count * 12 + runs.count * 64)
        return value
    }

    private static func nativeToken(_ role: ProseSyntaxRole) -> String? {
        switch role {
        case .comment: return "comment"
        case .keyword: return "keyword"
        case .string: return "string"
        case .number: return "number"
        case .constant: return "constant"
        case .declaration: return "declaration"
        case .type: return "type"
        case .property: return "property"
        case .namespace: return "namespace"
        case .tag: return "tag"
        case .attribute: return "attribute"
        case .annotation: return "annotation"
        case .escape: return "escape"
        case .heading: return "heading"
        case .punctuation: return "punctuation"
        case .plain, .link: return nil
        }
    }

    private var loaded = false

    func highlight(_ text: String, language: String) -> Result? {
        if let native = highlightNativeSync(text, language: language) { return native }
        guard text.utf16.count <= 160_000, let language = Self.language(language) else { return nil }
        let key = "\(language)\0\(text)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        if !loaded {
            loaded = true
            if let url = Bundle.main.url(forResource: "highlight", withExtension: "js"),
               let source = try? String(contentsOf: url, encoding: .utf8), let context = JSContext() {
                context.evaluateScript(source)
                function = context.objectForKeyedSubscript("riffetHighlight")
            }
        }
        guard let result = function?.call(withArguments: [text, language]), result.isString,
              let json = result.toString()?.data(using: .utf8), let pairs = try? JSONSerialization.jsonObject(with: json) as? [[Any]] else { return nil }
        let runs = pairs.compactMap { pair -> Run? in
            guard let text = pair.first as? String else { return nil }
            let classes = pair.count > 1 ? (pair[1] as? [String] ?? []) : []
            return Run(text: text, token: classes.reversed().compactMap(Self.token).first)
        }
        // A broken grammar must never substitute, drop or reorder literal source characters.
        guard runs.map(\.text).joined() == text else { return nil }
        let value = Result(text: text, language: language, runs: runs)
        cache.setObject(value, forKey: key, cost: text.utf16.count * 12 + runs.count * 128)
        return value
    }
    static func language(_ info: String) -> String? {
        let word = info.lowercased().split(whereSeparator: { $0.isWhitespace || $0 == ":" || $0 == "," }).first.map(String.init) ?? ""
        guard !word.isEmpty else { return nil }
        // Refractor accepts its registered aliases directly; only presentation aliases differ.
        return ["shell": "bash", "console": "bash", "shellscript": "bash", "zsh": "bash", "jsonc": "json", "env": "ini", "conf": "ini", "cfg": "ini", "mdx": "markdown", "golang": "go", "c#": "csharp", "c++": "cpp", "objc": "objectivec", "ps1": "powershell"][word] ?? word
    }
    static func language(forPath path: String) -> String? {
        let name = (path as NSString).lastPathComponent
        let ext = (name as NSString).pathExtension.lowercased()
        guard !ext.isEmpty else { return nil }
        return [
            "ts": "typescript", "mts": "typescript", "cts": "typescript", "tsx": "tsx",
            "js": "javascript", "mjs": "javascript", "cjs": "javascript", "jsx": "jsx",
            "json": "json", "yaml": "yaml", "yml": "yaml", "toml": "toml",
            "sh": "bash", "bash": "bash", "zsh": "bash",
            "css": "css", "scss": "scss", "less": "less",
            "html": "markup", "htm": "markup", "xml": "markup", "svg": "markup", "vue": "markup", "svelte": "markup",
            "sql": "sql", "md": "markdown", "markdown": "markdown", "py": "python", "go": "go", "rs": "rust",
            "java": "java", "kt": "kotlin", "kts": "kotlin", "swift": "swift",
            "c": "c", "h": "c", "cc": "cpp", "cpp": "cpp", "cxx": "cpp", "hpp": "cpp", "hh": "cpp", "hxx": "cpp",
            "rb": "ruby", "php": "php", "cs": "csharp",
        ][ext]
    }
    private static func token(_ name: String) -> String? {
        switch name {
        case "comment", "prolog", "doctype", "cdata": return "comment"
        case "punctuation": return "punctuation"
        case "tag", "selector", "deleted": return "tag"
        case "attr-name": return "attribute"
        case "property": return "property"
        case "annotation", "decorator": return "annotation"
        case "boolean", "constant": return "constant"
        case "number": return "number"
        case "keyword", "atrule", "important", "builtin": return "keyword"
        case "string", "char", "attr-value", "regex", "inserted": return "string"
        case "escape": return "escape"
        case "function": return "declaration"
        case "title": return "heading"
        case "class-name", "symbol": return "type"
        case "namespace": return "namespace"
        case "operator", "entity", "url", "variable": return nil
        default: return nil
        }
    }
}

enum ConversationImageDecoder {
    /// Long edge of an inline picture: the phone budget, about three times the transcript column.
    static let displayEdge = Int(BudgetsKt.IMAGE_DISPLAY_EDGE_PX_PHONE)
    /// Long edge of a picture in the viewer, which zooms to 5×: the original for any screenshot or
    /// photo, without allocating a full panorama or a 48 MP bitmap.
    static let viewerEdge = 4_096
    /// Decode downsampled thumbnails off the main actor, rather than allocating e.g. a 48MP bitmap
    /// for a 360pt transcript image.
    static func decode(_ data: Data, maximumPixelSize: Int = displayEdge) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maximumPixelSize,
                kCGImageSourceShouldCacheImmediately: true
              ] as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }
}

struct ConversationImageKey: Hashable { let source: String; let attachmentID: String?; let retry: Int }

/// Prose is a read-only text view so a long press selects a range, as in any system reader.
/// Formulas become TextKit attachments that sit on the text baseline without a web view per row.
struct ConversationInlineText: View {
    let source: AttributedString
    let origin: URL
    var textStyle: UIFont.TextStyle = .body
    var bold = false
    var secondary = false
    /// Line height as a multiple of the font size; every line gets exactly this height (`ConversationFormulaText`).
    var leading: Double = ConversationProse.bodyLeading
    var alignment: NSTextAlignment = .left
    /// Occurrences of the needle in the markdown blocks before this one; nil marks every match.
    var findOffset: Int? = nil
    @Environment(\.colorScheme) private var scheme
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    @Environment(\.conversationQuote) private var quote
    @Environment(\.conversationFindHighlight) private var findHighlight
    @ScaledMetric(relativeTo: .body) private var bodySize = 16.0
    @State private var images: [String: ConversationInlineMathRenderer.Rendered] = [:]
    @State private var renderedKey: String?
    private var fontSize: Double {
        let base: Double = textStyle == .title2 ? 21 : textStyle == .title3 ? 19 : textStyle == .headline ? 17 : 16
        return bodySize * base / 16
    }
    private var formulas: [String] { Array(Set(source.runs.compactMap { $0.link.flatMap(MathText.tex) })).sorted() }
    private var key: String { "\(origin.absoluteString)|\(fontSize)|\(scheme == .dark)|\(formulas.joined(separator: "\u{0}"))" }
    /// Formulas rendered earlier are laid out from the first frame, so the paragraph does not reflow.
    private var cachedImages: [String: ConversationInlineMathRenderer.Rendered] {
        var ready: [String: ConversationInlineMathRenderer.Rendered] = [:]
        for tex in formulas {
            let request = ConversationInlineMathRequest(origin: origin, tex: tex, fontSize: fontSize, dark: scheme == .dark)
            if let rendered = ConversationInlineMathRenderer.shared.cached(request) { ready[tex] = rendered }
        }
        return ready
    }
    var body: some View {
        let colors = ConversationParagraph.Colors(text: palette.uiColor(secondary ? \.fg3 : \.fg), link: palette.uiColor(\.accent), linkLine: palette.uiColor(\.lineStrong),
                                                  code: palette.uiColor(secondary ? \.fg3 : \.fg2))
        ConversationParagraph(source: source.highlighting(findHighlight, only: findHighlight.flatMap { h in findOffset.map { h.nth - $0 } }, color: palette.warning.opacity(0.4)), images: renderedKey == key ? images : cachedImages, fontSize: fontSize, bold: bold, colors: colors, lineHeight: (fontSize * leading).rounded(), alignment: alignment, open: { openURL($0) }, quote: quote)
            .task(id: key) {
                    guard !formulas.isEmpty else { return }
                    var ready: [String: ConversationInlineMathRenderer.Rendered] = [:]
                    for tex in formulas {
                        guard !Task.isCancelled else { return }
                        let request = ConversationInlineMathRequest(origin: origin, tex: tex, fontSize: fontSize, dark: scheme == .dark)
                        if let rendered = await ConversationInlineMathRenderer.shared.image(request) { ready[tex] = rendered }
                        guard !Task.isCancelled else { return }
                    }
                    images = ready; renderedKey = key
            }
    }
}

struct ConversationParagraph: UIViewRepresentable {
    struct Colors: Equatable { let text: UIColor; let link: UIColor; let linkLine: UIColor; let code: UIColor }
    let source: AttributedString
    let images: [String: ConversationInlineMathRenderer.Rendered]
    let fontSize: Double
    let bold: Bool
    let colors: Colors
    let lineHeight: CGFloat
    var alignment: NSTextAlignment = .left
    let open: (URL) -> Void
    let quote: ((String) -> Void)?
    func makeCoordinator() -> Coordinator { Coordinator(open: open) }
    func makeUIView(context: Context) -> UITextView {
        let view = ConversationParagraphTextView.reused() ?? ConversationParagraphTextView.make()
        view.backgroundColor = .clear; view.isEditable = false; view.isSelectable = true; view.isScrollEnabled = false
        view.textContainerInset = .zero; view.textContainer.lineFragmentPadding = 0
        // Links style themselves per run (`ConversationFormulaText`): a file mention keeps the body ink.
        view.linkTextAttributes = [:]
        view.delegate = context.coordinator
        view.widthChanged = { [weak coordinator = context.coordinator, weak view] width in
            guard let view else { return }; coordinator?.publish(to: view, width: width); coordinator?.reportMark(view)
        }
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }
    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.open = open
        context.coordinator.quote = quote
        if view.tintColor != colors.link { view.tintColor = colors.link }
        context.coordinator.configure(self)
        context.coordinator.publish(to: view, width: view.bounds.width > 0 ? view.bounds.width : 320)
        context.coordinator.probe = context.environment.conversationFindProbe
        context.coordinator.reportMark(view)
    }
    static func dismantleUIView(_ view: UITextView, coordinator: Coordinator) {
        coordinator.probe?.report(view, marked: false)
        (view as? ConversationParagraphTextView)?.recycle()
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        context.coordinator.configure(self)
        // SwiftUI probes several widths while laying out a lazy row. Never write attributedText,
        // textContainer or bounds on the live UIView during a probe: each write invalidates the
        // very layout being measured, and fresh attachment identities keep that loop alive.
        return CGSize(width: width, height: context.coordinator.layout(width: width).height)
    }
    final class Coordinator: NSObject, UITextViewDelegate {
        private struct ImageKey: Equatable { let identity: ObjectIdentifier; let descent: CGFloat }
        private struct ContentKey: Equatable {
            let source: AttributedString
            let images: [String: ImageKey]
            let fontSize: Double
            let bold: Bool
            let colors: Colors
            let lineHeight: CGFloat
            let alignment: NSTextAlignment
        }
        struct Layout { let text: NSAttributedString; let height: CGFloat }
        private var key: ContentKey?
        private var factory: ((CGFloat) -> NSAttributedString)?
        private var layouts: [Int: Layout] = [:]
        private var generation = 0
        private var presentedGeneration = -1
        private var presentedWidth: Int?
        var open: (URL) -> Void
        var quote: ((String) -> Void)?
        /// The transcript's, where this paragraph reports drawing find's mark; nil outside a transcript.
        weak var probe: ConversationTranscriptProbe?
        init(open: @escaping (URL) -> Void) { self.open = open }
        func reportMark(_ view: UITextView) { probe?.report(view, marked: view.attributedText.findMarkRange != nil) }
        func configure(_ value: ConversationParagraph) {
            let next = ContentKey(source: value.source, images: value.images.mapValues { ImageKey(identity: ObjectIdentifier($0.image), descent: $0.descent) }, fontSize: value.fontSize, bold: value.bold, colors: value.colors, lineHeight: value.lineHeight, alignment: value.alignment)
            guard key != next else { return }
            key = next; generation += 1; layouts.removeAll(keepingCapacity: true)
            factory = { width in ConversationFormulaText.attributed(value.source, images: value.images, fontSize: value.fontSize, bold: value.bold, colors: value.colors, lineHeight: value.lineHeight, alignment: value.alignment, maximumWidth: width) }
        }
        private func widthKey(_ width: CGFloat) -> Int { max(1, min(10_000, Int(width.rounded(.down)))) }
        func layout(width: CGFloat) -> Layout {
            let width = widthKey(width)
            if let cached = layouts[width] { return cached }
            let text = factory?(CGFloat(width)) ?? NSAttributedString(string: "")
            let storage = NSTextStorage(attributedString: text)
            let manager = NSLayoutManager()
            let container = NSTextContainer(size: CGSize(width: CGFloat(width), height: .greatestFiniteMagnitude))
            container.lineFragmentPadding = 0
            storage.addLayoutManager(manager); manager.addTextContainer(container)
            manager.ensureLayout(for: container)
            let measured = Layout(text: text, height: max(1, ceil(manager.usedRect(for: container).maxY)))
            if layouts.count >= 8 { layouts.removeAll(keepingCapacity: true) }
            layouts[width] = measured
            return measured
        }
        func publish(to view: UITextView, width: CGFloat) {
            guard width.isFinite, width > 0 else { return }
            let width = widthKey(width)
            guard presentedGeneration != generation || presentedWidth != width else { return }
            let value = layout(width: CGFloat(width))
            presentedGeneration = generation; presentedWidth = width
            let selected = view.selectedRange
            view.attributedText = value.text
            if selected.location != NSNotFound, NSMaxRange(selected) <= value.text.length { view.selectedRange = selected }
        }
        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
            let url: URL?
            if case let .link(link) = textItem.content { url = link }
            else if textItem.range.location < textView.attributedText.length {
                url = textView.attributedText.attribute(.link, at: textItem.range.location, effectiveRange: nil) as? URL
            } else { url = nil }
            guard let url else { return defaultAction }
            return UIAction { [weak self] _ in self?.open(url) }
        }
        func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard let quote, range.length > 0 else { return nil }
            let text = ConversationFormulaText.copyText(textView.attributedText, range: range)
            let action = UIAction(title: String(localized: "引用", bundle: .riffet), image: UIImage(systemName: "text.quote")) { [weak textView] _ in
                quote(text)
                if let tv = textView {
                    tv.selectedTextRange = nil
                    if tv.isFirstResponder { tv.resignFirstResponder() }
                }
            }
            // Beside 拷贝, rather than behind the overflow arrow.
            var items = suggestedActions; items.insert(action, at: min(1, items.count))
            return UIMenu(children: items)
        }
    }
}

final class ConversationParagraphTextView: UITextView {
    /// TextKit 1, the same engine `Coordinator.layout` measures with, so the drawn height is the fitted one.
    static func make() -> ConversationParagraphTextView {
        let storage = NSTextStorage()
        let manager = FindMarkLayoutManager()
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        storage.addLayoutManager(manager); manager.addTextContainer(container)
        let view = ConversationParagraphTextView(frame: .zero, textContainer: container)
        view.storage = storage
        return view
    }
    /// Creating a text view costs more than laying out its paragraph (384 ms against 177 ms while a
    /// long transcript opened), and rows come and go as the list scrolls, so released views are kept
    /// for the next paragraph. Bounded to about two screens of paragraphs.
    @MainActor private static var pool: [ConversationParagraphTextView] = []
    private static let pooled = 48
    @MainActor static func reused() -> ConversationParagraphTextView? { pool.popLast() }
    private static let purgeOnWarning: Void = CacheRegistry.shared.register("conversation.paragraphViews", limit: 0) {
        DispatchQueue.main.async { MainActor.assumeIsolated { pool.removeAll() } }
    }
    /// Called when selection should end (copy completed, first responder resigned, or unselected tap).
    var onSelectionEnded: (() -> Void)?

    @MainActor func dismissEditMenu() {
        for interaction in interactions {
            if let menu = interaction as? UIEditMenuInteraction { menu.dismissMenu() }
        }
    }

    @MainActor func recycle() {
        _ = Self.purgeOnWarning
        onSelectionEnded = nil
        dismissEditMenu()
        selectedTextRange = nil
        if isFirstResponder { resignFirstResponder() }
        delegate = nil; widthChanged = nil; previousWidth = -1
        attributedText = NSAttributedString()
        removeFromSuperview()
        guard Self.pool.count < Self.pooled else { return }
        Self.pool.append(self)
    }
    /// The text view does not own a storage it was handed; this keeps it alive.
    private var storage: NSTextStorage?
    var widthChanged: ((CGFloat) -> Void)?
    private var previousWidth = -1
    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width.isFinite, bounds.width > 0 else { return }
        let width = Int(bounds.width.rounded(.down))
        guard width != previousWidth else { return }
        previousWidth = width
        widthChanged?(CGFloat(width))
    }
    override func resignFirstResponder() -> Bool {
        let ended = super.resignFirstResponder()
        if ended {
            dismissEditMenu()
            selectedTextRange = nil
            onSelectionEnded?()
        }
        return ended
    }
    override func copy(_ sender: Any?) {
        guard selectedRange.location != NSNotFound, selectedRange.length > 0 else { super.copy(sender); return }
        UIPasteboard.general.string = ConversationFormulaText.copyText(attributedText, range: selectedRange)
        dismissEditMenu()
        selectedTextRange = nil
        if isFirstResponder { _ = resignFirstResponder() } else { onSelectionEnded?() }
    }
}

/// A find mark keeps its fill to its own glyphs, rounded. TextKit 1's own fill runs to the
/// container edge when a marked span wraps, and fills the whole fixed-height line box.
private final class FindMarkLayoutManager: NSLayoutManager {
    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
    }
    override func fillBackgroundRectArray(_ rectArray: UnsafePointer<CGRect>, count rectCount: Int, forCharacterRange charRange: NSRange, color: UIColor) {
        guard let container = textContainers.first, let storage = textStorage, charRange.location < storage.length,
              let font = storage.attribute(.font, at: charRange.location, effectiveRange: nil) as? UIFont else {
            super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: color); return
        }
        let glyphs = glyphRange(forCharacterRange: charRange, actualCharacterRange: nil)
        color.setFill()
        enumerateLineFragments(forGlyphRange: glyphs) { line, used, _, lineGlyphs, _ in
            let part = NSIntersectionRange(glyphs, lineGlyphs)
            guard part.length > 0 else { return }
            let bounds = self.boundingRect(forGlyphRange: part, in: container)
            let baseline = line.minY + self.location(forGlyphAt: part.location).y
            let right = min(bounds.maxX, used.maxX)
            guard right > bounds.minX else { return }
            let rect = CGRect(x: bounds.minX - 2, y: baseline - font.ascender - 2, width: right - bounds.minX + 4, height: font.ascender - font.descender + 4)
            UIBezierPath(roundedRect: rect, cornerRadius: 4).fill()
        }
    }
}

/// Reading measures shared by the transcript's prose (surfaces.md §1.2, at the phone's 16pt body).
enum ConversationProse {
    /// 24 on 16 (DECISIONS 2026-12-09).
    static let bodyLeading = Double(RiffetTranscript.proseLine / RiffetTranscript.proseSize)
    /// Thoughts and other compact prose, a notch tighter.
    static let compactLeading = bodyLeading
    static let headingLeading = 1.45
    /// Table cells read as data, not as running prose.
    static let tableLeading = 1.5
    /// Inline code: PingFang at the body's size (tabular digits), one ink step under prose, no fill.
    static let codeScale = Double(RiffetTranscript.inlineCodeSize / RiffetTranscript.proseSize)
}

/// What a reader reads and types in a conversation outside the replies (their own messages, the composer): the
/// replies' size and line, so a message reads the same before and after it is sent.
struct ConversationReadingFont: ViewModifier {
    @ScaledMetric(relativeTo: .body) private var size = RiffetTranscript.proseSize
    @ScaledMetric(relativeTo: .body) private var line = RiffetTranscript.proseLine
    func body(content: Content) -> some View {
        content.font(RiffetSans.font(size: size)).lineSpacing(max(0, line - RiffetSans.uiFont(size: size).lineHeight))
    }
}

enum ConversationFormulaText {
    static func copyText(_ source: NSAttributedString, range: NSRange) -> String {
        guard range.location != NSNotFound, NSMaxRange(range) <= source.length else { return "" }
        var text = ""
        source.enumerateAttributes(in: range) { attributes, span, _ in
            if attributes[.attachment] != nil, let url = attributes[.link] as? URL, let tex = MathText.tex(url) { text += "$" + tex + "$" }
            else { text += (source.string as NSString).substring(with: span) }
        }
        return text
    }
    /// Every line is exactly `lineHeight` tall with the text centred in it, whatever mix of SF, PingFang and
    /// SF Mono it holds; `lineSpacing` would add its gap below each line but the last, so a paragraph's
    /// last line would sit closer to the next block than to its own previous line.
    /// `heading` sets the whole text semibold.
    static func attributed(_ source: AttributedString, images: [String: ConversationInlineMathRenderer.Rendered], fontSize: Double, bold: Bool = false, heading: Bool = false, colors: ConversationParagraph.Colors, lineHeight: CGFloat, alignment: NSTextAlignment = .left, maximumWidth: CGFloat = 320) -> NSAttributedString {
        let result = NSMutableAttributedString(string: "")
        let body = RiffetSans.uiFont(size: fontSize)
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = alignment
        paragraph.lineBreakStrategy = .standard
        paragraph.minimumLineHeight = lineHeight
        // A formula taller than a line may grow its own line rather than paint over its neighbours.
        let tallest = images.values.map { $0.image.size.height }.max() ?? 0
        paragraph.maximumLineHeight = tallest > lineHeight ? 0 : lineHeight
        let centre = max(0, (lineHeight - body.lineHeight) / 2)
        let runs = source.runs.map { (run: $0, text: String(source[$0.range].characters)) }
        var codeRanges: [NSRange] = []
        for item in runs {
            let run = item.run
            let intent = run.inlinePresentationIntent ?? []
            let strong = intent.contains(.stronglyEmphasized)
            let inlineTag = run[MarkdownInlineTagKey.self]
            let isScript = inlineTag == .sup || inlineTag == .sub
            let code = !isScript && intent.contains(.code)
            let size = isScript ? max(10.0, fontSize * 0.75) : fontSize
            // Regular prose + Semibold emphasis/headings gives clean separation against PingFang Regular.
            // Inline code in replies stays in PingFang (tabular digits) so reading stays in one face.
            let resolvedWeight: UIFont.Weight = heading || bold || strong ? .semibold : .regular
            var font = RiffetSans.uiFont(
                size: code ? fontSize * ConversationProse.codeScale : size,
                weight: resolvedWeight,
                monospacedDigits: code
            )
            var syntheticItalic = false
            if intent.contains(.emphasized) {
                if let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
                    font = UIFont(descriptor: descriptor, size: font.pointSize)
                } else {
                    syntheticItalic = true
                }
            }
            var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: code ? colors.code : colors.text, .paragraphStyle: paragraph, .baselineOffset: centre]
            if syntheticItalic { attributes[.obliqueness] = 0.2 }
            if isScript { attributes[.baselineOffset] = centre + (inlineTag == .sup ? fontSize * 0.35 : -fontSize * 0.18) }
            if inlineTag == .mention {
                attributes[.foregroundColor] = colors.link
            } else if let link = run.link {
                attributes[.link] = link
                if MathText.tex(link) == nil {
                    attributes[.underlineColor] = colors.linkLine
                    if code && link.scheme == FileLink.scheme {
                        // A file mention, as the web's `.md-file-mention`: body ink and a dashed rule, so a
                        // paragraph full of paths reads as prose with references, not as a row of links.
                        attributes[.foregroundColor] = colors.text
                        attributes[.underlineStyle] = NSUnderlineStyle.single.union(.patternDash).rawValue
                    } else {
                        attributes[.foregroundColor] = colors.link
                        attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
                    }
                }
            }
            if run.strikethroughStyle != nil { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            // Only find sets a run's background: the run is also tagged, so the list can find where it is drawn.
            if let mark = run.backgroundColor { attributes[.backgroundColor] = UIColor(mark); attributes[.conversationFindMark] = true }
            if let tex = run.link.flatMap(MathText.tex), let rendered = images[tex] {
                let attachment = NSTextAttachment(); attachment.image = rendered.image
                let ratio = min(1, max(1, maximumWidth) / max(1, rendered.image.size.width))
                attachment.bounds = CGRect(x: 0, y: -rendered.descent * ratio, width: rendered.image.size.width * ratio, height: rendered.image.size.height * ratio)
                let formula = NSMutableAttributedString(attachment: attachment)
                formula.addAttributes(attributes, range: NSRange(location: 0, length: formula.length))
                result.append(formula)
            } else {
                if code { codeRanges.append(NSRange(location: result.length, length: (item.text as NSString).length)) }
                result.append(NSAttributedString(string: item.text, attributes: attributes))
            }
        }
        // Full-width punctuation touching code keeps its full width. Left to itself, the text system squeezes
        // it to half and hands the room to the code's last character, so `了：`code` 对` reads `了:code  对`.
        // An explicit zero kern on the punctuation alone turns that off without touching the prose's kerning.
        let characters = result.string as NSString
        for range in codeRanges {
            for index in [range.location - 1, NSMaxRange(range)] where index >= 0 && index < characters.length {
                let unit = characters.character(at: index)
                if (0x3000...0x303F).contains(unit) || (0xFF00...0xFF60).contains(unit) {
                    result.addAttribute(.kern, value: 0, range: NSRange(location: index, length: 1))
                }
            }
        }
        return result
    }
}

/// A code block's language as its label reads it: the language's own name, in sentence case (`Kotlin`, `Shell`).
enum ConversationCodeLanguage {
    private static let names: [String: String] = [
        "kotlin": "Kotlin", "kt": "Kotlin", "kts": "Kotlin", "swift": "Swift", "ts": "TypeScript", "typescript": "TypeScript",
        "tsx": "TSX", "js": "JavaScript", "javascript": "JavaScript", "jsx": "JSX", "mjs": "JavaScript", "json": "JSON", "jsonc": "JSON",
        "sh": "Shell", "bash": "Shell", "zsh": "Shell", "shell": "Shell", "console": "Shell", "py": "Python", "python": "Python",
        "rb": "Ruby", "go": "Go", "rs": "Rust", "rust": "Rust", "java": "Java", "c": "C", "h": "C", "cpp": "C++", "c++": "C++",
        "cs": "C#", "csharp": "C#", "objc": "Objective-C", "html": "HTML", "css": "CSS", "scss": "SCSS", "yaml": "YAML", "yml": "YAML",
        "toml": "TOML", "xml": "XML", "sql": "SQL", "md": "Markdown", "markdown": "Markdown", "diff": "Diff", "patch": "Diff",
        "dockerfile": "Dockerfile", "graphql": "GraphQL", "php": "PHP", "lua": "Lua", "dart": "Dart", "scala": "Scala",
        "mermaid": "Mermaid", "svg": "SVG", "text": "Text", "txt": "Text", "plaintext": "Text", "output": "Output",
    ]
    static func label(_ language: String?) -> String {
        guard let language = language?.trimmingCharacters(in: .whitespaces), !language.isEmpty else { return names["text"]! }
        if let name = names[language.lowercased()] { return name }
        return language.prefix(1).uppercased() + language.dropFirst()
    }
}
