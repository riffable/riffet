import Foundation
#if canImport(RiffetProseC)
import RiffetProseC
#endif

// Thread-safe Swift bridge over `RiffetProse.xcframework` (`RiffetProseC`).
// When the optional native XCFramework is not linked, every entry point returns `nil`
// and `isNativeAvailable` reports `false`, allowing the existing `swift-markdown`
// rendering pipeline to continue unaffected on both macOS and iOS.

/// RAII incremental streaming parser session backed by `riffet_prose_stream_*`.
/// Automatically releases the Rust stream handle in `deinit`.
final class ProseStreamSession: @unchecked Sendable {
    private let lock = NSLock()
    private var handle: UInt64

    init?(flags: ProseParseFlags = .default) {
        #if canImport(RiffetProseC)
        let raw = riffet_prose_stream_new(flags.rawValue)
        guard raw != 0 else { return nil }
        self.handle = raw
        #else
        self.handle = 0
        return nil
        #endif
    }

    var isOpen: Bool {
        lock.lock()
        defer { lock.unlock() }
        return handle != 0
    }

    /// Feeds the latest accumulated Markdown snapshot and decodes the canonical Flat IR.
    /// Settled prefix blocks retain identical `id` and `hash` values across streaming ticks.
    func update(_ markdown: String, isStreaming: Bool = true) -> ProseDocument? {
        #if canImport(RiffetProseC)
        lock.lock()
        let activeHandle = handle
        guard activeHandle != 0 else {
            lock.unlock()
            return nil
        }
        let streamingFlag: UInt32 = isStreaming ? 1 : 0
        let buf = ProseEngine.withUTF8Bytes(markdown) { ptr, len in
            riffet_prose_stream_update(activeHandle, ptr, len, streamingFlag)
        }
        lock.unlock()
        return ProseEngine.consumeWireBuffer(buf) { raw in
            ProseWireReader.decodeDocument(raw)
        }
        #else
        return nil
        #endif
    }

    /// Convenience for the final settled snapshot (`isStreaming: false`).
    func finish(_ markdown: String) -> ProseDocument? {
        update(markdown, isStreaming: false)
    }

    /// Releases the native stream handle deterministically ahead of `deinit`.
    func close() {
        #if canImport(RiffetProseC)
        lock.lock()
        let released = handle
        handle = 0
        lock.unlock()
        if released != 0 {
            riffet_prose_stream_free(released)
        }
        #endif
    }

    deinit {
        #if canImport(RiffetProseC)
        if handle != 0 {
            riffet_prose_stream_free(handle)
            handle = 0
        }
        #endif
    }
}

/// Thread-safe singleton facade for native `riffet-prose` operations on macOS and iOS.
final class ProseEngine: @unchecked Sendable {
    static let shared = ProseEngine()

    private final class MathLayoutCacheBox: @unchecked Sendable {
        let scene: ProseMathScene?
        init(_ scene: ProseMathScene?) { self.scene = scene }
    }

    private let mathLayoutCache: NSCache<NSString, MathLayoutCacheBox> = {
        let cache = NSCache<NSString, MathLayoutCacheBox>()
        cache.countLimit = 256
        return cache
    }()

    /// `true` when `RiffetProseC` (`RiffetProse.xcframework`) is linked into the current target.
    let isNativeAvailable: Bool

    /// Build fingerprint baked into the Rust static library, or `nil` when native engine is unavailable.
    let buildHash: String?

    private init() {
        #if canImport(RiffetProseC)
        self.isNativeAvailable = true
        let length = riffet_prose_build_hash_len()
        if length > 0, let cstr = riffet_prose_build_hash() {
            let bytes = UnsafeRawPointer(cstr).assumingMemoryBound(to: UInt8.self)
            self.buildHash = String(decoding: UnsafeBufferPointer(start: bytes, count: length), as: UTF8.self)
        } else {
            self.buildHash = nil
        }
        #else
        self.isNativeAvailable = false
        self.buildHash = nil
        #endif
    }

    /// Parses a complete Markdown document into the canonical `RPRS` v1 Flat IR.
    func parse(_ markdown: String, flags: ProseParseFlags = .default) -> ProseDocument? {
        #if canImport(RiffetProseC)
        let buf = Self.withUTF8Bytes(markdown) { ptr, len in
            riffet_prose_parse(ptr, len, flags.rawValue)
        }
        return Self.consumeWireBuffer(buf) { raw in
            ProseWireReader.decodeDocument(raw)
        }
        #else
        return nil
        #endif
    }

    /// Opens a stateful incremental streaming parser session (released automatically on `deinit`).
    func openStream(flags: ProseParseFlags = .default) -> ProseStreamSession? {
        ProseStreamSession(flags: flags)
    }

    /// Tokenizes a code snippet into 14-role semantic highlight lines (`RPHL` v1).
    func highlight(language: String, code: String) -> ProseHighlightedLines? {
        #if canImport(RiffetProseC)
        let buf = Self.withUTF8Bytes(language) { langPtr, langLen in
            Self.withUTF8Bytes(code) { codePtr, codeLen in
                riffet_prose_highlight(langPtr, langLen, codePtr, codeLen)
            }
        }
        return Self.consumeWireBuffer(buf) { raw in
            ProseWireReader.decodeHighlight(raw)
        }
        #else
        return nil
        #endif
    }

    /// Computes an offline vector `ProseMathScene` (`RPMT` v1) for a TeX expression,
    /// backed by a bounded 256-entry `NSCache` so SwiftUI `body` passes never repeat FFI work.
    func mathLayout(_ tex: String, displayMode: Bool) -> ProseMathScene? {
        #if canImport(RiffetProseC)
        let cacheKey = "\(displayMode ? "D" : "I"):\(tex)" as NSString
        if let cached = mathLayoutCache.object(forKey: cacheKey) {
            return cached.scene
        }
        let mode: UInt32 = displayMode ? 1 : 0
        let buf = Self.withUTF8Bytes(tex) { ptr, len in
            riffet_prose_math_layout(ptr, len, mode)
        }
        let decoded = Self.consumeWireBuffer(buf) { raw in
            ProseWireReader.decodeMathScene(raw)
        }
        mathLayoutCache.setObject(MathLayoutCacheBox(decoded), forKey: cacheKey)
        return decoded
        #else
        return nil
        #endif
    }

    /// Extracts canonical visible plain text matching `ProseDocument.visibleText`.
    func visibleText(_ markdown: String) -> String? {
        #if canImport(RiffetProseC)
        let buf = Self.withUTF8Bytes(markdown) { ptr, len in
            riffet_prose_visible_text(ptr, len)
        }
        defer { riffet_prose_free_buf(buf.ptr, buf.len, buf.cap) }
        guard let ptr = buf.ptr else { return nil }
        if buf.len == 0 { return "" }
        return String(decoding: UnsafeBufferPointer(start: UnsafePointer(ptr), count: buf.len), as: UTF8.self)
        #else
        return nil
        #endif
    }

    /// Computes a bounded share-image excerpt preserving whole blocks and syntax balance.
    func excerpt(_ markdown: String, maxVisible: UInt32, maxRaw: UInt32) -> ProseExcerptResult? {
        #if canImport(RiffetProseC)
        let buf = Self.withUTF8Bytes(markdown) { ptr, len in
            riffet_prose_excerpt(ptr, len, maxVisible, maxRaw)
        }
        return Self.consumeJSONBuffer(buf, as: ProseExcerptResult.self)
        #else
        return nil
        #endif
    }

    /// Slices a cross-block selection (`vis_utf16` coordinates) into faithful plain text
    /// and a Markdown quote (restoring `$tex$` and auto-fencing single code selections).
    func sliceSelection(_ markdown: String, visStart: UInt32, visEnd: UInt32) -> ProseSelectionSlice? {
        guard visStart < visEnd else {
            return isNativeAvailable ? ProseSelectionSlice(plain: "", markdownQuote: "", insideCodeLang: nil) : nil
        }
        #if canImport(RiffetProseC)
        let buf = Self.withUTF8Bytes(markdown) { ptr, len in
            riffet_prose_slice_selection(ptr, len, visStart, visEnd)
        }
        return Self.consumeJSONBuffer(buf, as: ProseSelectionSlice.self)
        #else
        return nil
        #endif
    }

    // MARK: Internal C-ABI Helpers

    #if canImport(RiffetProseC)
    @inline(__always)
    fileprivate static func withUTF8Bytes<R>(_ string: String, _ body: (UnsafePointer<UInt8>?, Int) -> R) -> R {
        var copy = string
        return copy.withUTF8 { buffer in
            body(buffer.baseAddress, buffer.count)
        }
    }

    @inline(__always)
    fileprivate static func consumeWireBuffer<T>(_ buf: RiffetProseBuf, decode: (UnsafeRawBufferPointer) -> T?) -> T? {
        defer { riffet_prose_free_buf(buf.ptr, buf.len, buf.cap) }
        guard let ptr = buf.ptr, buf.len > 0 else { return nil }
        let raw = UnsafeRawBufferPointer(start: ptr, count: buf.len)
        return decode(raw)
    }

    @inline(__always)
    private static func consumeJSONBuffer<T: Decodable>(_ buf: RiffetProseBuf, as type: T.Type) -> T? {
        defer { riffet_prose_free_buf(buf.ptr, buf.len, buf.cap) }
        guard let ptr = buf.ptr, buf.len > 0 else { return nil }
        let data = Data(bytesNoCopy: UnsafeMutableRawPointer(ptr), count: buf.len, deallocator: .none)
        return try? JSONDecoder().decode(type, from: data)
    }
    #endif
}
