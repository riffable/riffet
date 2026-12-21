import SwiftUI
import RiffetKit

/// Agent identity on the Mac is the raw wire id: a built-in id, or a plugin's namespaced one such as
/// `acme.gemini`. `NativeBackendId` is the Kotlin enum of the built-ins only and cannot hold a
/// plugin's id, so anything that may meet one carries a `String` (`Session.agent`,
/// `NativeBackendCatalogEntry.agent`, `AppSettings.defaultAgent`) and asks here how to show it.
///
/// A name comes from the backend catalog while the Agent is enabled and from its plugin's
/// declaration otherwise; an id nothing describes is shown as itself with a neutral glyph.
@MainActor
@Observable
final class AgentDirectory {
    static let shared = AgentDirectory()

    /// The built-in quick chat: no CLI, a gateway model.
    nonisolated static let quickChat = "chat"

    /// The `/api/backends` labels of the Agents that are on.
    private(set) var catalogLabels: [String: String] = [:]

    /// The Agent ids in the order the server lists them (its canonical order).
    private var catalogOrder: [String] = []

    private init() {}

    func update(backends: [NativeBackendCatalogEntry]) {
        let labels = Dictionary(backends.map { ($0.agent, $0.label) }, uniquingKeysWith: { first, _ in first })
        if labels != catalogLabels { catalogLabels = labels }
        let order = backends.map(\.agent)
        if order != catalogOrder { catalogOrder = order }
    }

    /// The Agents the server offers, in the server's order.
    var pickable: [(id: String, label: String)] {
        catalogOrder.compactMap { id in
            id == Self.quickChat ? nil : catalogLabels[id].map { (id: id, label: $0) }
        }
    }

    /// The built-in Agents in the server's canonical order, for lists drawn before the catalog is read.
    nonisolated static let builtinOrder = ["claude", "codex", "antigravity", "cursor", "pi", "traex", "droid", "dsh"]

    /// The Agent's long name, such as `Claude Code`.
    func label(_ id: String) -> String {
        if id == Self.quickChat { return String(localized: "快速对话") }
        return builtinAgentNames[id]?.label ?? catalogLabels[id] ?? declared(id).map { localizedText($0.title, fallback: id) } ?? fallbackAgentName(id)
    }

    /// The Agent's short name, such as `DeepSeek`.
    func title(_ id: String) -> String {
        builtinAgentNames[id]?.title ?? label(id)
    }

    /// The SF Symbol for an Agent with no mark of its own: the plugin's declared one, else a neutral glyph.
    func symbol(_ id: String) -> String {
        declared(id)?.icon?.sfSymbol ?? "sparkles"
    }

    private func declared(_ id: String) -> AgentBackendDeclaration? {
        for plugin in PluginsStore.shared.items {
            if let match = plugin.declared?.agentBackends?.first(where: { $0.id == id }) { return match }
        }
        return nil
    }

}

/// Built-in Agents whose long and short names differ from the catalog's label.
private let builtinAgentNames: [String: (title: String, label: String)] = [
    "codex": ("Codex", "Codex"),
    "claude": ("Claude Code", "Claude Code"),
    "dsh": ("DeepSeek", "DeepSeek Harness"),
    "droid": ("Droid", "Droid"),
    "traex": ("Trae", "TRAE CLI"),
    "pi": ("pi", "pi"),
    "antigravity": ("Antigravity", "Antigravity"),
]

/// The name of a built-in Agent, which needs no catalog: usable off the main actor.
func builtinAgentTitle(_ wire: String) -> String { builtinAgentNames[wire]?.title ?? fallbackAgentName(wire) }
func builtinAgentLabel(_ wire: String) -> String { builtinAgentNames[wire]?.label ?? fallbackAgentName(wire) }

/// An id nothing describes is shown as its last segment, capitalised.
func fallbackAgentName(_ id: String) -> String {
    if id == AgentDirectory.quickChat { return String(localized: "快速对话") }
    return id.split(separator: ".").last.map { $0.prefix(1).uppercased() + $0.dropFirst() } ?? id
}

extension Session {
    /// The wire id of the Agent this conversation runs on; empty for a row that names none.
    var agentID: String { agent ?? "" }
}

extension NativeBackendCatalogEntry {
    /// Quick chat is not an Agent the user picks.
    var isPickable: Bool { agent != AgentDirectory.quickChat }
    /// Installed Agents shown in the new-session picker (hides CLIs reported as missing).
    var isInstalledPickable: Bool { isPickable && cliMissing?.boolValue != true }
}

func backendWire(_ id: NativeBackendId) -> String { AgentIds.shared.wire(id: id) }

/// The agents the assistant runs on, first the one it starts on (`ASSISTANT_BACKENDS` in `packages/contracts`).
let assistantAgents: [String] = AssistantKt.ASSISTANT_BACKENDS.map(backendWire)

extension Array where Element == NativeBackendCatalogEntry {
    /// The assistant's agent: the saved one while it is offered and one the assistant runs on, else the first of [assistantAgents] that can run.
    func assistantEntry(saved: String?) -> NativeBackendCatalogEntry? {
        let offered = filter { AssistantKt.isStandingMemberBackend(entry: $0) }
        return saved.flatMap { id in offered.first { $0.agent == id } }
            ?? assistantAgents.lazy.compactMap { id in offered.first { $0.agent == id && $0.available } }.first
            ?? offered.first { $0.available }
    }
}

/// The wire id as a built-in, or nil for a plugin's.
func builtinBackend(_ agent: String) -> NativeBackendId? { AgentIds.shared.builtin(raw: agent) }

@MainActor func backendTitle(_ id: String) -> String { AgentDirectory.shared.title(id) }
func backendTitle(_ id: NativeBackendId) -> String { builtinAgentTitle(backendWire(id)) }
@MainActor func backendLabel(_ id: String) -> String { AgentDirectory.shared.label(id) }
func backendLabel(_ id: NativeBackendId) -> String { builtinAgentLabel(backendWire(id)) }

/// The palette's agent colour for a built-in Agent's mark; the others keep the brand colour their
/// mark ships with, and an unknown Agent takes the caller's neutral one.
func agentMarkColor(_ id: String, _ palette: Palette) -> Color? {
    switch id {
    case "cursor": palette.agentCursor
    case "codex": palette.agentCodex
    case "claude": palette.agentClaude
    case "dsh": palette.agentDsh
    default: nil
    }
}

func agentMarkColor(_ id: NativeBackendId, _ palette: Palette) -> Color? { agentMarkColor(backendWire(id), palette) }

/// An Agent's mark: the built-in one when there is one, else the plugin's declared icon drawn from its
/// normalised paths (docs/design/plugin-clients.md §4.3), else its SF Symbol hint or a neutral glyph.
struct AgentIcon: View {
    let id: String
    var size: CGFloat = 14
    var color: Color? = nil

    var body: some View {
        if !AgentMarkGlyphs.paths(for: id).isEmpty {
            AgentMarkView(backend: id, size: size, color: color)
        } else if let icon = PluginsStore.shared.agentIcons[id] {
            PluginAgentMark(icon: icon, size: size, color: color ?? Color.primary)
        } else {
            Image(icon: AgentDirectory.shared.symbol(id))
                .font(.riffet(size: size * 0.85, weight: .medium))
                .foregroundStyle(color ?? Color.primary)
                .frame(width: size, height: size)
                .accessibilityHidden(true)
                .task(id: id) { await PluginsStore.shared.loadAgentIcon(id) }
        }
    }
}

/// A plugin Agent's icon from `?format=paths`, fitted to its view box: fills as drawn, strokes at the constant icon width.
private struct PluginAgentMark: View {
    let icon: IconPaths
    let size: CGFloat
    let color: Color

    /// foundations.md §8: icons keep a 1.25 stroke at every size.
    private static let stroke: CGFloat = 1.25 // design-rules: allow the icon stroke of foundations.md §8

    var body: some View {
        Canvas { context, canvas in
            let box = Self.viewBox(icon.viewBox)
            let scale = min(canvas.width / box.width, canvas.height / box.height)
            context.translateBy(x: (canvas.width - box.width * scale) / 2, y: (canvas.height - box.height * scale) / 2)
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: -box.minX, y: -box.minY)
            let stroke = StrokeStyle(lineWidth: Self.stroke / scale, lineCap: .round, lineJoin: .round)
            for part in icon.paths {
                let path = Self.path(part)
                if part.isFill { context.fill(path, with: .color(color)) } else { context.stroke(path, with: .color(color), style: stroke) }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private static func viewBox(_ raw: String) -> CGRect {
        let values = raw.split(whereSeparator: { $0 == " " || $0 == "," }).compactMap { Double($0) }
        guard values.count == 4, values[2] > 0, values[3] > 0 else { return CGRect(x: 0, y: 0, width: 24, height: 24) }
        return CGRect(x: values[0], y: values[1], width: values[2], height: values[3])
    }

    private static func path(_ part: IconPath_) -> Path {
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
