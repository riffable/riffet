import Foundation
import Observation
import SwiftUI
#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

// Document-level cross-block selection coordinator shared by macOS and iOS.
//
// Solves two long-standing transcript limitations:
// 1. Cross-block selection spans paragraphs, headings, lists, code blocks, and table cells
//    through one global `vis_utf16` coordinate range (`selection: Range<UInt32>?`).
// 2. Streaming selection freeze (`isFrozen`) buffers incoming `ProseDocument` snapshots while
//    the user is dragging or holding a non-empty selection, then commits the latest snapshot
//    atomically once the selection clears — preventing live tokens from wiping the selection.

/// Cross-platform highlight tint mirroring `MarkColor` on macOS and web marks,
/// backed by semantic Riffet palette tokens with restrained opacity.
enum ProseHighlightColor: String, CaseIterable, Hashable, Sendable, Codable {
    case yellow
    case green
    case blue
    case red

    var localizedLabel: String {
        #if canImport(UIKit)
        switch self {
        case .yellow: String(localized: "黄", bundle: .riffet)
        case .green: String(localized: "绿", bundle: .riffet)
        case .blue: String(localized: "蓝", bundle: .riffet)
        case .red: String(localized: "红", bundle: .riffet)
        }
        #else
        switch self {
        case .yellow: String(localized: "黄")
        case .green: String(localized: "绿")
        case .blue: String(localized: "蓝")
        case .red: String(localized: "红")
        }
        #endif
    }

    private var paletteRole: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable {
        switch self {
        case .yellow: \.warning
        case .green: \.success
        case .blue: \.accent
        case .red: \.danger
        }
    }

    /// Semantic swatch colour derived from the active Riffet palette.
    func swatchColor(in palette: Palette) -> Color {
        switch self {
        case .yellow: palette.warning.opacity(0.85)
        case .green: palette.success.opacity(0.85)
        case .blue: palette.accent.opacity(0.85)
        case .red: palette.danger.opacity(0.85)
        }
    }

    /// Soft translucent fill drawn behind highlighted prose runs.
    func fillColor(in palette: Palette) -> Color {
        switch self {
        case .yellow: palette.warning.opacity(0.24)
        case .green: palette.success.opacity(0.24)
        case .blue: palette.accent.opacity(0.24)
        case .red: palette.danger.opacity(0.24)
        }
    }

    var swatchColor: Color {
        let rgba = RiffetThemeCatalog.all[0].light[keyPath: paletteRole]
        return Color(.sRGB, red: rgba.red, green: rgba.green, blue: rgba.blue, opacity: rgba.alpha * 0.85)
    }

    /// Translucent fill drawn behind highlighted prose runs.
    var fillColor: Color {
        let rgba = RiffetThemeCatalog.all[0].light[keyPath: paletteRole]
        return Color(.sRGB, red: rgba.red, green: rgba.green, blue: rgba.blue, opacity: rgba.alpha * 0.24)
    }

    #if canImport(AppKit)
    var markColor: MarkColor {
        switch self {
        case .yellow: .yellow
        case .green: .green
        case .blue: .blue
        case .red: .red
        }
    }

    func nsFillColor(in palette: Palette) -> NSColor {
        palette.nsColor(paletteRole, opacity: 0.24)
    }

    var nsFillColor: NSColor {
        let rgba = RiffetThemeCatalog.all[0].light[keyPath: paletteRole]
        return NSColor(srgbRed: rgba.red, green: rgba.green, blue: rgba.blue, alpha: rgba.alpha * 0.24)
    }
    #elseif canImport(UIKit)
    func uiFillColor(in palette: Palette) -> UIColor {
        palette.uiColor(paletteRole).withAlphaComponent(0.24)
    }

    var uiFillColor: UIColor {
        let rgba = RiffetThemeCatalog.all[0].light[keyPath: paletteRole]
        return UIColor(red: rgba.red, green: rgba.green, blue: rgba.blue, alpha: rgba.alpha * 0.24)
    }
    #endif
}

/// A saved highlight span anchored in global `vis_utf16` document coordinates.
struct ProseSavedHighlight: Identifiable, Hashable, Sendable {
    let id: String
    let range: Range<UInt32>
    let color: ProseHighlightColor
    let plainText: String
    let markdownQuote: String
}

/// Projected local highlight range within one `ProseDisplayBlock`.
struct ProseBlockHighlightSpan: Identifiable, Hashable, Sendable {
    let id: String
    let range: NSRange
    let color: ProseHighlightColor
}

@MainActor
@Observable
final class DocumentSelectionCoordinator {
    /// Currently displayed document. Held steady while `isFrozen` is `true`.
    private(set) var document: ProseDocument?

    /// Source Markdown matching `document` (passed to `ProseEngine.sliceSelection`).
    private(set) var sourceMarkdown: String = ""

    /// Most recent streaming document received while `isFrozen` was `true`.
    private(set) var pendingDocument: ProseDocument?
    @ObservationIgnored private var pendingSourceMarkdown: String?

    /// Unified cross-block selection in global `vis_utf16` coordinates (`lowerBound < upperBound`).
    private(set) var selection: Range<UInt32>?

    /// True while a pointer/touch drag gesture is actively updating the selection.
    private(set) var isDragging: Bool = false

    /// Anchor point in global `vis_utf16` coordinates for drag or shift-click extension.
    private(set) var anchorVisUtf16: UInt32?

    /// Bounding rectangle of the current selection in document coordinates, for toolbar placement.
    var anchorRect: CGRect = .zero

    /// Saved highlight spans displayed behind blocks.
    var highlights: [ProseSavedHighlight] = []

    /// Host callbacks for floating toolbar actions.
    @ObservationIgnored var onCopy: ((ProseSelectionSlice) -> Void)?
    @ObservationIgnored var onQuote: ((ProseSelectionSlice) -> Void)?
    @ObservationIgnored var onHighlight: ((ProseSelectionSlice, Range<UInt32>, ProseHighlightColor) -> Void)?
    @ObservationIgnored var onExportImage: ((ProseSelectionSlice, Range<UInt32>) -> Void)?

    init(document: ProseDocument? = nil, sourceMarkdown: String = "") {
        self.document = document
        self.sourceMarkdown = sourceMarkdown
    }

    // MARK: - Derived State

    var hasSelection: Bool {
        guard let selection else { return false }
        return selection.lowerBound < selection.upperBound
    }

    /// True whenever streaming document updates must be buffered instead of replacing `document`.
    var isFrozen: Bool {
        isDragging || hasSelection
    }

    /// True when a newer streaming snapshot is waiting for the selection to clear.
    var hasPendingUpdate: Bool {
        pendingDocument != nil
    }

    /// True when the floating selection action bar should be shown.
    var isToolbarVisible: Bool {
        !isDragging && hasSelection
    }

    /// Total UTF-16 length of the active document's unified `visibleText`.
    var visibleTextUTF16Length: UInt32 {
        guard let document else { return 0 }
        return UInt32(document.visibleText.utf16.count)
    }

    // MARK: - Streaming Freeze & Atomic Commit

    /// Submits a parsed `ProseDocument` snapshot.
    /// While `isFrozen` is `true`, the snapshot is cached in `pendingDocument` so live streaming
    /// never invalidates active text layouts or clears the reader's selection.
    func receiveDocument(_ incoming: ProseDocument, sourceMarkdown: String) {
        if isFrozen {
            pendingDocument = incoming
            pendingSourceMarkdown = sourceMarkdown
            return
        }
        document = incoming
        self.sourceMarkdown = sourceMarkdown
        pendingDocument = nil
        pendingSourceMarkdown = nil
    }

    /// Atomically commits any buffered streaming document once the coordinator is no longer frozen.
    func commitPendingIfReady() {
        guard !isFrozen, let next = pendingDocument else { return }
        document = next
        if let nextSource = pendingSourceMarkdown {
            sourceMarkdown = nextSource
        }
        pendingDocument = nil
        pendingSourceMarkdown = nil
    }

    /// Discards any active selection and immediately applies the latest pending snapshot.
    func flushPendingAndClearSelection() {
        selection = nil
        isDragging = false
        anchorVisUtf16 = nil
        anchorRect = .zero
        commitPendingIfReady()
    }

    // MARK: - Selection Lifecycle

    func beginSelection(at visOffset: UInt32) {
        let clamped = clampOffset(visOffset)
        isDragging = true
        anchorVisUtf16 = clamped
        selection = nil
    }

    func updateSelection(to visOffset: UInt32) {
        let clamped = clampOffset(visOffset)
        let anchor = anchorVisUtf16 ?? clamped
        if anchorVisUtf16 == nil {
            anchorVisUtf16 = anchor
        }
        isDragging = true
        let start = min(anchor, clamped)
        let end = max(anchor, clamped)
        selection = start < end ? start..<end : nil
    }

    func extendSelection(to visOffset: UInt32, anchorRect: CGRect? = nil) {
        let clamped = clampOffset(visOffset)
        let anchor = anchorVisUtf16 ?? selection?.lowerBound ?? clamped
        anchorVisUtf16 = anchor
        let start = min(anchor, clamped)
        let end = max(anchor, clamped)
        selection = start < end ? start..<end : nil
        if let anchorRect {
            self.anchorRect = anchorRect
        }
        if !hasSelection && !isDragging {
            commitPendingIfReady()
        }
    }

    func endSelection(anchorRect: CGRect? = nil) {
        isDragging = false
        if let anchorRect {
            self.anchorRect = anchorRect
        }
        commitPendingIfReady()
    }

    func setSelection(_ range: Range<UInt32>?, anchorRect: CGRect? = nil) {
        if let range {
            let maxLen = visibleTextUTF16Length
            let start = min(range.lowerBound, maxLen)
            let end = min(range.upperBound, maxLen)
            if start < end {
                selection = start..<end
                anchorVisUtf16 = start
            } else {
                selection = nil
                anchorVisUtf16 = nil
            }
        } else {
            selection = nil
            anchorVisUtf16 = nil
        }
        if let anchorRect {
            self.anchorRect = anchorRect
        }
        commitPendingIfReady()
    }

    func selectAll() {
        let total = visibleTextUTF16Length
        guard total > 0 else { return }
        isDragging = false
        anchorVisUtf16 = 0
        selection = 0..<total
    }

    func clearSelection() {
        selection = nil
        isDragging = false
        anchorVisUtf16 = nil
        anchorRect = .zero
        commitPendingIfReady()
    }

    // MARK: - Block / Run / Cell Coordinate Projection

    /// Maps the global `vis_utf16` selection onto the local UTF-16 `NSRange` of a `ProseDisplayBlock`,
    /// or returns `nil` when the block does not intersect the active selection.
    func blockSelectionRange(for block: ProseDisplayBlock) -> NSRange? {
        guard let selection else { return nil }
        return Self.localRange(global: selection, containerStart: block.visUtf16Start, containerEnd: block.visUtf16End)
    }

    /// Maps the global `vis_utf16` selection onto one `ProseInlineRun`'s local UTF-16 `NSRange`.
    func runSelectionRange(for run: ProseInlineRun) -> NSRange? {
        guard let selection, !run.style.contains(.nonCopyable) else { return nil }
        return Self.localRange(global: selection, containerStart: run.visUtf16Start, containerEnd: run.visUtf16End)
    }

    /// Maps the global `vis_utf16` selection onto a table cell's local UTF-16 `NSRange`.
    func cellSelectionRange(for cell: ProseTableCell) -> NSRange? {
        guard let selection else { return nil }
        var cellStart: UInt32?
        var cellEnd: UInt32 = 0
        for run in cell.runs where !run.style.contains(.nonCopyable) && run.visUtf16End > run.visUtf16Start {
            if let existing = cellStart {
                cellStart = min(existing, run.visUtf16Start)
            } else {
                cellStart = run.visUtf16Start
            }
            cellEnd = max(cellEnd, run.visUtf16End)
        }
        guard let start = cellStart, start < cellEnd else { return nil }
        return Self.localRange(global: selection, containerStart: start, containerEnd: cellEnd)
    }

    /// Projects all saved highlights overlapping `block` into the block's local UTF-16 coordinates.
    func blockHighlightRanges(for block: ProseDisplayBlock) -> [ProseBlockHighlightSpan] {
        guard !highlights.isEmpty, block.visUtf16End > block.visUtf16Start else { return [] }
        return highlights.compactMap { mark in
            guard let local = Self.localRange(global: mark.range, containerStart: block.visUtf16Start, containerEnd: block.visUtf16End) else {
                return nil
            }
            return ProseBlockHighlightSpan(id: mark.id, range: local, color: mark.color)
        }
    }

    /// Returns all leaf and container blocks intersecting the active selection, in reading order.
    func hitBlocks() -> [ProseDisplayBlock] {
        guard let document, let selection else { return [] }
        var hits: [ProseDisplayBlock] = []
        Self.collectHitBlocks(document.blocks, selection: selection, into: &hits)
        return hits
    }

    // MARK: - High-Fidelity Slice & Floating Toolbar Actions

    /// Resolves the current selection via `ProseEngine.shared.sliceSelection`, falling back
    /// to an IR-backed reconstruction when `RiffetProseC` is not linked.
    func currentSelectionSlice() -> ProseSelectionSlice? {
        guard let range = selection, range.lowerBound < range.upperBound else { return nil }
        if !sourceMarkdown.isEmpty,
           let native = ProseEngine.shared.sliceSelection(sourceMarkdown, visStart: range.lowerBound, visEnd: range.upperBound) {
            return native
        }
        guard let document else { return nil }
        return Self.fallbackSliceSelection(document: document, visStart: range.lowerBound, visEnd: range.upperBound)
    }

    /// Copies the faithful plain text of the current selection to the system pasteboard.
    @discardableResult
    func copySelection() -> ProseSelectionSlice? {
        guard let slice = currentSelectionSlice(), !slice.plain.isEmpty else { return nil }
        Self.writeToPasteboard(slice.plain)
        onCopy?(slice)
        return slice
    }

    /// Quotes the current selection as faithful Markdown (with `$tex$` restored and code auto-fenced).
    @discardableResult
    func quoteSelection(clearAfter: Bool = true) -> ProseSelectionSlice? {
        guard let slice = currentSelectionSlice(), !slice.markdownQuote.isEmpty else { return nil }
        onQuote?(slice)
        if clearAfter {
            clearSelection()
        }
        return slice
    }

    /// Records a saved highlight over the current selection and notifies the host store.
    @discardableResult
    func highlightSelection(color: ProseHighlightColor, clearAfter: Bool = true) -> ProseSavedHighlight? {
        guard let range = selection,
              range.lowerBound < range.upperBound,
              let slice = currentSelectionSlice(),
              !slice.plain.isEmpty else { return nil }
        let saved = ProseSavedHighlight(
            id: UUID().uuidString,
            range: range,
            color: color,
            plainText: slice.plain,
            markdownQuote: slice.markdownQuote
        )
        highlights.append(saved)
        onHighlight?(slice, range, color)
        if clearAfter {
            clearSelection()
        }
        return saved
    }

    /// Requests share-image export for the current selection slice.
    @discardableResult
    func exportSelectionImage() -> ProseSelectionSlice? {
        guard let range = selection,
              range.lowerBound < range.upperBound,
              let slice = currentSelectionSlice(),
              !slice.plain.isEmpty else { return nil }
        onExportImage?(slice, range)
        return slice
    }

    // MARK: - Private Helpers

    private func clampOffset(_ offset: UInt32) -> UInt32 {
        min(offset, visibleTextUTF16Length)
    }

    private static func localRange(global: Range<UInt32>, containerStart: UInt32, containerEnd: UInt32) -> NSRange? {
        guard containerEnd > containerStart else { return nil }
        let start = max(global.lowerBound, containerStart)
        let end = min(global.upperBound, containerEnd)
        guard start < end else { return nil }
        return NSRange(location: Int(start - containerStart), length: Int(end - start))
    }

    private static func collectHitBlocks(_ blocks: [ProseDisplayBlock], selection: Range<UInt32>, into out: inout [ProseDisplayBlock]) {
        for block in blocks {
            guard block.visUtf16End > selection.lowerBound, block.visUtf16Start < selection.upperBound else {
                continue
            }
            out.append(block)
            switch block.payload {
            case let .callout(_, _, children), let .details(_, _, children):
                collectHitBlocks(children, selection: selection, into: &out)
            case let .tabs(tabs):
                for tab in tabs {
                    collectHitBlocks(tab.blocks, selection: selection, into: &out)
                }
            default:
                break
            }
        }
    }

    private static func writeToPasteboard(_ text: String) {
        #if canImport(AppKit)
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        #elseif canImport(UIKit)
        UIPasteboard.general.string = text
        #endif
    }

    /// Pure-Swift fallback mirroring `crates/riffet-prose/src/parser.rs#slice_selection`
    /// when a `ProseDocument` is decoded from wire bytes without `RiffetProseC` linked.
    private static func fallbackSliceSelection(document: ProseDocument, visStart: UInt32, visEnd: UInt32) -> ProseSelectionSlice {
        let plain = sliceUTF16(document.visibleText, start: visStart, end: visEnd)

        for block in document.blocks {
            if visStart >= block.visUtf16Start, visEnd <= block.visUtf16End,
               case let .code(lang, _, _, _, _, _, _, _) = block.payload {
                return ProseSelectionSlice(
                    plain: plain,
                    markdownQuote: "```\(lang)\n\(plain)\n```",
                    insideCodeLang: lang
                )
            }
        }

        var parts: [String] = []
        collectFallbackMarkdown(document.blocks, visStart: visStart, visEnd: visEnd, into: &parts)
        let quote = parts.isEmpty ? plain : parts.joined(separator: "\n\n")
        return ProseSelectionSlice(plain: plain, markdownQuote: quote, insideCodeLang: nil)
    }

    private static func collectFallbackMarkdown(_ blocks: [ProseDisplayBlock], visStart: UInt32, visEnd: UInt32, into out: inout [String]) {
        for block in blocks {
            guard block.visUtf16End > visStart, block.visUtf16Start < visEnd else { continue }
            switch block.payload {
            case let .prose(runs), let .heading(_, _, _, runs):
                let chunk = sliceRunsMarkdown(runs, visStart: visStart, visEnd: visEnd)
                if !chunk.isEmpty { out.append(chunk) }
            case let .code(lang, _, code, _, _, _, _, _):
                let relStart = visStart >= block.visUtf16Start ? visStart - block.visUtf16Start : 0
                let relEnd = min(visEnd, block.visUtf16End) >= block.visUtf16Start
                    ? min(visEnd, block.visUtf16End) - block.visUtf16Start
                    : 0
                let chunk = sliceUTF16(code, start: relStart, end: relEnd)
                if !chunk.isEmpty {
                    out.append("```\(lang)\n\(chunk)\n```")
                }
            case let .mathBlock(tex, _):
                out.append("$$\n\(tex)\n$$")
            case let .callout(_, _, children), let .details(_, _, children):
                collectFallbackMarkdown(children, visStart: visStart, visEnd: visEnd, into: &out)
            case let .tabs(tabs):
                for tab in tabs {
                    collectFallbackMarkdown(tab.blocks, visStart: visStart, visEnd: visEnd, into: &out)
                }
            default:
                break
            }
        }
    }

    private static func sliceRunsMarkdown(_ runs: [ProseInlineRun], visStart: UInt32, visEnd: UInt32) -> String {
        var result = ""
        for run in runs {
            if run.style.contains(.nonCopyable) { continue }
            guard run.visUtf16End > visStart, run.visUtf16Start < visEnd else { continue }
            switch run.payload {
            case let .mathInline(tex, _):
                result += "$\(tex)$"
            case .code:
                let relStart = visStart >= run.visUtf16Start ? visStart - run.visUtf16Start : 0
                let relEnd = min(visEnd, run.visUtf16End) - run.visUtf16Start
                let chunk = sliceUTF16(run.text, start: relStart, end: relEnd)
                result += "`\(chunk)`"
            case .lineBreak:
                result += "\n"
            default:
                let relStart = visStart >= run.visUtf16Start ? visStart - run.visUtf16Start : 0
                let relEnd = min(visEnd, run.visUtf16End) - run.visUtf16Start
                result += sliceUTF16(run.text, start: relStart, end: relEnd)
            }
        }
        return result
    }

    private static func sliceUTF16(_ string: String, start: UInt32, end: UInt32) -> String {
        let count = string.utf16.count
        let clampedStart = min(Int(start), count)
        let clampedEnd = min(Int(end), count)
        guard clampedStart < clampedEnd else { return "" }
        let startIdx = String.Index(utf16Offset: clampedStart, in: string)
        let endIdx = String.Index(utf16Offset: clampedEnd, in: string)
        return String(string[startIdx..<endIdx])
    }
}

// MARK: - Floating Selection Action Toolbar

/// Compact, icon-led floating action bar bound to `DocumentSelectionCoordinator`.
struct ProseSelectionToolbar: View {
    let coordinator: DocumentSelectionCoordinator
    var bodyFontSize: CGFloat = ProseWidthHelper.defaultBodyFontSize()
    @Environment(\.palette) private var palette

    private enum Metrics {
        static let barHorizontal: CGFloat = ProseSpacing.sm
        static let barVertical: CGFloat = ProseSpacing.xs
        static let itemGap: CGFloat = 6
        static let buttonPad: CGFloat = 6
        static let swatchSize: CGFloat = 12
        static let dividerHeight: CGFloat = 14
        static let corner: CGFloat = ProseRadius.md
    }

    private var copyLabel: String {
        #if canImport(UIKit)
        String(localized: "复制", bundle: .riffet)
        #else
        String(localized: "复制")
        #endif
    }

    private var quoteLabel: String {
        #if canImport(UIKit)
        String(localized: "引用", bundle: .riffet)
        #else
        String(localized: "引用")
        #endif
    }

    private var exportImageLabel: String {
        #if canImport(UIKit)
        String(localized: "导出图片", bundle: .riffet)
        #else
        String(localized: "导出图片")
        #endif
    }

    var body: some View {
        HStack(spacing: Metrics.itemGap) {
            actionButton(systemName: "doc.on.doc", accessibility: copyLabel) {
                _ = coordinator.copySelection()
            }
            actionButton(systemName: "text.quote", accessibility: quoteLabel) {
                _ = coordinator.quoteSelection()
            }
            Rectangle()
                .fill(palette.line)
                .frame(width: ProseSpacing.hairline, height: Metrics.dividerHeight)
            ForEach(ProseHighlightColor.allCases, id: \.self) { color in
                Button {
                    _ = coordinator.highlightSelection(color: color)
                } label: {
                    Circle()
                        .fill(color.swatchColor(in: palette))
                        .frame(width: Metrics.swatchSize, height: Metrics.swatchSize)
                        .padding(Metrics.barVertical)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(verbatim: color.localizedLabel))
            }
            Rectangle()
                .fill(palette.line)
                .frame(width: ProseSpacing.hairline, height: Metrics.dividerHeight)
            actionButton(systemName: "photo", accessibility: exportImageLabel) {
                _ = coordinator.exportSelectionImage()
            }
        }
        .padding(.horizontal, Metrics.barHorizontal)
        .padding(.vertical, Metrics.barVertical)
        .background(
            RoundedRectangle(cornerRadius: Metrics.corner)
                .fill(palette.bgPopover)
                .overlay(
                    RoundedRectangle(cornerRadius: Metrics.corner)
                        .strokeBorder(palette.line, lineWidth: ProseSpacing.hairline)
                )
        )
    }

    private func actionButton(systemName: String, accessibility: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(ProseTypography.footnote(bodyFontSize, weight: .medium))
                .foregroundStyle(palette.fg)
                .padding(Metrics.buttonPad)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: accessibility))
    }
}
