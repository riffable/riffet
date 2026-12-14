import SwiftUI
import UIKit

/*
 * OKLCH and the colours read off the theme accent through it: the 雾面 lights of the new-session page and the soft
 * paper of the settings cover that takes the accent's hue at a low chroma. The same arithmetic as Android's
 * `ui/theme/AccentGlow.kt`, so both platforms land on the same sRGB values.
 */

/// A colour in OKLCH: lightness 0–1, chroma, hue in degrees.
struct Oklch: Sendable, Equatable {
    var lightness: Double
    var chroma: Double
    var hue: Double
}

/// A colour in OKLab, the space papers fade through so a hue fades out instead of passing through grey.
struct Oklab: Sendable, Equatable {
    var l: Double
    var a: Double
    var b: Double

    func mixed(with other: Oklab, _ t: Double) -> Oklab {
        Oklab(l: l + (other.l - l) * t, a: a + (other.a - a) * t, b: b + (other.b - b) * t)
    }

    /// The sRGB colour, clipped into the gamut channel by channel.
    func rgba(alpha: Double = 1) -> RiffetRGBA {
        let l3 = pow(l + 0.3963377774 * a + 0.2158037573 * b, 3)
        let m3 = pow(l - 0.1055613458 * a - 0.0638541728 * b, 3)
        let s3 = pow(l - 0.0894841775 * a - 1.2914855480 * b, 3)
        return RiffetRGBA(
            Self.encoded(4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3),
            Self.encoded(-1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3),
            Self.encoded(-0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3),
            alpha)
    }

    private static func encoded(_ linear: Double) -> Double {
        let c = min(max(linear, 0), 1)
        return min(max(c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1 / 2.4) - 0.055, 0), 1)
    }
}

extension Oklch {
    var oklab: Oklab {
        let radians = hue * .pi / 180
        return Oklab(l: lightness, a: chroma * cos(radians), b: chroma * sin(radians))
    }

    /// The sRGB colour, clipped into the gamut channel by channel.
    func rgba(alpha: Double = 1) -> RiffetRGBA { oklab.rgba(alpha: alpha) }
}

extension RiffetRGBA {
    var oklab: Oklab {
        func linear(_ c: Double) -> Double { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        let r = linear(red), g = linear(green), b = linear(blue)
        let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        return Oklab(l: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
                     a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                     b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)
    }

    var oklch: Oklch {
        let lab = oklab
        let hue = atan2(lab.b, lab.a) * 180 / .pi
        return Oklch(lightness: lab.l, chroma: (lab.a * lab.a + lab.b * lab.b).squareRoot(), hue: hue < 0 ? hue + 360 : hue)
    }

    /// This colour moved `t` of the way towards `other` in OKLab.
    func mixedOklab(with other: RiffetRGBA, _ t: Double) -> RiffetRGBA {
        oklab.mixed(with: other.oklab, t).rgba(alpha: alpha + (other.alpha - alpha) * t)
    }

    var uiColor: UIColor { UIColor(red: CGFloat(red), green: CGFloat(green), blue: CGFloat(blue), alpha: CGFloat(alpha)) }
}

/// The accent chroma the recipes' chroma is written for (the default cobalt); a greyer accent tints less.
private let referenceAccentChroma = 0.12

/// A light of the 雾面 field with its colour and opacity resolved for one theme and mode (mobile.md §9.13).
struct MistLight: Sendable {
    let color: RiffetRGBA
    let opacity: Double
    let layer: MistGlowLayer
}

/**
 * The 雾面 lights for `accent`: the accent's own hue and its neighbours, following the theme only (no time of day). A
 * near-grey accent scales the chroma down with its own and the opacity with it, to `greyFloor` at no chroma, so a grey
 * theme gets a faint grey field rather than grey patches. In dark mode a warm accent turns its lights towards red and
 * lays them thinner and more saturated: dim orange is brown.
 */
func mistGlow(accent: RiffetRGBA, dark: Bool) -> [MistLight] {
    let own = accent.oklch
    let tint = min(max(own.chroma / referenceAccentChroma, 0), 1)
    let fade = RiffetMistGlow.greyFloor + (1 - RiffetMistGlow.greyFloor) * tint
    let warm = dark && own.hue > RiffetMistGlow.warmHueFrom && own.hue < RiffetMistGlow.warmHueTo
    return (dark ? RiffetMistGlow.dark : RiffetMistGlow.light).enumerated().map { index, layer in
        let shift = warm ? RiffetMistGlow.warmHueShifts[index] : layer.hueShift
        let chroma = layer.chroma * (warm ? RiffetMistGlow.warmChroma : 1) * tint
        let opacity = layer.opacity * (warm ? RiffetMistGlow.warmOpacity : 1) * fade
        return MistLight(color: Oklch(lightness: layer.lightness, chroma: chroma, hue: own.hue + shift).rgba(), opacity: opacity, layer: layer)
    }
}

/// A soft paper on the accent's hue: `tone` is OKLCH [lightness, chroma], the chroma scaled down with a greyer accent's.
func accentPaper(accent: RiffetRGBA, tone: [CGFloat]) -> RiffetRGBA {
    let own = accent.oklch
    let tint = min(max(own.chroma / referenceAccentChroma, 0), 1)
    return Oklch(lightness: Double(tone[0]), chroma: Double(tone[1]) * tint, hue: own.hue).rgba()
}

/// The settings home's cover paper (mobile.md §2.4): the theme's hue at chroma ≤ 0.026, light or dark with the mode.
func coverPaper(accent: RiffetRGBA, dark: Bool) -> RiffetRGBA {
    accentPaper(accent: accent, tone: dark ? RiffetSettingsCover.paperDark : RiffetSettingsCover.paperLight)
}

extension Palette {
    /// `coverPaper` for this theme as a dynamic colour: the light or dark half from the drawing view's traits.
    var coverPaper: Color {
        let values = values
        return PaperColors.shared.color(id, "cover") {
            (accentPaper(accent: values.light.accent, tone: RiffetSettingsCover.paperLight),
             accentPaper(accent: values.dark.accent, tone: RiffetSettingsCover.paperDark))
        }
    }

}

/// One dynamic colour per theme and paper, so a paper keeps its identity while the theme is in use.
private final class PaperColors: @unchecked Sendable {
    static let shared = PaperColors()
    private let lock = NSLock()
    private var colors: [String: Color] = [:]

    func color(_ theme: String, _ name: String, _ make: () -> (light: RiffetRGBA, dark: RiffetRGBA)) -> Color {
        let key = theme + "\u{0}" + name
        lock.lock(); defer { lock.unlock() }
        if let hit = colors[key] { return hit }
        let pair = make()
        let light = pair.light.uiColor, dark = pair.dark.uiColor
        let color = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? dark : light })
        colors[key] = color
        return color
    }
}
