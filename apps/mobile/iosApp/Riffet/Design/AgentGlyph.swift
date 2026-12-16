import SwiftUI
import UIKit
import RiffetKit

/// An Agent's mark by its wire id (docs/design/plugin-clients.md §4.3): a built-in Agent's generated mark,
/// a plugin Agent's declared icon drawn from its normalised paths, else the plugin's SF Symbol hint or the
/// generic symbol. Paths take the caller's colour, stroked at the constant icon width (foundations.md §8).
struct AgentGlyph: View {
    /// The generic mark of an Agent with no icon of its own; the Mac uses the same.
    static let genericSymbol = "sparkles"

    let agent: String
    var size: CGFloat = 16
    /// The mark's colour; nil keeps a built-in mark's brand colour and draws the rest in `fg2`.
    var color: Color? = nil
    @Environment(\.pluginState) private var plugins
    /// The server the Agent runs on (`""` the entry server): its roster and icons name the id.
    @Environment(\.agentServer) private var serverID
    @Environment(\.palette) private var palette

    /// The marks the app carries for the built-in Agents.
    static func hasMark(_ agent: String) -> Bool {
        agent.lowercased() == "antigravity" || !AgentMarkGlyphs.paths(for: agent).isEmpty
    }

    var body: some View {
        if Self.hasMark(agent) {
            AgentMarkView(backend: agent, size: size, color: color)
        } else if let icon = plugins?.agentIcon(agent, serverID: serverID) {
            IconPathsView(icon: icon, size: size, color: color ?? palette.fg2)
        } else {
            Image(systemName: plugins?.agentSymbol(agent) ?? Self.genericSymbol)
                .font(.system(size: size * 0.8, weight: .regular)) // design-rules: allow glyph sized to its frame like the generated marks
                .foregroundStyle(color ?? palette.fg2)
                .frame(width: size, height: size)
                .accessibilityHidden(true)
                .task(id: serverID + "|" + agent) { await plugins?.loadAgentIcon(agent, serverID: serverID) }
        }
    }
}

/// A plugin's icon from `?format=paths`: drawn on its view box, strokes at the constant icon width.
struct IconPathsView: View {
    let icon: IconPaths
    var size: CGFloat = 16
    let color: Color

    var body: some View {
        Canvas { context, canvas in
            let box = Self.viewBox(icon.viewBox)
            let scale = min(canvas.width / box.width, canvas.height / box.height)
            context.translateBy(x: (canvas.width - box.width * scale) / 2, y: (canvas.height - box.height * scale) / 2)
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: -box.minX, y: -box.minY)
            // 1.25 on screen whatever the icon's own grid (foundations.md §8).
            let stroke = StrokeStyle(lineWidth: Self.stroke / scale, lineCap: .round, lineJoin: .round)
            for part in icon.paths {
                let path = IconPathGeometry.path(part)
                if part.isFill { context.fill(path, with: .color(color)) }
                else { context.stroke(path, with: .color(color), style: stroke) }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    /// foundations.md §8: icons keep a 1.25 stroke at every size.
    static let stroke: CGFloat = 1.25 // design-rules: allow the icon stroke of foundations.md §8, no token on iOS yet

    static func viewBox(_ raw: String) -> CGRect {
        let values = raw.split(whereSeparator: { $0 == " " || $0 == "," }).compactMap { Double($0) }
        guard values.count == 4, values[2] > 0, values[3] > 0 else { return CGRect(x: 0, y: 0, width: 24, height: 24) }
        return CGRect(x: values[0], y: values[1], width: values[2], height: values[3])
    }
}

/// A normalised icon path as a SwiftUI path, from the absolute segments the shared client parses.
enum IconPathGeometry {
    static func path(_ part: IconPath_) -> Path {
        var path = Path()
        for segment in part.segments() {
            switch onEnum(of: segment) {
            case let .moveTo(p): path.move(to: CGPoint(x: p.x, y: p.y))
            case let .lineTo(p): path.addLine(to: CGPoint(x: p.x, y: p.y))
            case let .cubicTo(c): path.addCurve(to: CGPoint(x: c.x, y: c.y), control1: CGPoint(x: c.x1, y: c.y1), control2: CGPoint(x: c.x2, y: c.y2))
            case let .quadTo(q): path.addQuadCurve(to: CGPoint(x: q.x, y: q.y), control: CGPoint(x: q.x1, y: q.y1))
            case .close: path.closeSubpath()
            }
        }
        return path
    }
}

private struct AgentServerKey: EnvironmentKey {
    static let defaultValue = ""
}

extension EnvironmentValues {
    /// The server whose Agents the views below draw (`""` the entry server): set where a linked server's session or
    /// new-conversation choice is shown, so its plugin Agents are named and drawn by that server.
    var agentServer: String {
        get { self[AgentServerKey.self] }
        set { self[AgentServerKey.self] = newValue }
    }
}

/// Renders Agent logos once per `(agent, size, palette, style, scale, iconDigest)` into a bounded `NSCache`
/// so pure-UIKit `SessionItemCell`s match `SessionMark` / `AgentMarkView` brand colours at 120 Hz.
@MainActor
enum AgentMarkImageCache {
    private static let cache: NSCache<NSString, UIImage> = CacheRegistry.cache("session.agentMarks", count: 128)

    static func image(
        for agent: String,
        size: CGFloat,
        palette: Palette,
        traits: UITraitCollection,
        plugins: PluginState? = nil,
        serverID: String = ""
    ) -> UIImage? {
        let lower = agent.lowercased()
        let style = traits.userInterfaceStyle.rawValue
        let scale = max(1, traits.displayScale)
        let pluginIcon = AgentGlyph.hasMark(agent) ? nil : plugins?.agentIcon(agent, serverID: serverID)
        let fallbackSymbol = pluginIcon == nil && !AgentGlyph.hasMark(agent) ? (plugins?.agentSymbol(agent) ?? AgentGlyph.genericSymbol) : ""
        let key = "\(lower)|\(Int(size * 10))|\(palette.id)|\(style)|\(Int(scale))|\(pluginIcon?.digest ?? fallbackSymbol)" as NSString
        if let hit = cache.object(forKey: key) { return hit }

        let rendered: UIImage?
        if lower == "antigravity", let asset = UIImage(named: "AgentAntigravity") {
            let format = UIGraphicsImageRendererFormat()
            format.scale = scale
            format.opaque = false
            rendered = UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format).image { _ in
                asset.draw(in: CGRect(origin: .zero, size: CGSize(width: size, height: size)))
            }.withRenderingMode(.alwaysOriginal)
        } else if !AgentMarkGlyphs.paths(for: agent).isEmpty {
            rendered = renderBuiltinMark(backend: lower, size: size, palette: palette, traits: traits, scale: scale)
        } else if let pluginIcon {
            rendered = renderPluginPaths(pluginIcon, size: size, color: palette.uiColor(\.fg2).resolvedColor(with: traits), scale: scale)
        } else {
            let color = palette.uiColor(\.fg2).resolvedColor(with: traits)
            let cfg = UIImage.SymbolConfiguration(pointSize: size * 0.8, weight: .regular)
            rendered = UIImage(systemName: fallbackSymbol.isEmpty ? AgentGlyph.genericSymbol : fallbackSymbol, withConfiguration: cfg)?
                .withTintColor(color, renderingMode: .alwaysOriginal)
        }
        if let rendered { cache.setObject(rendered, forKey: key) }
        return rendered
    }

    private static func brandUIColor(for lower: String, palette: Palette, traits: UITraitCollection) -> UIColor {
        if let role = agentMarkColor(lower, palette) {
            return UIColor(role).resolvedColor(with: traits)
        }
        switch lower {
        case "deepseek": return palette.uiColor(\.agentDsh).resolvedColor(with: traits)
        case "traex", "trae": return UIColor(AgentMarkView.fallbackColor(for: lower)).resolvedColor(with: traits)
        case "droid": return palette.uiColor(\.fg).resolvedColor(with: traits)
        default: return palette.uiColor(\.fg2).resolvedColor(with: traits)
        }
    }

    private static func renderBuiltinMark(backend: String, size: CGFloat, palette: Palette, traits: UITraitCollection, scale: CGFloat) -> UIImage {
        let paths = AgentMarkGlyphs.paths(for: backend)
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format)
        return renderer.image { ctx in
            let cg = ctx.cgContext
            let factor = size / 24.0
            cg.scaleBy(x: factor, y: factor)
            if AgentMarkGlyphs.isGradient(for: backend), let cloud = paths.first {
                cg.saveGState()
                cg.addPath(cloud.cgPath)
                cg.clip(using: .evenOdd)
                let colors = [
                    UIColor(red: 0.6941176470588235, green: 0.6549019607843137, blue: 1, alpha: 1).cgColor,
                    UIColor(red: 0.47843137254901963, green: 0.615686274509804, blue: 1, alpha: 1).cgColor,
                    UIColor(red: 0.2235294117647059, green: 0.2549019607843137, blue: 1, alpha: 1).cgColor,
                ] as CFArray
                if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 0.5, 1]) {
                    cg.drawLinearGradient(gradient, start: CGPoint(x: 12, y: 1), end: CGPoint(x: 12, y: 23), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
                }
                cg.restoreGState()
                return
            }
            let eoFill = ["dsh", "traex", "trae", "deepseek"].contains(backend)
            let rule: CGPathFillRule = eoFill ? .evenOdd : .winding
            if let colors = AgentMarkGlyphs.colors(for: backend) {
                for (path, color) in zip(paths, colors) {
                    cg.setFillColor(UIColor(color).resolvedColor(with: traits).cgColor)
                    cg.addPath(path.cgPath)
                    cg.fillPath(using: rule)
                }
                return
            }
            let ink = brandUIColor(for: backend, palette: palette, traits: traits).cgColor
            cg.setFillColor(ink)
            for path in paths {
                cg.addPath(path.cgPath)
                cg.fillPath(using: rule)
            }
        }.withRenderingMode(.alwaysOriginal)
    }

    private static func renderPluginPaths(_ icon: IconPaths, size: CGFloat, color: UIColor, scale: CGFloat) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format)
        return renderer.image { ctx in
            let cg = ctx.cgContext
            let box = IconPathsView.viewBox(icon.viewBox)
            let factor = min(size / box.width, size / box.height)
            cg.translateBy(x: (size - box.width * factor) / 2, y: (size - box.height * factor) / 2)
            cg.scaleBy(x: factor, y: factor)
            cg.translateBy(x: -box.minX, y: -box.minY)
            cg.setFillColor(color.cgColor)
            cg.setStrokeColor(color.cgColor)
            cg.setLineWidth(IconPathsView.stroke / factor)
            cg.setLineCap(.round)
            cg.setLineJoin(.round)
            for part in icon.paths {
                let path = IconPathGeometry.path(part).cgPath
                cg.addPath(path)
                if part.isFill { cg.fillPath() } else { cg.strokePath() }
            }
        }.withRenderingMode(.alwaysOriginal)
    }
}
