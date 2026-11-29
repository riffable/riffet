import SwiftUI

/// The plugin background for the workbench: a non-interactive full-bleed layer. `overlay` draws
/// above the surfaces (paper grain); `underlay` sits behind them (wallpaper or corner art).
/// Nothing draws when no background of the matching placement is in effect.
struct AppearanceBackdrop: View {
    var placement: BackgroundPlacement = .overlay
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if let layer = AppearanceStore.shared.backgroundLayer, layer.placement == placement {
            let image = colorScheme == .dark ? (layer.darkImage ?? layer.image) : layer.image
            let alignment = Self.alignment(for: layer.position)
            Group {
                if layer.fit == "tile" {
                    Image(nsImage: image).resizable(resizingMode: .tile)
                } else if layer.fit == "contain" {
                    Color.clear.overlay(alignment: alignment) {
                        Image(nsImage: image).resizable().scaledToFit()
                    }
                    .clipped()
                } else {
                    Color.clear.overlay(alignment: alignment) {
                        Image(nsImage: image).resizable().scaledToFill()
                    }
                    .clipped()
                }
            }
            .opacity(layer.opacity)
            .ignoresSafeArea()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    private static func alignment(for position: String) -> Alignment {
        switch position {
        case "top": .top
        case "bottom": .bottom
        case "left": .leading
        case "right": .trailing
        case "top-left": .topLeading
        case "top-right": .topTrailing
        case "bottom-left": .bottomLeading
        case "bottom-right": .bottomTrailing
        default: .center
        }
    }
}
