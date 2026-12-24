import CoreText
import SwiftUI
import UIKit

/// The app's UI and prose face: PingFang as the primary font so Latin letters and digits use PingFang's
/// geometric glyphs and match Chinese ink weight without bundling a font file. Reply inline/fenced code
/// shares this face (with tabular digits); secondary-page code and tool output stay in `RiffetMono`
/// (JetBrains Mono), and SF Symbols keep the system font via `Image.riffetFont` / `RiffetText.symbolUIFont`.
enum RiffetSans {
    /// Matches the device's Chinese script preference while keeping the same PingFang Latin glyphs.
    static let familyPrefix: String = {
        for tag in Locale.preferredLanguages {
            let lower = tag.lowercased()
            if lower.hasPrefix("zh-hans") || lower.hasPrefix("zh-cn") || lower.hasPrefix("zh-sg") {
                return "PingFangSC"
            }
            if lower.hasPrefix("zh-hk") || lower.hasPrefix("zh-hant-hk") || lower.hasPrefix("zh-mo") || lower.hasPrefix("zh-hant-mo") {
                return "PingFangHK"
            }
            if lower.hasPrefix("zh-hant") || lower.hasPrefix("zh-tw") {
                return "PingFangTC"
            }
        }
        return "PingFangSC"
    }()

    static let familyName: String = switch familyPrefix {
    case "PingFangHK": "PingFang HK"
    case "PingFangTC": "PingFang TC"
    default: "PingFang SC"
    }

    /// PingFang ships Ultralight through Semibold; heavier weights clamp to Semibold.
    static func postScriptName(for weight: UIFont.Weight) -> String {
        let suffix: String = switch weight.rawValue {
        case ..<UIFont.Weight.thin.rawValue: "Ultralight"
        case ..<UIFont.Weight.light.rawValue: "Thin"
        case ..<UIFont.Weight.regular.rawValue: "Light"
        case ..<UIFont.Weight.medium.rawValue: "Regular"
        case ..<UIFont.Weight.semibold.rawValue: "Medium"
        default: "Semibold"
        }
        return "\(familyPrefix)-\(suffix)"
    }

    private static func clampedWeight(_ weight: Font.Weight) -> Font.Weight {
        switch weight {
        case .bold, .heavy, .black: .semibold
        default: weight
        }
    }

    private static let cache: NSCache<NSString, UIFont> = {
        let cache = NSCache<NSString, UIFont>()
        cache.countLimit = 64
        return cache
    }()

    /// PingFang at `size` and `weight`, unscaled; falls back to the system face if unavailable.
    static func uiFont(size: CGFloat, weight: UIFont.Weight = .regular, monospacedDigits: Bool = false) -> UIFont {
        let key = "\(size)|\(weight.rawValue)|\(monospacedDigits ? 1 : 0)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let font: UIFont
        if let base = UIFont(name: postScriptName(for: weight), size: size) {
            if monospacedDigits {
                let descriptor = base.fontDescriptor.addingAttributes([
                    .featureSettings: [[
                        UIFontDescriptor.FeatureKey.type: kNumberSpacingType,
                        UIFontDescriptor.FeatureKey.selector: kMonospacedNumbersSelector,
                    ]],
                ])
                font = UIFont(descriptor: descriptor, size: size)
            } else {
                font = base
            }
        } else {
            font = monospacedDigits
                ? .monospacedDigitSystemFont(ofSize: size, weight: weight)
                : .systemFont(ofSize: size, weight: weight)
        }
        cache.setObject(font, forKey: key)
        return font
    }

    /// SwiftUI font using the PingFang family so `.fontWeight(...)` overrides on concatenated `Text`
    /// spans and `.monospacedDigit()` resolve within the same family.
    static func font(size: CGFloat, weight: Font.Weight = .regular, monospacedDigits: Bool = false) -> Font {
        let base = Font.custom(familyName, fixedSize: size).weight(clampedWeight(weight))
        return monospacedDigits ? base.monospacedDigit() : base
    }
}
