import SwiftUI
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
