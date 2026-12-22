import SwiftUI
import RiffetKit

/// Both catalogs keep the server's order within each group, including disabled packages.
struct PluginCatalog<Entry, Tile: View>: View {
    let entries: [Entry]
    let key: KeyPath<Entry, String>
    let group: (Entry) -> PluginGroup
    let scope: [String]
    var categories = true
    @ViewBuilder let tile: (Entry) -> Tile

    @State private var selected: PluginGroup?
    @State private var columns = 1
    @Environment(\.palette) private var palette
    @FocusState private var focused: String?

    var body: some View {
        let sections = Dictionary(grouping: entries, by: group)
        let groups = PluginGroup.allCases.filter { sections[$0] != nil }
        let active = categories ? selected.flatMap { sections[$0] == nil ? nil : $0 } : nil
        let shown = active.flatMap { sections[$0] } ?? groups.flatMap { sections[$0] ?? [] }
        VStack(alignment: .leading, spacing: Space.lg) {
            if categories && groups.count > 1 { tabs(groups, active: active) }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Space.md, alignment: .top), count: columns), spacing: Space.md) {
                ForEach(shown, id: key) { entry in tile(entry) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: Int.self) { proxy in
            // Compact TileGrid breakpoints, docs/design/system/components/navigation.md.
            proxy.size.width >= 896 ? 3 : proxy.size.width >= 576 ? 2 : 1
        } action: { columns = $0 }
        .onChange(of: scope) { selected = nil }
        .onChange(of: groups) { if let selected, !groups.contains(selected) { self.selected = nil } }
    }

    private func tabs(_ groups: [PluginGroup], active: PluginGroup?) -> some View {
        ScrollViewReader { scroll in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Space.xl) {
                    ForEach([nil] + groups.map(Optional.some), id: \.self) { group in
                        let chosen = group == active
                        let id = group?.wire ?? "all"
                        Button { selected = group } label: {
                            Text(title(group))
                                .font(RiffetFont.text(RiffetTextSize.sm, weight: chosen ? .medium : .regular))
                                .foregroundStyle(chosen ? palette.fg : palette.fg3)
                                .fixedSize()
                                .frame(height: Space.xxl + Space.sm)
                                .overlay(alignment: .bottom) {
                                    Rectangle().fill(palette.fg).modifier(TabUnderline(selected: chosen))
                                }
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focused($focused, equals: id)
                        .accessibilityAddTraits(chosen ? .isSelected : [])
                        .id(id)
                    }
                }
            }
            .accessibilityLabel("插件分类")
            .onChange(of: active) { scroll.scrollTo(active?.wire ?? "all") }
            .onChange(of: focused) { if let focused { scroll.scrollTo(focused) } }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _ in
                scroll.scrollTo(active?.wire ?? "all")
            }
        }
    }

    private func title(_ group: PluginGroup?) -> String {
        switch group {
        case nil: String(localized: "全部")
        case .agents: String(localized: "Agent")
        case .models: String(localized: "模型提供商")
        case .pages: String(localized: "页面")
        case .panels: String(localized: "侧边面板")
        case .sessions: String(localized: "会话")
        case .share: String(localized: "分享")
        case .bots: String(localized: "机器人")
        case .appearance: String(localized: "外观")
        case .background: String(localized: "后台")
        }
    }
}

struct PluginTile<Actions: View>: View {
    let title: String
    let source: String
    let version: String?
    let summary: String
    var installed: PluginDescriptor?
    var api: RiffetApi?
    var svg: String?
    enum StatusTone { case quiet, warning, danger }
    var enabled = true
    var problem: String?
    var problemTone: StatusTone = .danger
    let open: () -> Void
    @ViewBuilder let actions: (Bool) -> Actions
    @Environment(\.palette) private var palette
    @State private var hovering = false
    @FocusState private var focused: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: Space.md) {
            HStack(spacing: Space.md) {
                PluginMark(title: title, item: installed, api: api, svg: svg)
                    .opacity(enabled ? 1 : 0.5)
                    .allowsHitTesting(false)
                VStack(alignment: .leading, spacing: Space.xxs) {
                    Text(verbatim: title).font(RiffetFont.barTitle).foregroundStyle(enabled ? palette.fg : palette.fg3)
                    HStack(spacing: Space.xs) {
                        Text(verbatim: source)
                        if let version, !version.isEmpty {
                            Text(verbatim: "· v" + version).layoutPriority(1)
                        }
                    }
                    .font(RiffetFont.caption).foregroundStyle(palette.fg3)
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .allowsHitTesting(false)
                HStack(spacing: Space.sm) { actions(hovering || focused) }
                    .controlSize(.small).fixedSize()
            }
            Text(verbatim: problem ?? summary)
                .font(RiffetFont.caption)
                .riffetLineHeight(RiffetTextSize.xs)
                .foregroundStyle(problem == nil ? palette.fg2 : problemTone == .danger ? palette.danger : problemTone == .warning ? palette.warning : palette.fg3)
                .lineLimit(2)
                .frame(maxWidth: .infinity, minHeight: S(RiffetTextSize.xs.lineHeight) * 2, alignment: .topLeading)
                .allowsHitTesting(false)
        }
        .padding(Space.lg)
        .background {
            Button(action: open) {
                shape.fill(palette.bgElevated)
                    .overlay { if hovering { shape.fill(palette.bgHover) } }
                    .overlay(shape.strokeBorder(palette.line))
                    .contentShape(shape)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue([source, version, problem ?? summary].compactMap { $0 }.joined(separator: ", "))
        }
        .focusSection()
        .focused($focused)
        .onHover { hovering = $0 }
    }
}

/// Decode package artwork as an image only. An unavailable or invalid mark falls back to
/// the Agent, a declared symbol, or a single initial without changing the tile's geometry.
private struct PluginMark: View {
    let title: String
    let item: PluginDescriptor?
    let api: RiffetApi?
    let svg: String?
    @State private var image: NSImage?
    @Environment(\.palette) private var palette

    private struct Source: Hashable {
        let connection: ObjectIdentifier?
        let id: String?
        let version: String?
        let svg: String?
    }

    var body: some View {
        let side = Space.xxl + Space.sm
        let source = Source(connection: api.map(ObjectIdentifier.init), id: item?.id, version: item?.version, svg: svg ?? item?.icon?.svg)
        Group {
            if let image {
                Image(nsImage: image).resizable().scaledToFit().frame(width: side - Space.md, height: side - Space.md)
            } else if let agent = item?.declared?.agentBackends?.first {
                AgentIcon(id: agent.id, size: Space.xl, color: agentMarkColor(agent.id, palette) ?? palette.fg)
            } else if let symbol = item?.declared?.views?.compactMap(\.icon?.sfSymbol).first {
                Image(icon: symbol).font(RiffetFont.dialogTitle)
            } else {
                Text(verbatim: title.trimmingCharacters(in: .whitespaces).prefix(1).uppercased()).font(RiffetFont.dialogTitle)
            }
        }
        .foregroundStyle(palette.fg2)
        .frame(width: side, height: side)
        .background(palette.bgMuted, in: RoundedRectangle(cornerRadius: Radius.container, style: .continuous))
        .accessibilityHidden(true)
        .task(id: source) {
            image = nil
            guard let raw = source.svg, !raw.isEmpty else { return }
            let bytes: Data
            if let item {
                guard !item.rejected, let api, let data = try? await api.pluginIcon(pluginId: item.id, version: item.version ?? "") else { return }
                bytes = dataFromByteArray(bytes: data)
            } else {
                guard raw.utf8.count <= Int(BudgetsKt.PLUGIN_PACKAGE_BUDGET_ICON_BYTES) else { return }
                bytes = Data(raw.utf8)
            }
            guard !Task.isCancelled else { return }
            image = NSImage(data: bytes)
        }
    }
}
