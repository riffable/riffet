import SwiftUI

/// Shared by the Dock and home-screen pickers. Keep the IDs and previews in step with
/// `app-icon-colors.ts`. The primary icon uses the bundle's own asset name.
struct AppIconVariant: Identifiable {
    let id: String
    let accent: Color
    let isLight: Bool
    private let colorName: () -> String

    static let defaultId = light[0].id
    static let dark = variants(light: false)
    static let light = variants(light: true)
    static let all = light + dark

    var assetName: String? { id == Self.defaultId ? nil : "AppIcon-\(id)" }
    var tile: Color { isLight ? .white : Self.rgb(0x15171A) }
    var front: Color { isLight ? .black : .white }

    // Resolve labels when shown so an in-app language change also updates the picker.
    private static var bundle: Bundle {
        #if os(iOS)
        .riffet
        #else
        .main
        #endif
    }

    var name: String {
        let color = colorName()
        return isLight
            ? String(localized: "白底 · \(color)", bundle: Self.bundle)
            : String(localized: "黑底 · \(color)", bundle: Self.bundle)
    }

    private static func variants(light: Bool) -> [AppIconVariant] {
        func icon(_ color: String, _ darkRGB: UInt32, _ lightRGB: UInt32, _ name: @escaping () -> String) -> AppIconVariant {
            AppIconVariant(id: light ? "light-\(color)" : color, accent: rgb(light ? lightRGB : darkRGB), isLight: light, colorName: name)
        }
        return [
            icon("blue", 0x5B8CFF, 0x3867F0) { String(localized: "蓝色", bundle: bundle) },
            icon("purple", 0xA78BFA, 0x8050D6) { String(localized: "紫色", bundle: bundle) },
            icon("magenta", 0xE879F9, 0xC437BB) { String(localized: "品红", bundle: bundle) },
            icon("pink", 0xF472B6, 0xD93477) { String(localized: "粉色", bundle: bundle) },
            icon("red", 0xF87171, 0xDC3636) { String(localized: "红色", bundle: bundle) },
            icon("orange", 0xF5A142, 0xD36610) { String(localized: "橙色", bundle: bundle) },
            icon("yellow", 0xFACC15, 0xBC8900) { String(localized: "黄色", bundle: bundle) },
            icon("lime", 0xA3E635, 0x70A317) { String(localized: "青柠", bundle: bundle) },
            icon("green", 0x3FCF8E, 0x159957) { String(localized: "绿色", bundle: bundle) },
            icon("cyan", 0x22D3EE, 0x008FA8) { String(localized: "青色", bundle: bundle) },
            icon("graphite", 0x9AA0A8, 0x69717D) { String(localized: "石墨", bundle: bundle) },
            icon(light ? "black" : "white", 0xF4F4F2, 0x000000) {
                light ? String(localized: "黑色", bundle: bundle) : String(localized: "白色", bundle: bundle)
            },
        ]
    }

    private static func rgb(_ value: UInt32) -> Color {
        Color(.sRGB, red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}
