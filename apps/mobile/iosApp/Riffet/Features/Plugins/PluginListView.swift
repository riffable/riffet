import SwiftUI
import RiffetKit

// 设置 › 插件 (docs/design/plugin-clients.md §5.2): one row per plugin with its state. A plugin with a `main` view
// drawn as a page opens that page; the others open their plugin page. Installing, upgrading, switching on and off,
// the market, logs and diagnostics stay on the web.

extension PluginDescriptor {
    var shownTitle: String { localizedText(title, fallback: name.isEmpty ? id : name) }
    var shownDescription: String? {
        let text = localizedText(description_, fallback: "")
        return text.isEmpty ? nil : text
    }
    /// Responsive full-screen web code view (`main` location, `web` client, `layout == "responsive"`, valid `webEntry`).
    var mainWebView: ViewDeclaration? {
        guard webEntry != nil, compatibility?.web?.ok != false else { return nil }
        return declared?.views?.first {
            $0.renderer == nil && $0.layout == "responsive" && $0.locations.contains("main") && $0.clients.contains("web")
        }
    }
    /// The full page a phone can open: a `main` view the host draws as a plugin page.
    var mainPageView: ViewDeclaration? {
        declared?.views?.first { $0.locations.contains("main") && $0.renderer?.kind == "page" }
    }
    /// Where the full page starts; nil is the plugin page's own root.
    var mainPageRoot: String? { mainPageView?.renderer?.root }
    var agentIDs: [String] { declared?.agentBackends?.map(\.id) ?? [] }
}

struct PluginListView: View {
    let workbench: Workbench
    @State private var query = ""
    @Environment(\.palette) private var palette
    private var plugins: PluginState { workbench.plugins }
    private var needle: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var shown: [PluginDescriptor] {
        plugins.directory.plugins.filter {
            needle.isEmpty || "\($0.shownTitle) \($0.shownDescription ?? "")".localizedCaseInsensitiveContains(needle)
        }
    }

    var body: some View {
        let all = shown
        // By where each plugin shows up (plugins.md §13); the ones that are off last, in the same order.
        let placed = all.map { (plugin: $0, group: $0.placement) }
        let on = Dictionary(grouping: placed.filter { $0.plugin.enabled }, by: \.group).mapValues { $0.map(\.plugin) }
        let off = PluginGroup.allCases.flatMap { group in placed.filter { !$0.plugin.enabled && $0.group == group }.map(\.plugin) }
        RiffetList {
            if let error = plugins.directory.error, plugins.directory.loaded || !plugins.directory.loading {
                RiffetNotice.section(.error, error.isEmpty ? String(localized: "无法读取插件", bundle: .riffet) : error,
                                     actionTitle: String(localized: "重试", bundle: .riffet)) { plugins.server?.plugins.refresh() }
            }
            ForEach(PluginGroup.allCases.filter { on[$0] != nil }, id: \.self) { group in
                Section { ForEach(on[group] ?? [], id: \.id) { row($0) } } header: { RiffetSectionTitle(Self.title(group)) }
            }
            if !off.isEmpty {
                Section { ForEach(off, id: \.id) { row($0) } } header: { RiffetSectionTitle(String(localized: "已停用", bundle: .riffet)) }
            }
        }
        .overlay {
            if !plugins.directory.loaded && plugins.directory.error == nil { ProgressView() }
            else if plugins.directory.loaded && plugins.directory.plugins.isEmpty {
                ContentUnavailableView(String(localized: "没有插件", bundle: .riffet), systemImage: "puzzlepiece")
            } else if all.isEmpty && !needle.isEmpty { ContentUnavailableView.search(text: needle) }
        }
        .navigationTitle(String(localized: "插件中心", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .riffetSearchable(text: $query, prompt: String(localized: "搜索插件", bundle: .riffet))
        .refreshable { plugins.server?.plugins.refresh() }
        .task { plugins.server?.plugins.ensureLoaded() }
    }

    private static func title(_ group: PluginGroup) -> String {
        switch group {
        case .agents: String(localized: "Agent", bundle: .riffet)
        case .models: String(localized: "模型提供商", bundle: .riffet)
        case .pages: String(localized: "页面", bundle: .riffet)
        case .panels: String(localized: "侧边面板", bundle: .riffet)
        case .sessions: String(localized: "会话", bundle: .riffet)
        case .share: String(localized: "分享", bundle: .riffet)
        case .bots: String(localized: "机器人", bundle: .riffet)
        case .appearance: String(localized: "外观", bundle: .riffet)
        case .background: String(localized: "后台", bundle: .riffet)
        }
    }

    @ViewBuilder private func row(_ plugin: PluginDescriptor) -> some View {
        NavigationLink {
            if let webView = plugin.mainWebView, plugin.enabled {
                PluginWebScreen(workbench: workbench, plugin: plugin, view: webView)
            } else if let view = plugin.mainPageView, plugin.enabled {
                PluginPageScreen(workbench: workbench, plugin: plugin, root: plugin.mainPageRoot, mainView: view)
            } else {
                PluginPageScreen(workbench: workbench, plugin: plugin)
            }
        } label: { PluginRowLabel(plugin: plugin) }
        .accessibilityIdentifier("plugin.\(plugin.id)")
    }
}

/// A plugin's row: its mark, name and one line of what it is; the state only when it is not the usual one.
struct PluginRowLabel: View {
    let plugin: PluginDescriptor
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            // A plugin that is off fades its mark and name (plugins.md §13).
            SettingsGlyphTile { PluginGlyph(plugin: plugin, name: plugin.shownTitle, size: 18) }.opacity(plugin.enabled ? 1 : 0.5)
            VStack(alignment: .leading, spacing: 2) {
                Text(plugin.shownTitle).riffetFont(.body).foregroundStyle(plugin.enabled ? palette.fg : palette.fg3).lineLimit(1)
                if let description = plugin.shownDescription {
                    Text(description).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let state = PluginStateWord(plugin) {
                Text(state.text).riffetFont(.caption).foregroundStyle(state.color(palette)).lineLimit(1)
            }
        }
    }
}

/// The word a plugin's row ends with: only a state that needs a look.
struct PluginStateWord {
    enum Tone { case warning, danger, quiet }
    let text: String
    let tone: Tone
    init?(_ plugin: PluginDescriptor) {
        guard plugin.enabled else { return nil }
        switch plugin.status?.state {
        case "attention": text = String(localized: "需要处理", bundle: .riffet); tone = .warning
        case "unavailable": text = String(localized: "不可用", bundle: .riffet); tone = .danger
        default: return nil
        }
    }
    func color(_ palette: Palette) -> Color {
        switch tone {
        case .warning: palette.warning
        case .danger: palette.danger
        case .quiet: palette.fg3
        }
    }
}

/// A plugin's mark, as the web's `PluginMark`: its Agent's logo when it is in the Agent group, the icon of the view that
/// places it, else its name's first letter, so a group never repeats one glyph down its rows (foundations §12.5).
struct PluginGlyph: View {
    let plugin: PluginDescriptor?
    let name: String
    var size: CGFloat = 18
    @Environment(\.pluginState) private var plugins
    @Environment(\.palette) private var palette

    /// The view locations that put a plugin in each group, for the view whose icon stands for it.
    private static let groupLocations: [PluginGroup: Set<String>] = [
        .pages: ["main", "navigation"], .panels: ["sidebar", "panel", "file"], .sessions: ["session-view"],
    ]

    private var group: PluginGroup? { plugin?.placement }
    private var agent: String? { group == .agents ? plugin?.agentIDs.first : nil }
    private var view: ViewDeclaration? {
        guard let group, let locations = Self.groupLocations[group] else { return nil }
        return plugin?.declared?.views?.first { $0.locations.contains(where: locations.contains) }
    }

    var body: some View {
        mark.task(id: view?.id) { if let view, view.icon?.svg != nil { await plugins?.loadViewIcon(view.id) } }
    }

    @ViewBuilder private var mark: some View {
        if let agent {
            AgentGlyph(agent: agent, size: size, color: palette.fg2)
        } else if let view, let icon = plugins?.viewIcon(view.id) {
            IconPathsView(icon: icon, size: size, color: palette.fg2)
        } else if let view, let symbol = view.icon?.sfSymbol {
            Image(systemName: symbol)
                .font(.system(size: size * 0.8)) // design-rules: allow symbol sized to the tile like the drawn marks
                .foregroundStyle(palette.fg2)
                .frame(width: size, height: size)
        } else {
            Text(verbatim: name.trimmingCharacters(in: .whitespaces).first.map { String($0).localizedUppercase } ?? "?")
                .riffetFont(size > 18 ? .headline : .label, weight: .medium)
                .foregroundStyle(palette.fg2)
                .frame(width: size, height: size)
        }
    }
}
