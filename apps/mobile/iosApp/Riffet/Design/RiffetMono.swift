import CoreText
import SwiftUI
import UIKit

/// The code face used on secondary pages (file viewer/editor, diffs, tool output): JetBrains Mono,
/// the variable file the Mac app ships. Conversation reply prose and inline/fenced code use `RiffetSans`
/// so reading stays in one unified typeface; the terminal keeps the system monospace face.
/// The file is registered for this process the first time a font is asked for; safe on any thread.
enum RiffetMono {
    private static let family: String? = {
        guard let url = Bundle.main.url(forResource: "JetBrainsMono-Variable", withExtension: "ttf") else { return nil }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        let descriptors = CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [CTFontDescriptor] ?? []
        return descriptors.first.flatMap { CTFontDescriptorCopyAttribute($0, kCTFontFamilyNameAttribute) as? String }
    }()
    /// One font per size and weight in use: a handful of roles, scaled for the current text size.
    private static let cache: NSCache<NSString, UIFont> = { let cache = NSCache<NSString, UIFont>(); cache.countLimit = 32; return cache }()

    /// The code face at [size] and [weight], unscaled; SF Mono if the file is missing.
    static func uiFont(size: CGFloat, weight: UIFont.Weight = .regular) -> UIFont {
        let key = "\(size)|\(weight.rawValue)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        var font = UIFont.monospacedSystemFont(ofSize: size, weight: weight)
        if let family {
            // Contextual alternates off: they are the face's ligatures, which would show `!=` as `≠`, not as typed.
            let descriptor = UIFontDescriptor(fontAttributes: [
                .family: family,
                .traits: [UIFontDescriptor.TraitKey.weight: weight.rawValue],
                .featureSettings: [[UIFontDescriptor.FeatureKey.type: kContextualAlternatesType,
                                    UIFontDescriptor.FeatureKey.selector: kContextualAlternatesOffSelector]],
            ])
            font = UIFont(descriptor: descriptor, size: size)
        }
        cache.setObject(font, forKey: key)
        return font
    }

    static func font(size: CGFloat, weight: Font.Weight = .regular) -> Font {
        Font(uiFont(size: size, weight: weight.uiWeight) as CTFont)
    }
}

extension Font.Weight {
    var uiWeight: UIFont.Weight {
        switch self {
        case .ultraLight: .ultraLight
        case .thin: .thin
        case .light: .light
        case .medium: .medium
        case .semibold: .semibold
        case .bold: .bold
        case .heavy: .heavy
        case .black: .black
        default: .regular
        }
    }
}
