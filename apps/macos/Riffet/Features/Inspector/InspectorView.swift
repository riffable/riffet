import SwiftUI
import RiffetKit

struct InspectorView: View {
    let workbench: Workbench
    let chrome: PanelChrome
    /// The panel floats over the conversation.
    var floating = false
    @Environment(\.palette) private var palette
    @Environment(\.openSettings) private var openSettings
    /// The views shown since the panel appeared; they stay mounted behind the shown one while their tab is open.
    @State private var visited: Set<InspectorTab> = []

    private var project: Project? { workbench.currentProject }
    private var dock: TerminalDock { workbench.terminalDock }

    /// The tabs on screen: a view that is not on offer now (its plugin is off) keeps its place in the
    /// stored list without showing, and shows again when it returns.
    private func items(_ views: [InspectorViewEntry]) -> [PanelTabItem] {
        let tabs = workbench.inspector.tabs
        let shells = project.map { dock.shells(of: $0.id) } ?? []
        var seen: [String: Int] = [:]
        let items: [PanelTabItem] = tabs.compactMap { tab in
            if tab.isStart { return PanelTabItem(tab: tab, title: String(localized: "新标签页"), symbol: "square.grid.2x2") }
            if let id = tab.terminalId {
                let shell = shells.first { $0.id == id }
                // Shells in the same folder read alike: the second and later get a number, in the order they started.
                let base = shell.map(dock.name(of:)) ?? (id == workbench.selected?.terminalId || (dock.terminals[id] != nil && !dock.isPlainShell(id)) ? String(localized: "Agent 终端") : "Shell")
                seen[base, default: 0] += 1
                let title = seen[base] == 1 ? base : "\(base) \(seen[base]!)"
                return PanelTabItem(tab: tab, title: title, symbol: "terminal", tip: [shell?.paneTitle, shell?.cwd].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " — "))
            }
            return views.first { $0.tab == tab }.map { PanelTabItem(tab: tab, title: $0.title, symbol: $0.symbol) }
        }
        return items.isEmpty ? [PanelTabItem(tab: .start, title: String(localized: "新标签页"), symbol: "square.grid.2x2")] : items
    }

    var body: some View {
        let views = workbench.inspectorViews
        let items = items(views)
        let stored = workbench.inspector.tab
        let current = items.contains { $0.tab == stored } ? stored : items[0].tab
        let style = DisplayPreferences.shared.style
        VStack(spacing: 0) {
            HStack(spacing: Space.sm) {
                PanelTabBar(
                    items: items, selected: current,
                    select: { tab in
                        if let id = tab.terminalId { dock.focusTarget = id }
                        workbench.setInspector { $0.tab = tab }
                    },
                    close: { close($0, shown: items.map(\.tab)) },
                    newTab: { workbench.showInspector(.start) }
                )
                Spacer(minLength: 0)
                PanelWindowControls(chrome: chrome)
            }
            .padding(.horizontal, Space.sm)
            // Floating, there is no header beside it to line up with.
            .frame(height: floating ? InspectorMetrics.floatingHeaderHeight : style.layout.header)
            .panelDragHandle()
            content(views: views, current: current)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .environment(\.conversationProjectId, project?.id)
        }
        .background(floating ? palette.bg : Color.clear)
        .task(id: project?.id) { if let project { await dock.refresh(projectId: project.id) } }
        // A shell that ended on its own leaves its tab.
        .onChange(of: workbench.inspector.tabs.compactMap(\.terminalId).filter { dock.existingController(for: $0)?.exited == true }) { _, ended in
            if !ended.isEmpty, let project { Task { await dock.refresh(projectId: project.id) } }
        }
        .onChange(of: current, initial: true) { _, shown in
            visited.insert(shown)
            dock.readerChose(shown)
            if let project { dock.noteShown(shown, projectId: project.id) }
        }
        .onChange(of: workbench.inspector.tabs) { _, tabs in visited.formIntersection(tabs) }
    }

    /// Closing a plain shell's tab ends the shell, after asking once when a command runs in it; any
    /// other tab only leaves the panel.
    private func close(_ tab: InspectorTab, shown: [InspectorTab]) {
        dock.close(tab, projectId: project?.id ?? workbench.inspectorKey, among: shown)
    }

    @ViewBuilder
    private func content(views: [InspectorViewEntry], current: InspectorTab) -> some View {
        if let project {
            let tabs = workbench.inspector.tabs
            ZStack {
                // Each view stays alive once opened, so switching back keeps its data, scroll
                // position and open page.
                ForEach(views.filter { tabs.contains($0.tab) && ($0.tab == current || visited.contains($0.tab)) }) { view in
                    view.makeView(workbench, project).keptAlive(hidden: view.tab != current)
                }
                if current.isStart {
                    if views.isEmpty && workbench.assistantContext {
                        // Every view is turned off in settings.
                        ContentUnavailableView {
                            Label("没有显示的视图", icon: "sidebar.right")
                        } actions: {
                            Button("打开设置") {
                                UserDefaults.standard.set(SettingsSection.window.rawValue, forKey: PreferenceKey.settingsSection)
                                openSettings()
                            }.buttonStyle(SolidButtonStyle(kind: .secondary))
                        }
                    } else {
                        PanelStart(workbench: workbench, project: project, views: views, offersShell: !workbench.assistantContext)
                    }
                } else if let id = current.terminalId {
                    TerminalTabPane(
                        workbench: workbench, projectId: project.id, terminalId: id,
                        title: dock.shells(of: project.id).first { $0.id == id }.map(dock.name(of:)) ?? String(localized: "Agent 终端"),
                        isShell: dock.isPlainShell(id),
                        end: { dock.requestEnd(id, projectId: project.id) }
                    )
                }
            }
        } else {
            ContentUnavailableView("没有打开的项目", icon: "folder")
        }
    }
}

/// A tab in a row of pills: the current one on the neutral `bgActive` fill, as a sidebar row (DECISIONS
/// 2026-12-12). With a symbol it is the icon alone, a 28pt square, and the current one adds its name;
/// without one, the name alone.
struct PillTab: View {
    let title: String
    var symbol: String? = nil
    /// A row under the panel's own (a view's sections): a step smaller, so it reads as one level down.
    var compact = false
    let selected: Bool
    let style: StyleSpec
    let action: () -> Void
    @Environment(\.palette) private var palette
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.xs + 2) {
                if let symbol { Image(icon: symbol).font(.riffet(size: S(13))).frame(width: 16) }
                if selected || symbol == nil { Text(verbatim: title).font(.riffet(size: S(compact ? style.text.secondary : style.text.body))).lineLimit(1) }
            }
            .foregroundStyle(selected ? palette.fg : palette.fg3)
            .padding(.horizontal, symbol != nil && !selected ? 0 : compact ? Space.xs + 2 : Space.sm)
            .frame(minWidth: compact ? 24 : 28, minHeight: compact ? 24 : 28)
            .background(selected ? palette.bgActive : (hovering ? palette.bgHover : .clear), in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .tip(symbol == nil ? "" : title)
    }
}

/// The bar at the top of a pushed detail page: back, what it is, and its actions.
struct DetailHeader<Actions: View>: View {
    let title: String
    let subtitle: String?
    let back: () -> Void
    /// In a sheet the way back closes it.
    var closes = false
    @ViewBuilder let actions: Actions
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.sm) {
            Button(action: back) { Image(icon: closes ? "xmark" : "chevron.left").font(.riffet(size: S(12), weight: .medium)) }
                .buttonStyle(IconButtonStyle())
                .keyboardShortcut(.cancelAction)
                .tip(closes ? "关闭" : "返回")
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.riffet(size: S(13), weight: .medium)).foregroundStyle(palette.fg).lineLimit(1)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle).font(.riffet(size: S(11))).foregroundStyle(palette.fg4).lineLimit(1).truncationMode(.head)
                }
            }
            Spacer(minLength: Space.sm)
            actions
        }
        .padding(.horizontal, Space.sm)
        .frame(height: InspectorMetrics.headerHeight)
    }
}

/// Sizes the side panel's bars share: the inspector's tab bar, a page's header and the terminal dock's.
enum InspectorMetrics {
    static let headerHeight: CGFloat = 44
    /// The floating panel's tab bar.
    static let floatingHeaderHeight: CGFloat = 40
}

/// The rule between a bar and the page under it, or between parts of a floating surface: a hairline in
/// `line`, inset from both edges. Bars and floating surfaces never draw a full-width line
/// (DECISIONS 2026-12-12); the panel's tab row draws none at all.
struct PanelRule: View {
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var scale

    var body: some View {
        Rectangle().fill(palette.line).frame(height: 1 / scale).padding(.horizontal, Space.md)
    }
}

private struct InspectorPanelVisibleKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    /// False inside a page kept alive behind another one: periodic work waits until it is shown again.
    var inspectorPanelVisible: Bool {
        get { self[InspectorPanelVisibleKey.self] }
        set { self[InspectorPanelVisibleKey.self] = newValue }
    }
}

private struct KeptAlive: ViewModifier {
    let hidden: Bool
    @Environment(\.inspectorPanelVisible) private var visible

    func body(content: Content) -> some View {
        content
            .opacity(hidden ? 0 : 1)
            .allowsHitTesting(!hidden)
            .accessibilityHidden(hidden)
            // Keyboard shortcuts (a detail page's Esc) must not fire from behind the shown page.
            .disabled(hidden)
            .environment(\.inspectorPanelVisible, visible && !hidden)
    }
}

extension View {
    /// Keeps a page mounted, with its state and scroll position, while another one is shown over it.
    func keptAlive(hidden: Bool) -> some View { modifier(KeptAlive(hidden: hidden)) }
}

func copyToPasteboard(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
}
