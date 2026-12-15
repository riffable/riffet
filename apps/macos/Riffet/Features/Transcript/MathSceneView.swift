import CoreGraphics
import CoreText
import Foundation
import SwiftUI
#if canImport(AppKit)
import AppKit
typealias ProsePlatformColor = NSColor
typealias ProsePlatformImage = NSImage
#elseif canImport(UIKit)
import UIKit
typealias ProsePlatformColor = UIColor
typealias ProsePlatformImage = UIImage
#endif

// Pure CoreGraphics / CoreText offline vector renderer for `ProseMathScene` (`RPMT` v1).
//
// Coordinate convention (matches `crates/riffet-prose/src/math_layout.rs` verbatim):
// - All coordinates are in `em` units (`1.0` = `fontSize`).
// - Origin `(0, 0)` is top-left; `y` increases downward.
// - Baseline sits at `y = ascent`; total height is `ascent + descent`.
// - `ProseMathGlyph { x, y, .. }` places the glyph's left edge at `x` and baseline at `y`.
// - `ProseMathRule { x, y, w, h }` is a solid rectangle with top-left `(x, y)`.
// - `ProseMathPath { strokeWidth, points }` is an open/closed vector polyline.

enum ProseMathDefaults {
    static let blockFontSize: CGFloat = 17
    static let inlinePadding: CGFloat = 1
    static let blockHorizontalPadding: CGFloat = 8
    static let blockVerticalPadding: CGFloat = 10
    static let fallbackCornerRadius: CGFloat = 6
    static let minStrokePoints: CGFloat = 0.5
    static let maxBitmapDimensionPx: Int = 4096
}

// MARK: - Thread-Safe CoreText Font Cache

private enum MathFontCache {
    private final class FontBox: @unchecked Sendable {
        let font: CTFont
        init(_ font: CTFont) { self.font = font }
    }

    nonisolated(unsafe) private static let cache: NSCache<NSString, FontBox> = {
        let c = NSCache<NSString, FontBox>()
        c.countLimit = 128
        return c
    }()

    /// Best available installed PostScript font per math style, probed once per process.
    private static let postScriptNames: [ProseMathGlyphStyle: String] = {
        let candidates: [ProseMathGlyphStyle: [String]] = [
            .roman: ["STIXTwoText-Regular", "STIXGeneral-Regular", "TimesNewRomanPSMT", "Georgia"],
            .italic: ["STIXTwoText-Italic", "STIXGeneral-Italic", "TimesNewRomanPS-ItalicMT", "Georgia-Italic"],
            .bold: ["STIXTwoText-Bold", "STIXGeneral-Bold", "TimesNewRomanPS-BoldMT", "Georgia-Bold"],
            .boldItalic: ["STIXTwoText-BoldItalic", "STIXGeneral-BoldItalic", "TimesNewRomanPS-BoldItalicMT", "Georgia-BoldItalic"],
            .mono: ["Menlo-Regular", "Courier"],
            .blackboard: ["STIXTwoMath-Regular", "STIXGeneral-Regular", "TimesNewRomanPS-BoldMT"],
            .operator: ["STIXTwoMath-Regular", "STIXTwoText-Regular", "TimesNewRomanPSMT"],
        ]
        var resolved: [ProseMathGlyphStyle: String] = [:]
        let mandatory: CFSet = NSSet(object: kCTFontNameAttribute as String) as CFSet
        for (style, names) in candidates {
            for name in names {
                let desc = CTFontDescriptorCreateWithNameAndSize(name as CFString, 0)
                if CTFontDescriptorCreateMatchingFontDescriptor(desc, mandatory) != nil {
                    resolved[style] = name
                    break
                }
            }
        }
        return resolved
    }()

    static func font(style: ProseMathGlyphStyle, size: CGFloat) -> CTFont {
        let clamped = max(1, (size * 2).rounded() / 2)
        let key = "\(style.rawValue)|\(clamped)" as NSString
        if let hit = cache.object(forKey: key) {
            return hit.font
        }
        let created: CTFont
        if let psName = postScriptNames[style] {
            created = CTFontCreateWithName(psName as CFString, clamped, nil)
        } else {
            let base = CTFontCreateUIFontForLanguage(.system, clamped, nil)
                ?? CTFontCreateWithName("Helvetica" as CFString, clamped, nil)
            switch style {
            case .italic:
                created = CTFontCreateCopyWithSymbolicTraits(base, clamped, nil, .traitItalic, .traitItalic) ?? base
            case .bold:
                created = CTFontCreateCopyWithSymbolicTraits(base, clamped, nil, .traitBold, .traitBold) ?? base
            case .boldItalic:
                let traits: CTFontSymbolicTraits = [.traitBold, .traitItalic]
                created = CTFontCreateCopyWithSymbolicTraits(base, clamped, nil, traits, traits) ?? base
            case .mono:
                created = CTFontCreateCopyWithSymbolicTraits(base, clamped, nil, .traitMonoSpace, .traitMonoSpace) ?? base
            default:
                created = base
            }
        }
        cache.setObject(FontBox(created), forKey: key)
        return created
    }
}

// MARK: - CoreGraphics / CoreText Renderer

enum MathSceneRenderer {
    private final class RenderedMathBox: @unchecked Sendable {
        let scene: ProseMathScene
        let image: ProsePlatformImage
        let bounds: CGRect
        init(scene: ProseMathScene, image: ProsePlatformImage, bounds: CGRect) {
            self.scene = scene
            self.image = image
            self.bounds = bounds
        }
    }

    private static let srgbSpace: CGColorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

    nonisolated(unsafe) private static let imageCache: NSCache<NSString, RenderedMathBox> = {
        let cache = NSCache<NSString, RenderedMathBox>()
        cache.countLimit = 128
        return cache
    }()

    /// Wraps a rendered platform math bitmap (`NSImage` / `UIImage`) as a SwiftUI `Image`
    /// for inline `Text(Image(...)).baselineOffset(...)` flow concatenation.
    static func swiftUIImage(_ image: ProsePlatformImage) -> Image {
        #if canImport(AppKit)
        Image(nsImage: image)
        #else
        Image(uiImage: image)
        #endif
    }

    /// Cross-platform sRGB `CGColor` constructor (`CGColor(srgbRed:...)` is macOS-only).
    static func srgbCGColor(_ rgba: RiffetRGBA) -> CGColor {
        let components: [CGFloat] = [CGFloat(rgba.red), CGFloat(rgba.green), CGFloat(rgba.blue), CGFloat(rgba.alpha)]
        if let color = CGColor(colorSpace: srgbSpace, components: components) {
            return color
        }
        #if canImport(AppKit)
        return NSColor(srgbRed: rgba.red, green: rgba.green, blue: rgba.blue, alpha: rgba.alpha).cgColor
        #elseif canImport(UIKit)
        return UIColor(red: rgba.red, green: rgba.green, blue: rgba.blue, alpha: rgba.alpha).cgColor
        #endif
    }

    struct Metrics: Equatable, Sendable {
        let size: CGSize
        let ascent: CGFloat
        let descent: CGFloat
    }

    /// Computes logical point metrics for `scene` at `fontSize` with optional symmetric padding.
    static func measure(_ scene: ProseMathScene, fontSize: CGFloat, padding: CGFloat = 0) -> Metrics {
        let safeSize = max(1, fontSize)
        let w = max(1, CGFloat(max(0, scene.width)) * safeSize) + padding * 2
        let asc = CGFloat(max(0, scene.ascent)) * safeSize + padding
        let desc = CGFloat(max(0, scene.descent)) * safeSize + padding
        let totalH = max(safeSize * 0.5, asc + desc)
        return Metrics(
            size: CGSize(width: ceil(w), height: ceil(totalH)),
            ascent: asc,
            descent: desc
        )
    }

    /// Draws all `rules`, `paths`, and `glyphs` of `scene` into a top-down (flipped) `CGContext`
    /// whose origin `(0, 0)` is the top-left of the scene box.
    static func draw(_ scene: ProseMathScene, fontSize: CGFloat, color: CGColor, in ctx: CGContext) {
        draw(scene, fontSize: fontSize, color: color, in: ctx, flipped: true)
    }

    /// Draws `scene` into `ctx`. Pass `flipped: false` for a bottom-up standard CoreGraphics context.
    static func draw(_ scene: ProseMathScene, fontSize: CGFloat, color: CGColor, in ctx: CGContext, flipped: Bool) {
        guard fontSize > 0 else { return }

        ctx.saveGState()
        let savedTextMatrix = ctx.textMatrix
        defer {
            ctx.textMatrix = savedTextMatrix
            ctx.restoreGState()
        }

        if !flipped {
            let totalHeight = CGFloat(max(0, scene.ascent + scene.descent)) * fontSize
            ctx.translateBy(x: 0, y: totalHeight)
            ctx.scaleBy(x: 1, y: -1)
        }

        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.setAllowsFontSubpixelPositioning(true)
        ctx.setShouldSubpixelPositionFonts(true)

        // 1. Rules (fraction bars, sqrt vinculum, overlines, underlines).
        if !scene.rules.isEmpty {
            ctx.setFillColor(color)
            for rule in scene.rules {
                let rw = CGFloat(rule.w) * fontSize
                let rh = max(ProseMathDefaults.minStrokePoints, CGFloat(rule.h) * fontSize)
                guard rw > 0, rh > 0 else { continue }
                let rect = CGRect(
                    x: CGFloat(rule.x) * fontSize,
                    y: CGFloat(rule.y) * fontSize,
                    width: rw,
                    height: rh
                )
                ctx.fill(rect)
            }
        }

        // 2. Vector paths (radical hooks, stretchy delimiters).
        if !scene.paths.isEmpty {
            ctx.setStrokeColor(color)
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            for path in scene.paths where path.points.count >= 2 {
                let stroke = max(ProseMathDefaults.minStrokePoints, CGFloat(path.strokeWidth) * fontSize)
                ctx.setLineWidth(stroke)
                ctx.beginPath()
                let first = path.points[0]
                ctx.move(to: CGPoint(x: CGFloat(first.x) * fontSize, y: CGFloat(first.y) * fontSize))
                for pt in path.points.dropFirst() {
                    ctx.addLine(to: CGPoint(x: CGFloat(pt.x) * fontSize, y: CGFloat(pt.y) * fontSize))
                }
                ctx.strokePath()
            }
        }

        // 3. Glyphs (CoreText lines positioned at baseline `y` in top-down space).
        for glyph in scene.glyphs where !glyph.text.isEmpty {
            let glyphPointSize = max(1, fontSize * CGFloat(max(0.1, glyph.scale)))
            let ctFont = MathFontCache.font(style: glyph.style, size: glyphPointSize)
            let attrs: [CFString: Any] = [
                kCTFontAttributeName: ctFont,
                kCTForegroundColorAttributeName: color,
            ]
            guard let cfAttr = CFAttributedStringCreate(kCFAllocatorDefault, glyph.text as CFString, attrs as CFDictionary) else {
                continue
            }
            let line = CTLineCreateWithAttributedString(cfAttr)
            let gx = CGFloat(glyph.x) * fontSize
            let gy = CGFloat(glyph.y) * fontSize
            // Flip only the text matrix so glyphs stay upright inside a top-down CTM,
            // placing the glyph baseline directly at `(gx, gy)`.
            ctx.textMatrix = CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: gx, ty: gy)
            CTLineDraw(line, ctx)
        }
    }

    /// Thread-safe Retina bitmap rendering returning the platform image and baseline-relative
    /// TextKit / SwiftUI attachment bounds (`y = metrics.ascent - logicalHeight`).
    static func renderImage(
        _ scene: ProseMathScene,
        fontSize: CGFloat,
        scale: CGFloat,
        color: CGColor,
        padding: CGFloat = ProseMathDefaults.inlinePadding,
        cacheKey: String? = nil
    ) -> (image: ProsePlatformImage, bounds: CGRect)? {
        if let cacheKey,
           let cached = imageCache.object(forKey: cacheKey as NSString),
           cached.scene == scene {
            return (cached.image, cached.bounds)
        }

        let safeScale = max(1, scale)
        let metrics = measure(scene, fontSize: fontSize, padding: padding)
        let logicalWidth = max(1, metrics.size.width)
        let logicalHeight = max(1, metrics.size.height)

        let maxPx = CGFloat(ProseMathDefaults.maxBitmapDimensionPx)
        let effectiveScale = max(0.01, min(safeScale, maxPx / logicalWidth, maxPx / logicalHeight))
        let pxWidth = min(ProseMathDefaults.maxBitmapDimensionPx, max(1, Int(ceil(logicalWidth * effectiveScale))))
        let pxHeight = min(ProseMathDefaults.maxBitmapDimensionPx, max(1, Int(ceil(logicalHeight * effectiveScale))))

        guard let ctx = CGContext(
            data: nil,
            width: pxWidth,
            height: pxHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: srgbSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }

        // Convert bottom-up bitmap buffer to top-down logical coordinates using the actual
        // pixel-clamped scale so formulas hitting the 4096px cap never clip at the top edge.
        let canvasLogicalHeight = CGFloat(pxHeight) / effectiveScale
        ctx.scaleBy(x: effectiveScale, y: effectiveScale)
        ctx.translateBy(x: 0, y: canvasLogicalHeight)
        ctx.scaleBy(x: 1, y: -1)
        ctx.translateBy(x: padding, y: padding)
        draw(scene, fontSize: fontSize, color: color, in: ctx, flipped: true)

        guard let cgImage = ctx.makeImage() else { return nil }
        #if canImport(AppKit)
        let image = NSImage(cgImage: cgImage, size: CGSize(width: logicalWidth, height: logicalHeight))
        #elseif canImport(UIKit)
        let image = UIImage(cgImage: cgImage, scale: effectiveScale, orientation: .up)
        #endif

        // TextKit attachment bounds are y-upward relative to the text baseline (`y = 0`).
        // Using `metrics.ascent - logicalHeight` keeps short formulas aligned even when
        // `logicalHeight` is floored above `ascent + descent`.
        let bounds = CGRect(
            x: 0,
            y: metrics.ascent - logicalHeight,
            width: logicalWidth,
            height: logicalHeight
        )
        if let cacheKey {
            imageCache.setObject(RenderedMathBox(scene: scene, image: image, bounds: bounds), forKey: cacheKey as NSString)
        }
        return (image, bounds)
    }

    /// Generates an `NSTextAttachment` with exact `ascent`/`descent` baseline alignment
    /// for zero-WebView inline `$...$` rendering in AppKit/UIKit `TextLayout`.
    static func renderAttachmentImage(
        _ scene: ProseMathScene,
        fontSize: CGFloat,
        scale: CGFloat,
        color: ProsePlatformColor
    ) -> NSTextAttachment? {
        guard let rendered = renderImage(scene, fontSize: fontSize, scale: scale, color: color.cgColor) else {
            return nil
        }
        let attachment = NSTextAttachment()
        attachment.image = rendered.image
        attachment.bounds = rendered.bounds
        return attachment
    }

    /// Builds an inline attributed attachment run tagged with `.riffetPlain` (`"$tex$"`)
    /// so `TextLayout.plain(_:)` copies the source LaTeX faithfully.
    static func attributedInlineMath(
        _ scene: ProseMathScene,
        tex: String,
        fontSize: CGFloat,
        scale: CGFloat,
        color: ProsePlatformColor
    ) -> NSAttributedString? {
        guard let attachment = renderAttachmentImage(scene, fontSize: fontSize, scale: scale, color: color) else {
            return nil
        }
        let result = NSMutableAttributedString(attachment: attachment)
        result.addAttribute(.riffetPlain, value: "$\(tex)$", range: NSRange(location: 0, length: result.length))
        return result
    }
}

// MARK: - SwiftUI Block & Inline Math Views

/// Offline CoreGraphics/CoreText display math block view.
/// Draws `scene` in ~0.2ms when `scene.supported == true`; otherwise triggers
/// `onFallbackToServerMath(tex)` to request Tier-2 `/math` rendering.
struct ProseMathBlockView: View {
    let tex: String
    let scene: ProseMathScene?
    var fontSize: CGFloat = ProseMathDefaults.blockFontSize
    var onFallbackToServerMath: ((String) -> Void)?

    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @State private var fallbackReportedTex: String?

    private var resolvedScene: ProseMathScene? {
        scene ?? ProseEngine.shared.mathLayout(tex, displayMode: true)
    }

    private var inkCGColor: CGColor {
        let rgba = (colorScheme == .dark ? palette.values.dark : palette.values.light).fg
        return MathSceneRenderer.srgbCGColor(rgba)
    }

    var body: some View {
        let activeScene = resolvedScene
        Group {
            if let activeScene, activeScene.supported {
                let metrics = MathSceneRenderer.measure(activeScene, fontSize: fontSize, padding: 0)
                let canvasWidth = metrics.size.width + ProseMathDefaults.blockHorizontalPadding * 2
                let canvasHeight = metrics.size.height + ProseMathDefaults.blockVerticalPadding * 2
                ScrollView(.horizontal, showsIndicators: false) {
                    Canvas { context, _ in
                        let cgColor = inkCGColor
                        context.withCGContext { cgCtx in
                            cgCtx.saveGState()
                            cgCtx.translateBy(
                                x: ProseMathDefaults.blockHorizontalPadding,
                                y: ProseMathDefaults.blockVerticalPadding
                            )
                            MathSceneRenderer.draw(activeScene, fontSize: fontSize, color: cgColor, in: cgCtx, flipped: true)
                            cgCtx.restoreGState()
                        }
                    }
                    .frame(width: canvasWidth, height: canvasHeight)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .accessibilityLabel(Text(verbatim: tex))
            } else {
                Text(verbatim: tex)
                    .font(ProseTypography.monoBody(fontSize))
                    .foregroundStyle(palette.fg2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, ProseMathDefaults.blockHorizontalPadding)
                    .padding(.vertical, ProseMathDefaults.blockVerticalPadding)
                    .background(
                        RoundedRectangle(cornerRadius: ProseMathDefaults.fallbackCornerRadius)
                            .fill(palette.bgSubtle)
                    )
                    .task(id: tex) {
                        guard fallbackReportedTex != tex else { return }
                        fallbackReportedTex = tex
                        onFallbackToServerMath?(tex)
                    }
            }
        }
    }
}

/// Offline CoreGraphics/CoreText inline math view for SwiftUI rich blocks (tables, callouts, steps).
struct ProseMathInlineView: View {
    let tex: String
    let scene: ProseMathScene?
    var fontSize: CGFloat = ProseMathDefaults.blockFontSize
    var onFallbackToServerMath: ((String) -> Void)?

    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @State private var fallbackReportedTex: String?

    private var resolvedScene: ProseMathScene? {
        scene ?? ProseEngine.shared.mathLayout(tex, displayMode: false)
    }

    private var inkCGColor: CGColor {
        let rgba = (colorScheme == .dark ? palette.values.dark : palette.values.light).fg
        return MathSceneRenderer.srgbCGColor(rgba)
    }

    var body: some View {
        let activeScene = resolvedScene
        if let activeScene, activeScene.supported {
            let metrics = MathSceneRenderer.measure(
                activeScene,
                fontSize: fontSize,
                padding: ProseMathDefaults.inlinePadding
            )
            Canvas { context, _ in
                let cgColor = inkCGColor
                context.withCGContext { cgCtx in
                    cgCtx.saveGState()
                    cgCtx.translateBy(x: ProseMathDefaults.inlinePadding, y: ProseMathDefaults.inlinePadding)
                    MathSceneRenderer.draw(activeScene, fontSize: fontSize, color: cgColor, in: cgCtx, flipped: true)
                    cgCtx.restoreGState()
                }
            }
            .frame(width: metrics.size.width, height: metrics.size.height)
            .alignmentGuide(.firstTextBaseline) { _ in metrics.ascent }
            .accessibilityLabel(Text(verbatim: tex))
        } else {
            Text(verbatim: tex)
                .font(ProseTypography.monoCode(fontSize))
                .foregroundStyle(palette.fg2)
                .task(id: tex) {
                    guard fallbackReportedTex != tex else { return }
                    fallbackReportedTex = tex
                    onFallbackToServerMath?(tex)
                }
        }
    }
}
