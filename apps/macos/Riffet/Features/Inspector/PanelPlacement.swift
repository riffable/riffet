import SwiftUI

/// Where the side panel sits: beside the conversation, under it, or floating over it. Full screen is
/// the panel's own state, not a place (`InspectorPanelState.maximized`).
enum PanelPlacement: String, CaseIterable, Identifiable {
    case right, bottom, float
    var id: String { rawValue }

    var title: LocalizedStringResource {
        switch self {
        case .right: "停靠在右侧"
        case .bottom: "停靠在下方"
        case .float: "悬浮"
        }
    }

    var symbol: String {
        switch self {
        case .right: "sidebar.right"
        case .bottom: "rectangle.bottomhalf.inset.filled"
        case .float: "pip"
        }
    }
}

/// The window's shape, by which a placement is remembered on this Mac.
enum PanelOrientation: String {
    case landscape, portrait

    init(size: CGSize) { self = size.height > size.width ? .portrait : .landscape }

    var storageKey: String { "riffet.inspector-placement.\(rawValue)" }

    var stored: PanelPlacement? { UserDefaults.standard.string(forKey: storageKey).flatMap(PanelPlacement.init) }

    /// Right in a landscape window, under the conversation in a portrait one.
    var fallback: PanelPlacement { self == .portrait ? .bottom : .right }
}

/// The numbers of the panel's places, in one spot. Heights follow the web (`PANEL_HEIGHT_*`).
enum PanelLayout {
    static let heightRange: ClosedRange<Double> = 160...560
    static let defaultHeight: Double = 320
    static let heightKey = "riffet.inspector-height"
    /// The narrowest the conversation's column is kept when the panel docks beside it.
    static let conversationMinWidth: CGFloat = 420

    /// The reader's choice for this orientation, else its default; a window too narrow to dock beside
    /// the conversation docks the panel under it instead.
    static func resolve(_ orientation: PanelOrientation, canDockRight: Bool) -> PanelPlacement {
        let placement = orientation.stored ?? orientation.fallback
        return placement == .right && !canDockRight ? .bottom : placement
    }

    /// The old floating choice was one flag for every window: a reader who floated the panel keeps it
    /// floating in landscape (the shape it was used in). Read once, then the old key goes.
    static func migrateRetiredFloating() {
        let defaults = UserDefaults.standard
        let retired = "riffet.inspector-floating"
        guard defaults.object(forKey: retired) != nil else { return }
        if defaults.bool(forKey: retired), defaults.object(forKey: PanelOrientation.landscape.storageKey) == nil {
            defaults.set(PanelPlacement.float.rawValue, forKey: PanelOrientation.landscape.storageKey)
        }
        defaults.removeObject(forKey: retired)
    }

    /// The tallest the docked panel is dragged in a window of this height: the conversation keeps its room.
    static func maxHeight(in windowHeight: CGFloat) -> CGFloat {
        max(CGFloat(heightRange.lowerBound), min(CGFloat(heightRange.upperBound), windowHeight * 0.6))
    }
}
