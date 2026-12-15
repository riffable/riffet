import Foundation

// Zero-dependency Little-Endian binary wire decoders for `riffet-prose`:
//   - `RPRS` v1 (`ProseWireReader.decodeDocument`)
//   - `RPHL` v1 (`ProseWireReader.decodeHighlight`)
//   - `RPMT` v1 (`ProseWireReader.decodeMathScene`)
//
// Byte layout matches `crates/riffet-prose/src/ir.rs`, `crates/riffet-prose/src/wire.rs`,
// and `packages/timeline/src/prose/wire.ts` verbatim. Shared between macOS and iOS.

// MARK: - Flags & Discriminants

struct ProseParseFlags: OptionSet, Hashable, Sendable {
    let rawValue: UInt32

    static let streaming        = ProseParseFlags(rawValue: 1 << 0)
    static let highlightCode    = ProseParseFlags(rawValue: 1 << 1)
    static let mathLayout       = ProseParseFlags(rawValue: 1 << 2)
    static let wordDiff         = ProseParseFlags(rawValue: 1 << 3)
    static let userQuoteChip    = ProseParseFlags(rawValue: 1 << 4)
    static let extractArtifacts = ProseParseFlags(rawValue: 1 << 5)

    static let `default`: ProseParseFlags = [.highlightCode, .mathLayout, .wordDiff, .extractArtifacts]
}

struct ProseInlineStyle: OptionSet, Hashable, Sendable {
    let rawValue: UInt8

    static let strong        = ProseInlineStyle(rawValue: 1 << 0)
    static let emphasis      = ProseInlineStyle(rawValue: 1 << 1)
    static let strikethrough = ProseInlineStyle(rawValue: 1 << 2)
    static let nonCopyable   = ProseInlineStyle(rawValue: 1 << 3)
}

struct ProseBlockFlags: OptionSet, Hashable, Sendable {
    let rawValue: UInt8

    static let fenceOpen        = ProseBlockFlags(rawValue: 1 << 0)
    static let firstInListItem  = ProseBlockFlags(rawValue: 1 << 1)
    static let tightSpacing     = ProseBlockFlags(rawValue: 1 << 2)
    static let settled          = ProseBlockFlags(rawValue: 1 << 3)
    static let tightListItem    = ProseBlockFlags(rawValue: 1 << 4)
    static let quoteGroupStart  = ProseBlockFlags(rawValue: 1 << 5)
    static let listGroupStart   = ProseBlockFlags(rawValue: 1 << 6)
    static let quoteInsideList  = ProseBlockFlags(rawValue: 1 << 7)
}

struct ProseCodeFlags: OptionSet, Hashable, Sendable {
    let rawValue: UInt8

    static let markdownPreviewable = ProseCodeFlags(rawValue: 1 << 0)
    static let htmlSvgPreviewable  = ProseCodeFlags(rawValue: 1 << 1)
}

/// Semantic syntax role indexed by wire discriminant `0...16`.
/// Matches `SyntaxRole` in `crates/riffet-prose/src/ir.rs`.
enum ProseSyntaxRole: UInt8, CaseIterable, Hashable, Sendable {
    case plain = 0
    case comment = 1
    case keyword = 2
    case string = 3
    case number = 4
    case constant = 5
    case declaration = 6
    case type = 7
    case property = 8
    case namespace = 9
    case tag = 10
    case attribute = 11
    case annotation = 12
    case escape = 13
    case heading = 14
    case punctuation = 15
    case link = 16

    var cssName: String {
        switch self {
        case .plain: "fg"
        case .comment: "comment"
        case .keyword: "keyword"
        case .string: "string"
        case .number: "number"
        case .constant: "constant"
        case .declaration: "declaration"
        case .type: "type"
        case .property: "property"
        case .namespace: "namespace"
        case .tag: "tag"
        case .attribute: "attribute"
        case .annotation: "annotation"
        case .escape: "escape"
        case .heading: "heading"
        case .punctuation: "punctuation"
        case .link: "link"
        }
    }
}

enum ProseWidthClass: UInt8, Hashable, Sendable {
    case prose = 0
    case wide = 1
    case full = 2
}

enum ProseListMarkerKind: UInt8, Hashable, Sendable {
    case none = 0
    case bullet = 1
    case ordered = 2
    case taskUnchecked = 3
    case taskChecked = 4
}

enum ProseTableAlign: UInt8, Hashable, Sendable {
    case none = 0
    case left = 1
    case center = 2
    case right = 3
}

enum ProseCalloutTone: UInt8, Hashable, Sendable {
    case note = 0
    case tip = 1
    case important = 2
    case warning = 3
    case caution = 4
}

enum ProseMetricTone: UInt8, Hashable, Sendable {
    case neutral = 0
    case accent = 1
    case success = 2
    case warning = 3
    case danger = 4
}

enum ProseStepStatus: UInt8, Hashable, Sendable {
    case done = 0
    case active = 1
    case pending = 2
    case error = 3
}

enum ProseLinkKind: UInt8, Hashable, Sendable {
    case web = 0
    case file = 1
    case text = 2
    case artifact = 3
}

enum ProseDiffLineKind: UInt8, Hashable, Sendable {
    case context = 0
    case add = 1
    case delete = 2
    case hunk = 3
    case meta = 4
}

enum ProseMathGlyphStyle: UInt8, Hashable, Sendable {
    case roman = 0
    case italic = 1
    case bold = 2
    case boldItalic = 3
    case mono = 4
    case blackboard = 5
    case `operator` = 6
}

// MARK: - Canonical Flat IR Models

struct ProseHighlightToken: Hashable, Sendable {
    let byteLen: UInt16
    let role: ProseSyntaxRole
    let italic: Bool
}

struct ProseHighlightedLines: Equatable, Sendable {
    let language: String
    let lines: [[ProseHighlightToken]]
}

struct ProseMathGlyph: Equatable, Sendable {
    let x: Float
    let y: Float
    let scale: Float
    let style: ProseMathGlyphStyle
    let text: String
}

struct ProseMathRule: Equatable, Sendable {
    let x: Float
    let y: Float
    let w: Float
    let h: Float
}

struct ProseMathPoint: Equatable, Hashable, Sendable {
    let x: Float
    let y: Float
}

struct ProseMathPath: Equatable, Sendable {
    let strokeWidth: Float
    let points: [ProseMathPoint]
}

/// Offline vector math drawing commands in `em` units relative to top-left origin `(0, 0)`
/// with baseline at `y = ascent` (total height = `ascent + descent`).
struct ProseMathScene: Equatable, Sendable {
    let supported: Bool
    let width: Float
    let ascent: Float
    let descent: Float
    let glyphs: [ProseMathGlyph]
    let rules: [ProseMathRule]
    let paths: [ProseMathPath]
}

enum ProseInlinePayload: Equatable, Sendable {
    case text
    case code(filePath: String?, fileLine: UInt32)
    case link(href: String, kind: ProseLinkKind, filePath: String?, fileLine: UInt32, title: String)
    case mathInline(tex: String, scene: ProseMathScene?)
    case imageInline(alt: String, src: String, isLocal: Bool, localPath: String)
    case kbd
    case sup
    case sub
    case lineBreak(hard: Bool)
    case footnoteRef(label: String, index: UInt32)
    case citation(id: String, label: String, url: String)
    case mention(mentionKind: UInt8, target: String)
}

struct ProseInlineRun: Equatable, Sendable {
    let style: ProseInlineStyle
    let srcUtf16Start: UInt32
    let srcUtf16End: UInt32
    let visUtf16Start: UInt32
    let visUtf16End: UInt32
    let text: String
    let payload: ProseInlinePayload
}

struct ProseTableColumnSpec: Equatable, Hashable, Sendable {
    let align: ProseTableAlign
    let isShort: Bool
    /// Rounded tenths of `em` (e.g. `124` = `12.4em`), or `0` when unconstrained.
    let minEmX10: UInt16
}

struct ProseTableCell: Equatable, Sendable {
    let isShort: Bool
    let runs: [ProseInlineRun]
}

struct ProseWordSpan: Equatable, Hashable, Sendable {
    let start: UInt16
    let end: UInt16
}

struct ProseDiffLine: Equatable, Sendable {
    let kind: ProseDiffLineKind
    let oldNo: UInt32
    let newNo: UInt32
    let text: String
    /// UTF-16 character spans within `text` for inline word-level diff emphasis.
    let wordSpans: [ProseWordSpan]
}

struct ProseTabItem: Equatable, Sendable {
    let label: String
    let blocks: [ProseDisplayBlock]
}

struct ProseMetricItem: Equatable, Hashable, Sendable {
    let label: String
    let value: String
    let delta: String
    let tone: ProseMetricTone
}

struct ProseStepItem: Equatable, Sendable {
    let status: ProseStepStatus
    let title: String
    let detail: [ProseInlineRun]
}

struct ProseFootnoteItem: Equatable, Sendable {
    let label: String
    let index: UInt32
    let runs: [ProseInlineRun]
}

enum ProseBlockPayload: Equatable, Sendable {
    case prose(runs: [ProseInlineRun])
    case heading(level: UInt8, ordinal: UInt32, slug: String, runs: [ProseInlineRun])
    case code(
        lang: String,
        info: String,
        code: String,
        citePath: String?,
        citeStart: UInt32,
        citeEnd: UInt32,
        codeFlags: ProseCodeFlags,
        highlightLines: [[ProseHighlightToken]]
    )
    case diff(path: String, added: UInt32, removed: UInt32, lines: [ProseDiffLine])
    case table(columns: [ProseTableColumnSpec], rows: [[ProseTableCell]])
    case mathBlock(tex: String, scene: ProseMathScene?)
    case diagram(engine: String, source: String)
    case image(alt: String, src: String, title: String, isLocal: Bool, localPath: String)
    case callout(tone: ProseCalloutTone, title: String, blocks: [ProseDisplayBlock])
    case details(openDefault: Bool, summary: [ProseInlineRun], blocks: [ProseDisplayBlock])
    case tabs(tabs: [ProseTabItem])
    case metrics(title: String, items: [ProseMetricItem])
    case steps(items: [ProseStepItem])
    case artifact(path: String, title: String, wide: Bool, href: String)
    case quoteChip(preview: String, fullText: String, runs: [ProseInlineRun])
    case rule
    case footnoteSection(items: [ProseFootnoteItem])
}

struct ProseDisplayBlock: Identifiable, Equatable, Sendable {
    let id: UInt64
    let hash: UInt64
    let widthClass: ProseWidthClass
    let quoteDepth: UInt8
    let listDepth: UInt8
    let listMarkerKind: ProseListMarkerKind
    let listOrder: UInt32
    let flags: ProseBlockFlags
    let srcUtf16Start: UInt32
    let srcUtf16End: UInt32
    let visUtf16Start: UInt32
    let visUtf16End: UInt32
    let payload: ProseBlockPayload
}

struct ProseHeadingEntry: Identifiable, Equatable, Hashable, Sendable {
    var id: String { "\(blockId)-\(ordinal)" }
    let level: UInt8
    let ordinal: UInt32
    let blockId: UInt64
    let visUtf16: UInt32
    let srcUtf16: UInt32
    let title: String
    let slug: String
}

struct ProseFootnoteDef: Identifiable, Equatable, Hashable, Sendable {
    var id: UInt32 { index }
    let index: UInt32
    let label: String
    let text: String
}

struct ProseDocument: Equatable, Sendable {
    let version: UInt16
    let flags: ProseParseFlags
    let settledPrefixBlocks: UInt32
    let visibleText: String
    let blocks: [ProseDisplayBlock]
    let headings: [ProseHeadingEntry]
    let footnotes: [ProseFootnoteDef]
}

/// Share-image excerpt result returned by `riffet_prose_excerpt` (JSON camelCase).
struct ProseExcerptResult: Codable, Equatable, Sendable {
    let source: String
    let total: UInt32?
    let prefersWide: Bool
}

/// Cross-block selection slice returned by `riffet_prose_slice_selection` (JSON camelCase).
struct ProseSelectionSlice: Codable, Equatable, Sendable {
    let plain: String
    let markdownQuote: String
    let insideCodeLang: String?
}

// MARK: - Wire Error

enum ProseWireError: Error, Equatable, Sendable {
    case bufferTooShort
    case invalidMagic
    case unsupportedVersion(UInt16)
    case outOfBounds
    case unknownInlineKind(UInt8)
    case nestingDepthExceeded
}

// MARK: - Zero-Allocation Little-Endian Cursor Decoder

enum ProseWireReader {
    private static let rprsHeaderBytes = 52
    private static let rphlHeaderBytes = 16
    private static let rpmtHeaderBytes = 16
    private static let displayBlockHeaderBytes = 48
    private static let wireVersionV1: UInt16 = 1
    private static let maxBlockNestingDepth = 32

    private struct Cursor {
        let base: UnsafeRawBufferPointer
        var pos: Int
        let limit: Int
        let strPool: UnsafeRawBufferPointer

        @inline(__always)
        private func ensure(_ bytes: Int) throws {
            guard bytes >= 0, bytes <= limit - pos else {
                throw ProseWireError.outOfBounds
            }
        }

        @inline(__always)
        mutating func skip(_ bytes: Int) throws {
            try ensure(bytes)
            pos += bytes
        }

        @inline(__always)
        mutating func u8() throws -> UInt8 {
            try ensure(1)
            let v = base.loadUnaligned(fromByteOffset: pos, as: UInt8.self)
            pos += 1
            return v
        }

        @inline(__always)
        mutating func u16() throws -> UInt16 {
            try ensure(2)
            let v = UInt16(littleEndian: base.loadUnaligned(fromByteOffset: pos, as: UInt16.self))
            pos += 2
            return v
        }

        @inline(__always)
        mutating func u32() throws -> UInt32 {
            try ensure(4)
            let v = UInt32(littleEndian: base.loadUnaligned(fromByteOffset: pos, as: UInt32.self))
            pos += 4
            return v
        }

        @inline(__always)
        mutating func u64() throws -> UInt64 {
            try ensure(8)
            let v = UInt64(littleEndian: base.loadUnaligned(fromByteOffset: pos, as: UInt64.self))
            pos += 8
            return v
        }

        @inline(__always)
        mutating func f32() throws -> Float {
            Float(bitPattern: try u32())
        }

        @inline(__always)
        mutating func strRef() throws -> String {
            let off = Int(try u32())
            let len = Int(try u32())
            if len == 0 { return "" }
            guard off >= 0, len >= 0, off <= strPool.count, len <= strPool.count - off else {
                throw ProseWireError.outOfBounds
            }
            return decodeUTF8(strPool, offset: off, length: len)
        }
    }

    @inline(__always)
    private static func decodeUTF8(_ buffer: UnsafeRawBufferPointer, offset: Int, length: Int) -> String {
        guard length > 0, let baseAddress = buffer.baseAddress else { return "" }
        let start = baseAddress.advanced(by: offset).assumingMemoryBound(to: UInt8.self)
        return String(decoding: UnsafeBufferPointer(start: start, count: length), as: UTF8.self)
    }

    @inline(__always)
    private static func checkMagic(_ buf: UnsafeRawBufferPointer, _ m0: UInt8, _ m1: UInt8, _ m2: UInt8, _ m3: UInt8) throws {
        guard buf.count >= 4,
              buf[0] == m0, buf[1] == m1, buf[2] == m2, buf[3] == m3 else {
            throw ProseWireError.invalidMagic
        }
    }

    @inline(__always)
    private static func sliceBuffer(_ buf: UnsafeRawBufferPointer, offset: Int, length: Int) throws -> UnsafeRawBufferPointer {
        guard offset >= 0, length >= 0, offset <= buf.count, length <= buf.count - offset else {
            throw ProseWireError.outOfBounds
        }
        guard length > 0, let baseAddress = buf.baseAddress else {
            return UnsafeRawBufferPointer(start: nil, count: 0)
        }
        return UnsafeRawBufferPointer(start: baseAddress.advanced(by: offset), count: length)
    }

    // MARK: Public Decoding Entry Points

    /// Decodes an `RPRS` v1 binary buffer into a `ProseDocument`, or `nil` if malformed.
    static func decodeDocument(_ data: Data) -> ProseDocument? {
        data.withUnsafeBytes { decodeDocument($0) }
    }

    /// Zero-copy `RPRS` v1 decoder directly over an `UnsafeRawBufferPointer`.
    static func decodeDocument(_ buffer: UnsafeRawBufferPointer) -> ProseDocument? {
        try? decodeDocumentOrThrow(buffer)
    }

    /// Decodes an `RPHL` v1 binary buffer into syntax-highlighted lines, or `nil` if malformed.
    static func decodeHighlight(_ data: Data) -> ProseHighlightedLines? {
        data.withUnsafeBytes { decodeHighlight($0) }
    }

    /// Zero-copy `RPHL` v1 decoder directly over an `UnsafeRawBufferPointer`.
    static func decodeHighlight(_ buffer: UnsafeRawBufferPointer) -> ProseHighlightedLines? {
        try? decodeHighlightOrThrow(buffer)
    }

    /// Decodes an `RPMT` v1 binary buffer into an offline vector `ProseMathScene`, or `nil` if malformed.
    static func decodeMathScene(_ data: Data) -> ProseMathScene? {
        data.withUnsafeBytes { decodeMathScene($0) }
    }

    /// Zero-copy `RPMT` v1 decoder directly over an `UnsafeRawBufferPointer`.
    static func decodeMathScene(_ buffer: UnsafeRawBufferPointer) -> ProseMathScene? {
        try? decodeMathSceneOrThrow(buffer)
    }

    // MARK: Throwing Decoders

    static func decodeDocumentOrThrow(_ buf: UnsafeRawBufferPointer) throws -> ProseDocument {
        guard buf.count >= rprsHeaderBytes else {
            throw ProseWireError.bufferTooShort
        }
        try checkMagic(buf, 0x52, 0x50, 0x52, 0x53) // "RPRS"

        let emptyPool = UnsafeRawBufferPointer(start: nil, count: 0)
        var header = Cursor(base: buf, pos: 4, limit: rprsHeaderBytes, strPool: emptyPool)
        let version = try header.u16()
        guard version == wireVersionV1 else {
            throw ProseWireError.unsupportedVersion(version)
        }
        let flagsRaw = try header.u16()
        let settledPrefixBlocks = try header.u32()
        let blockCount = Int(try header.u32())
        let headingCount = Int(try header.u32())
        let footnoteCount = Int(try header.u32())
        let visibleTextOff = Int(try header.u32())
        let visibleTextLen = Int(try header.u32())
        let blocksOff = Int(try header.u32())
        let headingsOff = Int(try header.u32())
        let footnotesOff = Int(try header.u32())
        let strPoolOff = Int(try header.u32())
        let strPoolLen = Int(try header.u32())

        let strPool = try sliceBuffer(buf, offset: strPoolOff, length: strPoolLen)
        guard blocksOff <= buf.count, headingsOff <= buf.count, footnotesOff <= buf.count else {
            throw ProseWireError.outOfBounds
        }

        let visibleText: String
        if visibleTextLen == 0 {
            visibleText = ""
        } else if visibleTextOff >= rprsHeaderBytes,
                  visibleTextOff <= blocksOff,
                  visibleTextLen <= blocksOff - visibleTextOff {
            visibleText = decodeUTF8(buf, offset: visibleTextOff, length: visibleTextLen)
        } else if visibleTextOff <= strPoolLen,
                  visibleTextLen <= strPoolLen - visibleTextOff {
            visibleText = decodeUTF8(strPool, offset: visibleTextOff, length: visibleTextLen)
        } else if visibleTextOff >= rprsHeaderBytes,
                  visibleTextOff <= buf.count,
                  visibleTextLen <= buf.count - visibleTextOff {
            visibleText = decodeUTF8(buf, offset: visibleTextOff, length: visibleTextLen)
        } else {
            throw ProseWireError.outOfBounds
        }

        let blocksLimit = headingsOff >= blocksOff ? headingsOff : buf.count
        var blocksCursor = Cursor(base: buf, pos: blocksOff, limit: blocksLimit, strPool: strPool)
        let blocks = try readDisplayBlocks(&blocksCursor, count: blockCount, depth: 0)

        let headingsLimit = footnotesOff >= headingsOff ? footnotesOff : buf.count
        var headingsCursor = Cursor(base: buf, pos: headingsOff, limit: headingsLimit, strPool: strPool)
        var headings: [ProseHeadingEntry] = []
        headings.reserveCapacity(min(headingCount, max(0, (headingsLimit - headingsOff) / 40)))
        for _ in 0..<headingCount {
            let level = try headingsCursor.u8()
            try headingsCursor.skip(3) // pad[3]
            let ordinal = try headingsCursor.u32()
            let blockId = try headingsCursor.u64()
            let visUtf16 = try headingsCursor.u32()
            let srcUtf16 = try headingsCursor.u32()
            let title = try headingsCursor.strRef()
            let slug = try headingsCursor.strRef()
            headings.append(ProseHeadingEntry(
                level: level,
                ordinal: ordinal,
                blockId: blockId,
                visUtf16: visUtf16,
                srcUtf16: srcUtf16,
                title: title,
                slug: slug
            ))
        }

        let footnotesLimit = strPoolOff >= footnotesOff ? strPoolOff : buf.count
        var footnotesCursor = Cursor(base: buf, pos: footnotesOff, limit: footnotesLimit, strPool: strPool)
        var footnotes: [ProseFootnoteDef] = []
        footnotes.reserveCapacity(min(footnoteCount, max(0, (footnotesLimit - footnotesOff) / 20)))
        for _ in 0..<footnoteCount {
            let index = try footnotesCursor.u32()
            let label = try footnotesCursor.strRef()
            let text = try footnotesCursor.strRef()
            footnotes.append(ProseFootnoteDef(index: index, label: label, text: text))
        }

        return ProseDocument(
            version: version,
            flags: ProseParseFlags(rawValue: UInt32(flagsRaw)),
            settledPrefixBlocks: settledPrefixBlocks,
            visibleText: visibleText,
            blocks: blocks,
            headings: headings,
            footnotes: footnotes
        )
    }

    static func decodeHighlightOrThrow(_ buf: UnsafeRawBufferPointer) throws -> ProseHighlightedLines {
        guard buf.count >= rphlHeaderBytes else {
            throw ProseWireError.bufferTooShort
        }
        try checkMagic(buf, 0x52, 0x50, 0x48, 0x4C) // "RPHL"

        let emptyPool = UnsafeRawBufferPointer(start: nil, count: 0)
        var header = Cursor(base: buf, pos: 4, limit: rphlHeaderBytes, strPool: emptyPool)
        let version = try header.u16()
        guard version == wireVersionV1 else {
            throw ProseWireError.unsupportedVersion(version)
        }
        try header.skip(2) // reserved
        let langLen = Int(try header.u32())
        let lineCount = Int(try header.u32())

        guard langLen <= buf.count - rphlHeaderBytes else {
            throw ProseWireError.outOfBounds
        }
        let langEnd = rphlHeaderBytes + langLen
        let language = decodeUTF8(buf, offset: rphlHeaderBytes, length: langLen)

        var cursor = Cursor(base: buf, pos: langEnd, limit: buf.count, strPool: emptyPool)
        let lines = try readHighlightLines(&cursor, lineCount: lineCount)
        return ProseHighlightedLines(language: language, lines: lines)
    }

    static func decodeMathSceneOrThrow(_ buf: UnsafeRawBufferPointer) throws -> ProseMathScene {
        guard buf.count >= rpmtHeaderBytes else {
            throw ProseWireError.bufferTooShort
        }
        try checkMagic(buf, 0x52, 0x50, 0x4D, 0x54) // "RPMT"

        let emptyPool = UnsafeRawBufferPointer(start: nil, count: 0)
        var header = Cursor(base: buf, pos: 4, limit: rpmtHeaderBytes, strPool: emptyPool)
        let version = try header.u16()
        guard version == wireVersionV1 else {
            throw ProseWireError.unsupportedVersion(version)
        }
        try header.skip(2) // reserved
        let strPoolOff = Int(try header.u32())
        let strPoolLen = Int(try header.u32())

        guard strPoolOff >= rpmtHeaderBytes else {
            throw ProseWireError.outOfBounds
        }
        let strPool = try sliceBuffer(buf, offset: strPoolOff, length: strPoolLen)
        var cursor = Cursor(base: buf, pos: rpmtHeaderBytes, limit: strPoolOff, strPool: strPool)
        return try readMathScenePayload(&cursor)
    }

    // MARK: Section Readers

    private static func readHighlightLines(_ c: inout Cursor, lineCount: Int) throws -> [[ProseHighlightToken]] {
        var lines: [[ProseHighlightToken]] = []
        lines.reserveCapacity(min(lineCount, max(0, (c.limit - c.pos) / 2)))
        for _ in 0..<lineCount {
            let tokCount = Int(try c.u16())
            var tokens: [ProseHighlightToken] = []
            tokens.reserveCapacity(min(tokCount, max(0, (c.limit - c.pos) / 3)))
            for _ in 0..<tokCount {
                let byteLen = try c.u16()
                let roleStyle = try c.u8()
                let role = ProseSyntaxRole(rawValue: roleStyle & 0x1F) ?? .plain
                let italic = (roleStyle & 0x20) != 0
                tokens.append(ProseHighlightToken(byteLen: byteLen, role: role, italic: italic))
            }
            lines.append(tokens)
        }
        return lines
    }

    private static func readMathScenePayload(_ c: inout Cursor) throws -> ProseMathScene {
        let supported = (try c.u8()) != 0
        let width = try c.f32()
        let ascent = try c.f32()
        let descent = try c.f32()

        let glyphCount = Int(try c.u16())
        var glyphs: [ProseMathGlyph] = []
        glyphs.reserveCapacity(min(glyphCount, max(0, (c.limit - c.pos) / 21)))
        for _ in 0..<glyphCount {
            let x = try c.f32()
            let y = try c.f32()
            let scale = try c.f32()
            let styleId = try c.u8()
            let text = try c.strRef()
            glyphs.append(ProseMathGlyph(
                x: x,
                y: y,
                scale: scale,
                style: ProseMathGlyphStyle(rawValue: styleId) ?? .roman,
                text: text
            ))
        }

        let ruleCount = Int(try c.u16())
        var rules: [ProseMathRule] = []
        rules.reserveCapacity(min(ruleCount, max(0, (c.limit - c.pos) / 16)))
        for _ in 0..<ruleCount {
            let x = try c.f32()
            let y = try c.f32()
            let w = try c.f32()
            let h = try c.f32()
            rules.append(ProseMathRule(x: x, y: y, w: w, h: h))
        }

        let pathCount = Int(try c.u16())
        var paths: [ProseMathPath] = []
        paths.reserveCapacity(min(pathCount, max(0, (c.limit - c.pos) / 6)))
        for _ in 0..<pathCount {
            let strokeWidth = try c.f32()
            let ptCount = Int(try c.u16())
            var points: [ProseMathPoint] = []
            points.reserveCapacity(min(ptCount, max(0, (c.limit - c.pos) / 8)))
            for _ in 0..<ptCount {
                let x = try c.f32()
                let y = try c.f32()
                points.append(ProseMathPoint(x: x, y: y))
            }
            paths.append(ProseMathPath(strokeWidth: strokeWidth, points: points))
        }

        return ProseMathScene(
            supported: supported,
            width: width,
            ascent: ascent,
            descent: descent,
            glyphs: glyphs,
            rules: rules,
            paths: paths
        )
    }

    private static func readInlineRuns(_ c: inout Cursor) throws -> [ProseInlineRun] {
        let count = Int(try c.u32())
        var runs: [ProseInlineRun] = []
        runs.reserveCapacity(min(count, max(0, (c.limit - c.pos) / 26)))
        for _ in 0..<count {
            let kind = try c.u8()
            let style = ProseInlineStyle(rawValue: try c.u8())
            let srcUtf16Start = try c.u32()
            let srcUtf16End = try c.u32()
            let visUtf16Start = try c.u32()
            let visUtf16End = try c.u32()
            let text = try c.strRef()

            let payload: ProseInlinePayload
            switch kind {
            case 0:
                payload = .text
            case 1:
                let hasFile = (try c.u8()) != 0
                let filePath = try c.strRef()
                let fileLine = try c.u32()
                payload = .code(filePath: hasFile ? filePath : nil, fileLine: fileLine)
            case 2:
                let href = try c.strRef()
                let linkKindId = try c.u8()
                let hasFile = (try c.u8()) != 0
                let filePath = try c.strRef()
                let fileLine = try c.u32()
                let title = try c.strRef()
                payload = .link(
                    href: href,
                    kind: ProseLinkKind(rawValue: linkKindId) ?? .web,
                    filePath: hasFile ? filePath : nil,
                    fileLine: fileLine,
                    title: title
                )
            case 3:
                let tex = try c.strRef()
                let hasScene = (try c.u8()) != 0
                let scene = hasScene ? try readMathScenePayload(&c) : nil
                payload = .mathInline(tex: tex, scene: scene)
            case 4:
                let alt = try c.strRef()
                let src = try c.strRef()
                let isLocal = (try c.u8()) != 0
                let localPath = try c.strRef()
                payload = .imageInline(alt: alt, src: src, isLocal: isLocal, localPath: localPath)
            case 5:
                payload = .kbd
            case 6:
                payload = .sup
            case 7:
                payload = .sub
            case 8:
                let hard = (try c.u8()) != 0
                payload = .lineBreak(hard: hard)
            case 9:
                let label = try c.strRef()
                let index = try c.u32()
                payload = .footnoteRef(label: label, index: index)
            case 10:
                let id = try c.strRef()
                let label = try c.strRef()
                let url = try c.strRef()
                payload = .citation(id: id, label: label, url: url)
            case 11:
                let mentionKind = try c.u8()
                let target = try c.strRef()
                payload = .mention(mentionKind: mentionKind, target: target)
            default:
                throw ProseWireError.unknownInlineKind(kind)
            }

            runs.append(ProseInlineRun(
                style: style,
                srcUtf16Start: srcUtf16Start,
                srcUtf16End: srcUtf16End,
                visUtf16Start: visUtf16Start,
                visUtf16End: visUtf16End,
                text: text,
                payload: payload
            ))
        }
        return runs
    }

    private static func readDisplayBlocks(_ c: inout Cursor, count: Int, depth: Int) throws -> [ProseDisplayBlock] {
        guard depth <= maxBlockNestingDepth else {
            throw ProseWireError.nestingDepthExceeded
        }
        var blocks: [ProseDisplayBlock] = []
        blocks.reserveCapacity(min(count, max(0, (c.limit - c.pos) / displayBlockHeaderBytes)))

        for _ in 0..<count {
            guard displayBlockHeaderBytes <= c.limit - c.pos else {
                throw ProseWireError.outOfBounds
            }
            let id = try c.u64()
            let hash = try c.u64()
            let kind = try c.u8()
            let widthClassId = try c.u8()
            let quoteDepth = try c.u8()
            let listDepth = try c.u8()
            let listMarkerKindId = try c.u8()
            let flagsRaw = try c.u8()
            try c.skip(2) // reserved: u16
            let listOrder = try c.u32()
            let srcUtf16Start = try c.u32()
            let srcUtf16End = try c.u32()
            let visUtf16Start = try c.u32()
            let visUtf16End = try c.u32()
            let payloadLen = Int(try c.u32())

            let payloadStart = c.pos
            guard payloadLen >= 0, payloadLen <= c.limit - payloadStart else {
                throw ProseWireError.outOfBounds
            }
            let payloadEnd = payloadStart + payloadLen
            var p = Cursor(base: c.base, pos: payloadStart, limit: payloadEnd, strPool: c.strPool)

            let payload: ProseBlockPayload?
            switch kind {
            case 0:
                payload = .prose(runs: try readInlineRuns(&p))
            case 1:
                let level = try p.u8()
                let ordinal = try p.u32()
                let slug = try p.strRef()
                let runs = try readInlineRuns(&p)
                payload = .heading(level: level, ordinal: ordinal, slug: slug, runs: runs)
            case 2:
                let lang = try p.strRef()
                let info = try p.strRef()
                let code = try p.strRef()
                let hasCite = (try p.u8()) != 0
                let citeStart = try p.u32()
                let citeEnd = try p.u32()
                let citePath = try p.strRef()
                let codeFlags = ProseCodeFlags(rawValue: try p.u8())
                let hlLineCount = Int(try p.u32())
                let highlightLines = try readHighlightLines(&p, lineCount: hlLineCount)
                payload = .code(
                    lang: lang,
                    info: info,
                    code: code,
                    citePath: hasCite ? citePath : nil,
                    citeStart: citeStart,
                    citeEnd: citeEnd,
                    codeFlags: codeFlags,
                    highlightLines: highlightLines
                )
            case 3:
                let path = try p.strRef()
                let added = try p.u32()
                let removed = try p.u32()
                let lineCount = Int(try p.u32())
                var lines: [ProseDiffLine] = []
                lines.reserveCapacity(min(lineCount, max(0, (p.limit - p.pos) / 19)))
                for _ in 0..<lineCount {
                    let lineKindId = try p.u8()
                    let oldNo = try p.u32()
                    let newNo = try p.u32()
                    let text = try p.strRef()
                    let spanCount = Int(try p.u16())
                    var wordSpans: [ProseWordSpan] = []
                    wordSpans.reserveCapacity(min(spanCount, max(0, (p.limit - p.pos) / 4)))
                    for _ in 0..<spanCount {
                        let s = try p.u16()
                        let e = try p.u16()
                        wordSpans.append(ProseWordSpan(start: s, end: e))
                    }
                    lines.append(ProseDiffLine(
                        kind: ProseDiffLineKind(rawValue: lineKindId) ?? .context,
                        oldNo: oldNo,
                        newNo: newNo,
                        text: text,
                        wordSpans: wordSpans
                    ))
                }
                payload = .diff(path: path, added: added, removed: removed, lines: lines)
            case 4:
                let colCount = Int(try p.u16())
                let rowCount = Int(try p.u32())
                var columns: [ProseTableColumnSpec] = []
                columns.reserveCapacity(min(colCount, max(0, (p.limit - p.pos) / 4)))
                for _ in 0..<colCount {
                    let alignId = try p.u8()
                    let isShort = (try p.u8()) != 0
                    let minEmX10 = try p.u16()
                    columns.append(ProseTableColumnSpec(
                        align: ProseTableAlign(rawValue: alignId) ?? .none,
                        isShort: isShort,
                        minEmX10: minEmX10
                    ))
                }
                var rows: [[ProseTableCell]] = []
                let minRowBytes = max(1, colCount * 5)
                rows.reserveCapacity(min(rowCount, max(0, (p.limit - p.pos) / minRowBytes)))
                for _ in 0..<rowCount {
                    var cells: [ProseTableCell] = []
                    cells.reserveCapacity(colCount)
                    for _ in 0..<colCount {
                        let isShort = (try p.u8()) != 0
                        let runs = try readInlineRuns(&p)
                        cells.append(ProseTableCell(isShort: isShort, runs: runs))
                    }
                    rows.append(cells)
                }
                payload = .table(columns: columns, rows: rows)
            case 5:
                let tex = try p.strRef()
                let hasScene = (try p.u8()) != 0
                let scene = hasScene ? try readMathScenePayload(&p) : nil
                payload = .mathBlock(tex: tex, scene: scene)
            case 6:
                let engine = try p.strRef()
                let source = try p.strRef()
                payload = .diagram(engine: engine, source: source)
            case 7:
                let alt = try p.strRef()
                let src = try p.strRef()
                let title = try p.strRef()
                let isLocal = (try p.u8()) != 0
                let localPath = try p.strRef()
                payload = .image(alt: alt, src: src, title: title, isLocal: isLocal, localPath: localPath)
            case 8:
                let toneId = try p.u8()
                let title = try p.strRef()
                let childCount = Int(try p.u32())
                let children = try readDisplayBlocks(&p, count: childCount, depth: depth + 1)
                payload = .callout(
                    tone: ProseCalloutTone(rawValue: toneId) ?? .note,
                    title: title,
                    blocks: children
                )
            case 9:
                let openDefault = (try p.u8()) != 0
                let summary = try readInlineRuns(&p)
                let childCount = Int(try p.u32())
                let children = try readDisplayBlocks(&p, count: childCount, depth: depth + 1)
                payload = .details(openDefault: openDefault, summary: summary, blocks: children)
            case 10:
                let tabCount = Int(try p.u16())
                var tabs: [ProseTabItem] = []
                tabs.reserveCapacity(min(tabCount, max(0, (p.limit - p.pos) / 12)))
                for _ in 0..<tabCount {
                    let label = try p.strRef()
                    let childCount = Int(try p.u32())
                    let children = try readDisplayBlocks(&p, count: childCount, depth: depth + 1)
                    tabs.append(ProseTabItem(label: label, blocks: children))
                }
                payload = .tabs(tabs: tabs)
            case 11:
                let title = try p.strRef()
                let itemCount = Int(try p.u16())
                var items: [ProseMetricItem] = []
                items.reserveCapacity(min(itemCount, max(0, (p.limit - p.pos) / 25)))
                for _ in 0..<itemCount {
                    let label = try p.strRef()
                    let value = try p.strRef()
                    let delta = try p.strRef()
                    let toneId = try p.u8()
                    items.append(ProseMetricItem(
                        label: label,
                        value: value,
                        delta: delta,
                        tone: ProseMetricTone(rawValue: toneId) ?? .neutral
                    ))
                }
                payload = .metrics(title: title, items: items)
            case 12:
                let itemCount = Int(try p.u16())
                var items: [ProseStepItem] = []
                items.reserveCapacity(min(itemCount, max(0, (p.limit - p.pos) / 13)))
                for _ in 0..<itemCount {
                    let statusId = try p.u8()
                    let title = try p.strRef()
                    let detail = try readInlineRuns(&p)
                    items.append(ProseStepItem(
                        status: ProseStepStatus(rawValue: statusId) ?? .pending,
                        title: title,
                        detail: detail
                    ))
                }
                payload = .steps(items: items)
            case 13:
                let path = try p.strRef()
                let title = try p.strRef()
                let wide = (try p.u8()) != 0
                let href = try p.strRef()
                payload = .artifact(path: path, title: title, wide: wide, href: href)
            case 14:
                let preview = try p.strRef()
                let fullText = try p.strRef()
                let runs = try readInlineRuns(&p)
                payload = .quoteChip(preview: preview, fullText: fullText, runs: runs)
            case 15:
                payload = .rule
            case 16:
                let itemCount = Int(try p.u16())
                var items: [ProseFootnoteItem] = []
                items.reserveCapacity(min(itemCount, max(0, (p.limit - p.pos) / 16)))
                for _ in 0..<itemCount {
                    let label = try p.strRef()
                    let index = try p.u32()
                    let runs = try readInlineRuns(&p)
                    items.append(ProseFootnoteItem(label: label, index: index, runs: runs))
                }
                payload = .footnoteSection(items: items)
            default:
                // Forward-compatible skip: advance past unknown block payload via payloadLen.
                payload = nil
            }

            c.pos = payloadEnd
            if let payload {
                blocks.append(ProseDisplayBlock(
                    id: id,
                    hash: hash,
                    widthClass: ProseWidthClass(rawValue: widthClassId) ?? .prose,
                    quoteDepth: quoteDepth,
                    listDepth: listDepth,
                    listMarkerKind: ProseListMarkerKind(rawValue: listMarkerKindId) ?? .none,
                    listOrder: listOrder,
                    flags: ProseBlockFlags(rawValue: flagsRaw),
                    srcUtf16Start: srcUtf16Start,
                    srcUtf16End: srcUtf16End,
                    visUtf16Start: visUtf16Start,
                    visUtf16End: visUtf16End,
                    payload: payload
                ))
            }
        }
        return blocks
    }
}
