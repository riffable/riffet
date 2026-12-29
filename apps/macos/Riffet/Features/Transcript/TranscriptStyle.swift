import AppKit
import RiffetKit

/// Everything a transcript layout depends on besides its content and width, captured on the main
/// thread and handed to the layout queue. Two layouts made with equal `key`s are interchangeable.
struct TranscriptStyle: @unchecked Sendable {
    let palette: Palette
    let codeTheme: RiffetCodeThemeValues
    let codeThemeRevision: String
    let scale: CGFloat
    let density: CGFloat
    /// The reading column the reader chose (640–1600).
    let column: CGFloat
    let dark: Bool
    /// The plugin fonts in effect, if any; text metrics follow them, so they are part of [key].
    let fonts: AppearanceFonts
    /// The interface style's fonts, which a plugin's override; part of [key] for the same reason.
    let styleFonts: StyleSpec.Fonts
    /// The interface style's corners, read on the main thread for the layout queue.
    let radii: StyleSpec.Radii
    /// The icon pack in use; symbols are drawn from cached images, so a switch redraws every row.
    let iconPack: String
    /// What a checked box, a step in progress or a saved reply is marked with: ink, so colour stays
    /// with the agents and the states that ask for attention.
    let mark: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable = \.fg2
    /// A link's colour.
    let link: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable = \.accent
    /// The prose line the 15pt body is set on (`StyleSpec.Text.readingLine`).
    var bodyLineHeight: CGFloat = MarkdownStyle.bodyLineHeight
    let gutter: CGFloat = TranscriptStyle.gutterWidth
    /// Session view elements the reader switched off (`AppSettings.sessionView`); part of [key], since footers lay out without them.
    var hidden: Set<String> = []
    /// The reading column's side margin, also used to tell how much slack the column has around it.
    static let gutterWidth: CGFloat = 28

    /// The revision belongs in the key: editing a custom theme keeps its id and changes its colours.
    var key: String { "\(palette.values.id)|\(palette.revision)|\(codeTheme.id)|\(codeThemeRevision)|\(scale)|\(density)|\(column)|\(dark)|\(fonts.key)|\(styleFonts.ui),\(styleFonts.mono)|\(radii.control),\(radii.container),\(radii.card),\(radii.floating)|\(iconPack)|\(bodyLineHeight)|\(hidden.sorted().joined(separator: ","))" }

    @MainActor
    static func current(dark: Bool, scale: CGFloat? = nil, density: CGFloat? = nil) -> TranscriptStyle {
        let preferences = DisplayPreferences.shared
        let codeTheme = ThemeStore.shared.codeTheme
        let codeRevision = ThemeStore.shared.codeThemeRevision
        return TranscriptStyle(palette: ThemeStore.shared.palette, codeTheme: codeTheme, codeThemeRevision: codeRevision, scale: scale ?? preferences.textScale, density: density ?? preferences.density, column: preferences.contentWidth, dark: dark, fonts: AppearanceStore.shared.fonts, styleFonts: preferences.style.fonts, radii: preferences.style.radii, iconPack: IconPack.shared.effective, bodyLineHeight: preferences.style.text.readingLine)
    }

    func s(_ size: CGFloat) -> CGFloat { ladderTextSize(size) * scale }

    /// A content block's tint.
    var blockFill: NSColor { color(\.bgSubtle) }

    func blockBox(radius: CGFloat) -> BoxSpec { BoxSpec(fill: blockFill, radius: radius) }

    /// A one-line process row (a tool, a run, a thought): it grows with the text in it, so a larger
    /// text scale keeps the same air rather than crowding the line.
    var row: CGFloat { (24 * scale).rounded() }

    var rhythm: TranscriptRhythm { TranscriptRhythm(style: self) }

    func color(_ role: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable, _ opacity: CGFloat = 1) -> NSColor {
        palette.nsColor(role, opacity: opacity)
    }

    func codeColor(_ role: KeyPath<RiffetCodePaletteValues, RiffetRGBA> & Sendable) -> NSColor {
        palette.codeNSColor(role, codeTheme: codeTheme, codeRevision: codeThemeRevision)
    }

    /// The role's colour in this appearance as `#rrggbb` (for pages that take a colour).
    func hex(_ role: KeyPath<RiffetPaletteValues, RiffetRGBA> & Sendable) -> String {
        let rgba = (dark ? palette.values.dark : palette.values.light)[keyPath: role]
        return String(format: "#%02x%02x%02x", Int(rgba.red * 255), Int(rgba.green * 255), Int(rgba.blue * 255))
    }

    func font(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont {
        RiffetFace.nsFont(size: s(size), weight: weight, mono: false, plugin: fonts, style: styleFonts) ?? .systemFont(ofSize: s(size), weight: weight)
    }

    func mono(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont {
        RiffetFace.nsFont(size: s(size), weight: weight, mono: true, plugin: fonts, style: styleFonts) ?? .monospacedSystemFont(ofSize: s(size), weight: weight)
    }

    func italic(_ font: NSFont) -> NSFont {
        font.riffetItalic
    }

    /// The extra space between lines that puts a [size]pt face on a [lineHeight]pt line.
    func lineGap(size: CGFloat, lineHeight: CGFloat) -> CGFloat {
        let font = self.font(size)
        return max(0, s(lineHeight) - (font.ascender - font.descender + font.leading))
    }
}

/// What meets above a transcript row, which decides the space there (the web's `gap()` in
/// `transcriptRows.ts`). Worked out where rows are listed, since it depends on the row before.
enum RowGap: Equatable, Sendable {
    /// The first row of the history.
    case first
    /// A new turn starts: a user message, or the notices that woke the agent.
    case turn
    /// A new turn starts after a turn that ends in a footer: the footer's line and a block gap
    /// stand between them, not a turn gap on top of the footer.
    case turnAfterFooter
    /// What answers a user message, under it.
    case answer
    /// Prose next to a one-line row (a tool, a process block's header), either way round.
    case proseRow
    /// Standalone answer after a process in the same turn.
    case afterProcess
    /// Two one-line rows.
    case tight
    /// Any other two blocks of one turn.
    case block

    /// The gap between [previous] and [row]; [compact] is the shared rule for two one-line rows.
    static func between(_ previous: (any TimelineRow)?, _ row: any TimelineRow, compact: Bool) -> RowGap {
        guard let previous else { return .first }
        if row is TimelineRowTrigger || (row as? TimelineRowSingle)?.item is TimelineItemUser { return endsInFooter(previous) ? .turnAfterFooter : .turn }
        if (previous as? TimelineRowSingle)?.item is TimelineItemUser { return .answer }
        if compact { return .tight }
        if let process = previous as? TimelineRowProcess, let single = row as? TimelineRowSingle,
           single.item is TimelineItemAssistant, process.turnKey == single.turnKey { return .afterProcess }
        if isProse(previous) != isProse(row), isLine(previous) || isLine(row) { return .proseRow }
        return .block
    }

    private static func endsInFooter(_ row: any TimelineRow) -> Bool {
        if let single = row as? TimelineRowSingle { return single.footer != .none }
        if let process = row as? TimelineRowProcess { return process.footer != .none }
        return false
    }

    private static func isProse(_ row: any TimelineRow) -> Bool {
        guard let item = (row as? TimelineRowSingle)?.item else { return false }
        return isProse(item)
    }

    static func isProse(_ item: any TimelineItem) -> Bool {
        return item is TimelineItemAssistant || (item as? TimelineItemThought)?.channel == .narration
    }

    /// Rows whose top or bottom edge is a one-line row, centred in its height.
    private static func isLine(_ row: any TimelineRow) -> Bool {
        if row is TimelineRowProcess { return true }
        guard let item = (row as? TimelineRowSingle)?.item else { return false }
        if let thought = item as? TimelineItemThought { return thought.channel != .narration }
        return item is TimelineItemTool || item is TimelineItemActivity || item is TimelineItemTaskNotification || item is TimelineItemStatus
    }
}

/**
 * The transcript's vertical rhythm, in one place: every space between two things in a conversation
 * is read from here, never written where the thing is laid out. The steps are the web's
 * `--timeline-gap-*` (turn 40, answer 24, block 16), scaled by 会话间距.
 *
 * A text box stops at its glyphs (TextKit adds no lead outside its lines), while a row centres its
 * text in the full row height. Use those heights to keep their visible spacing consistent.
 */
struct TranscriptRhythm {
    let style: TranscriptStyle

    var first: CGFloat { 24 }
    var turn: CGFloat { 40 * style.density }
    var answer: CGFloat { 24 * style.density }
    var block: CGFloat { 16 * style.density }
    /// Rows are already spaced by their own height.
    var tight: CGFloat { 0 }

    /// The height of one body line's glyphs, without the lead TextKit adds under it.
    private var bodyLineBox: CGFloat {
        let font = style.font(MarkdownStyle.bodySize)
        return font.ascender - font.descender + font.leading
    }

    /// Between two paragraphs of prose: the gap a paragraph break leaves inside one text.
    private var prose: CGFloat { MarkdownStyle.blockGap + style.lineGap(size: MarkdownStyle.bodySize, lineHeight: style.bodyLineHeight) }

    /// Between prose and a row in the same group: one reading line plus a small gap between centres.
    private var proseRow: CGFloat {
        let line = max(style.s(style.bodyLineHeight), bodyLineBox)
        return max(0, (line + Space.xs * style.density - (bodyLineBox + style.row) / 2).rounded())
    }

    func processItemGap(previousProse: Bool, prose: Bool) -> CGFloat {
        if previousProse && prose { return self.prose }
        return previousProse || prose ? proseRow : tight
    }

    /// From the last line of an answer to its footer (time, copy, actions).
    var footer: CGFloat { 14 }

    /// The web's 28-point content slot, held for both the working line and the settled footer.
    var footerHeight: CGFloat { 28 }

    /// Invisible slack above a turn footer; below it the hover area runs to the next turn.
    var footerHoverPadding: CGFloat { 16 }

    /// A turn footer's hover area is at least this wide, capped at the reading column.
    var footerHoverWidth: CGFloat { 352 }

    /// A user message's meta line: hover area up to the bubble, at least this wide, growing leftwards.
    var userFooterHoverTop: CGFloat { 6 }
    var userFooterHoverWidth: CGFloat { 192 }

    /// What a user message keeps under its bubble for its hover footer. It counts towards the space
    /// to the answer, which is measured from the bubble.
    var userFooter: CGFloat { 26 }

    func gap(_ kind: RowGap) -> CGFloat {
        switch kind {
        case .first: first
        case .turn: turn
        case .turnAfterFooter: block
        case .answer: max(0, answer - userFooter)
        case .proseRow: proseRow
        case .afterProcess: proseRow + Space.xs * style.density
        case .tight: tight
        case .block: block
        }
    }
}

/**
 * The Markdown reading scale, in one place.
 *
 * The values follow the open reading scales (heti, GitHub's Markdown CSS, W3C clreq) at this
 * transcript's density, DECISIONS 2026-12-12 会话正文排版: a 15 / 25 body; spacing in three steps,
 * paragraphs 14 apart, a list 6 under the sentence that introduces it, items 5 apart; a heading
 * with more room above (24) than below (6). The
 * prose, list and code measurements in `TranscriptText` and `TranscriptLayout` read from here, so
 * the prose path and the block path cannot drift into two typographies. Sizes are design points
 * at scale 1: fonts scale through `TranscriptStyle.font`/`mono`, spacing does not (as before).
 */
enum MarkdownStyle {
    static let bodySize: CGFloat = 15
    /// 1.67 of the body: Chinese text needs more lead than Latin to keep its lines apart.
    static let bodyLineHeight: CGFloat = 25
    /// Space between two prose blocks; also the gap the layout puts around a non-prose block.
    static let blockGap: CGFloat = 14
    /// The same gap in a compact surface (a card, a rendered code fence).
    static let compactBlockGap: CGFloat = 6
    /// Between list items, and above a list nested in an item: far less than a paragraph gap,
    /// so a list reads as one block.
    static let listItemGap: CGFloat = 5
    /// Above a list that follows a paragraph: the sentence introducing a list belongs to it.
    static let listLeadGap: CGFloat = 6
    /// Under a heading, before what it names.
    static let headingGapBelow: CGFloat = 6
    /// Space between the blocks inside one list item (a paragraph and its code block, say):
    /// larger than the item gap, so a sub-block reads as belonging to the item above it.
    static let listBlockGap: CGFloat = 10
    /// Added to the block gap before a heading inside a prose run, and the whole top space when
    /// a heading follows a non-prose block: both sum to the same space before a heading.
    static let headingGapExtra: CGFloat = 10
    static var headingBlockTop: CGFloat { headingGapExtra }
    /// The marker column the two list layouts share: a bullet centres at 14pt, a number ends at
    /// 18pt, and the text of both kinds hangs at 24pt (the web's 22 + 2).
    static let markerBox: CGFloat = 18
    static let unorderedMarkerCentre: CGFloat = 14
    static let orderedMarkerRight: CGFloat = 18
    static let markerTextGap: CGFloat = 6
    static var listContent: CGFloat { markerBox + markerTextGap }
    static let quoteInset: CGFloat = 14
    /// Inline code: 0.87 of the body, in ink on a faint chip (`inlineCodeChip`).
    static let inlineCodeSize: CGFloat = 13
    /// The chip's side padding inside its fill, and the space it keeps from the text outside it.
    static let inlineCodePad: CGFloat = 4
    static let inlineCodeMargin: CGFloat = 1
    /// The chip's fill, as a share of the ink.
    static let inlineCodeChip: CGFloat = 0.055
    static let codeSize: CGFloat = 13
    static let codeHeaderHeight: CGFloat = 28
    static let codeBodyInset: CGFloat = 11

    /// `(size, lineHeight)` for a heading level; below level 3 the size reaches the body's and
    /// the weight and the space before it carry the hierarchy.
    static func heading(_ level: Int) -> (CGFloat, CGFloat) {
        level <= 1 ? (21, 30) : level == 2 ? (18, 27) : level == 3 ? (16, 25) : (15, 25)
    }
}

/// Things a layout may have to wait for — a formula's snapshot, an image's size, code colours — each
/// named by a token. A layout lists the tokens it laid out without; when one is ready the
/// transcript lays those rows out again.
enum TranscriptResources {
    static let notification = Notification.Name("riffet.transcript.resource")

    static func ready(_ token: String) {
        let post = { NotificationCenter.default.post(name: notification, object: nil, userInfo: ["token": token]) }
        if Thread.isMainThread { post() } else { DispatchQueue.main.async(execute: post) }
    }
}

/// Display sizes of transcript images already loaded, readable from the layout queue, so a row
/// that shows a known image is laid out at its final height on the first pass.
enum ImageSizes {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var sizes: [String: CGSize] = [:]
    /// Sizes of images loaded in an earlier launch (or earlier in this one): a transcript opened
    /// again reserves them before the image is read. Kept under a hash of the key: keys hold URLs
    /// (with their query strings), paths and attachment ids, which the caches folder should not.
    private static let memory: SizeMemory = {
        // The first version kept the keys themselves.
        SizeMemory.remove(name: "image-sizes")
        return SizeMemory(name: "image-sizes-hashed", limit: 6000)
    }()

    static func key(_ source: TimelineImageSource, projectId: String?) -> String {
        switch source {
        case let .attachment(id): "a|\(id)"
        case let .projectFile(project, path): "p|\(project)|\(path)"
        case let .toolSnapshot(path, _): "snapshot|\(path)"
        case let .url(raw): raw.count > 256 ? "uh|\(projectId ?? "")|\(raw.hashValue)" : "u|\(projectId ?? "")|\(raw)"
        case let .local(data): "l|\(data.hashValue)"
        }
    }

    /// `hashValue` changes between launches: those keys mean nothing to the next one.
    private static func remembers(_ key: String) -> Bool { !key.hasPrefix("uh|") && !key.hasPrefix("l|") }

    /// The size of an image loaded in this launch; `.zero` when it could not be read.
    static func size(_ key: String) -> CGSize? {
        lock.lock()
        defer { lock.unlock() }
        return sizes[key]
    }

    /// The size the image had when it was last loaded, in this launch or an earlier one; it may have
    /// changed since (a project file), so a layout that uses it still waits for the image.
    static func remembered(_ key: String) -> CGSize? {
        guard remembers(key), let value = memory.value(stableHash(key)), value.count >= 2, value[0] > 0, value[1] > 0 else { return nil }
        return CGSize(width: value[0], height: value[1])
    }

    static func store(_ key: String, _ size: CGSize) {
        lock.lock()
        let known = sizes[key] != nil
        sizes[key] = size
        lock.unlock()
        if size.width > 0, size.height > 0, remembers(key) { memory.store(stableHash(key), [Double(size.width), Double(size.height)]) }
        if !known { TranscriptResources.ready("image:\(key)") }
    }

    static func fail(_ key: String) {
        store(key, .zero)
    }
}

/// Measured sizes (images, diagrams, formulas) kept across launches in the caches folder, so a
/// conversation opened again lays out at its final heights before anything has loaded. Readable
/// from any thread; failures are never stored, so a passing network error does not outlive itself.
final class SizeMemory: @unchecked Sendable {
    private let lock = NSLock()
    private let file: URL?
    private let limit: Int
    /// Each value ends with the order it was stored in, which decides what goes when full.
    private var values: [String: [Double]] = [:]
    private var loaded = false
    private var counter: Double = 0
    private var saving = false
    private static let queue = DispatchQueue(label: "io.github.riffable.transcript.sizes", qos: .utility)

    init(name: String, limit: Int) {
        file = Self.location(name)
        self.limit = limit
    }

    private static func location(_ name: String) -> URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Riffet", isDirectory: true)
            .appendingPathComponent("\(name).plist")
    }

    /// Deletes a memory no longer used, off the calling thread.
    static func remove(name: String) {
        guard let file = location(name) else { return }
        queue.async { try? FileManager.default.removeItem(at: file) }
    }

    func value(_ key: String) -> [Double]? {
        lock.lock()
        defer { lock.unlock() }
        loadIfNeeded()
        guard let stored = values[key], stored.count > 1 else { return nil }
        return Array(stored.dropLast())
    }

    func store(_ key: String, _ value: [Double]) {
        lock.lock()
        defer { lock.unlock() }
        loadIfNeeded()
        if let stored = values[key], Array(stored.dropLast()) == value { return }
        counter += 1
        values[key] = value + [counter]
        if values.count > limit {
            // The most recently measured three quarters stay.
            let kept = values.sorted { ($0.value.last ?? 0) > ($1.value.last ?? 0) }.prefix(limit * 3 / 4)
            values = Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) })
        }
        scheduleSave()
    }

    /// Called with the lock held.
    private func loadIfNeeded() {
        guard !loaded else { return }
        loaded = true
        guard let file, let data = try? Data(contentsOf: file),
              let stored = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: [Double]] else { return }
        values = stored
        counter = stored.values.compactMap(\.last).max() ?? 0
    }

    /// Called with the lock held; writes a moment later, once for a burst of stores.
    private func scheduleSave() {
        guard !saving, file != nil else { return }
        saving = true
        Self.queue.asyncAfter(deadline: .now() + 2) { [self] in
            lock.lock()
            let snapshot = values
            saving = false
            lock.unlock()
            guard let file, let data = try? PropertyListSerialization.data(fromPropertyList: snapshot, format: .binary, options: 0) else { return }
            try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: file, options: .atomic)
        }
    }
}

/// A hash of [string] that is the same in every launch (FNV-1a over its UTF-8, with its length),
/// unlike `hashValue`: keys of sizes kept across launches.
func stableHash(_ string: String) -> String {
    var hash: UInt64 = 0xcbf2_9ce4_8422_2325
    var copy = string
    let count = copy.withUTF8 { bytes -> Int in
        for byte in bytes { hash = (hash ^ UInt64(byte)) &* 0x0000_0100_0000_01b3 }
        return bytes.count
    }
    return "\(String(hash, radix: 36))-\(count)"
}

/// Metadata recovered for id-only receipts. Immutable values are safe on the layout queue.
enum TranscriptAttachments {
    struct Metadata {
        let name: String
        let mimeType: String
        let size: Int64
    }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var values: [String: Metadata] = [:]

    static func metadata(_ id: String) -> Metadata? {
        lock.lock()
        defer { lock.unlock() }
        return values[id]
    }

    static func store(_ id: String, name: String, mimeType: String, size: Int64) {
        lock.lock()
        values[id] = Metadata(name: name, mimeType: mimeType, size: size)
        lock.unlock()
    }
}
