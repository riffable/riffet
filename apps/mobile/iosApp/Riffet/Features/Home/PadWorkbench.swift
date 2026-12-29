import SwiftUI
import RiffetKit

/// The scene owns presentation state. Width only changes where these views are placed.
struct PadLayout: Equatable {
    var width: CGFloat = 0
    var height: CGFloat = 0
    var previousWidth: CGFloat = 0
    var inspectorRequested = false
    var windowed = false
    var isPad = true
    var connected = false
    var regular = false
    var verticalBar = false
    var division: CGRect?

    // The list and the page beside it both use phone controls. The fold sets
    // their boundaries, not the lifetime of the list or the selected session.
    var sessionColumns: (listWidth: CGFloat, detailInset: CGFloat)? {
        guard connected, !isPad, regular, verticalBar else { return nil }
        let minimum = RiffetMetrics.sidebarWidth
        if let division {
            guard division.height > division.width, division.minX >= minimum,
                  width - division.maxX >= minimum else { return nil }
            return (division.minX, division.maxX)
        }
        guard width >= 2 * minimum else { return nil }
        return (minimum, minimum)
    }

    var tabletop: CGRect? {
        guard let division, division.width > division.height, division.minY > 0,
              division.maxY < height else { return nil }
        return division
    }

    var usesBottomTabs: Bool { !isTablet && !verticalBar }
    var usesSideTabs: Bool { !isTablet && verticalBar }

    var controlInset: CGFloat { windowed ? RiffetMetrics.windowControlsInset : 0 }

    var isTablet: Bool {
        guard connected, division == nil, sessionColumns == nil else { return false }
        // A phone keeps its tab navigation until there is space for a permanent sidebar.
        if !isPad { return regular && width >= RiffetMetrics.dockedSidebarMinWidth }
        return width >= RiffetMetrics.tabletMinWidth
            && (height == 0 || height >= RiffetMetrics.smallWindowHeightThreshold)
    }
    var hasSessionList: Bool { sessionColumns != nil || sidebarDocked }
    var sidebarInset: CGFloat { sessionColumns?.detailInset ?? (sidebarDocked ? RiffetMetrics.sidebarWidth : 0) }

    var inspectorDocked: Bool { showsInspector && Self.canDockInspector(width) }
    var sidebarDocked: Bool {
        isTablet && width >= RiffetMetrics.dockedSidebarMinWidth &&
            (!inspectorDocked || width >= RiffetMetrics.sidebarWidth + RiffetMetrics.conversationMinWidth + RiffetMetrics.detailsWidth)
    }
    var showsInspector: Bool {
        isTablet && inspectorRequested &&
            !(width < previousWidth && Self.canDockInspector(previousWidth) && !Self.canDockInspector(width))
    }
    static func canDockInspector(_ width: CGFloat) -> Bool {
        width >= RiffetMetrics.conversationMinWidth + RiffetMetrics.detailsWidth
    }
}

extension GeometryProxy {
    var activeDivision: CGRect? {
        #if compiler(>=6.4)
        if #available(iOS 27.1, *) { return reservedRegions(kind: .division).first?.frame }
        #endif
        return nil
    }
}

private struct PadLayoutKey: EnvironmentKey { static let defaultValue = PadLayout() }
private struct PadSceneKey: EnvironmentKey { static let defaultValue: PadScene? = nil }

extension EnvironmentValues {
    var hasVerticalBar: Bool {
        #if compiler(>=6.4)
        if #available(iOS 27.1, *) { return toolbarVerticalEdge != nil }
        #endif
        return false
    }

    var padLayout: PadLayout {
        get { self[PadLayoutKey.self] }
        set { self[PadLayoutKey.self] = newValue }
    }
    var padScene: PadScene? {
        get { self[PadSceneKey.self] }
        set { self[PadSceneKey.self] = newValue }
    }
}

/// iPadOS 26 places window controls over the leading edge of a custom bar in a resized scene.
struct PadWindowMeasurement: UIViewRepresentable {
    let changed: (Bool) -> Void

    func makeUIView(context: Context) -> MeasureView { MeasureView() }
    func updateUIView(_ view: MeasureView, context: Context) {
        view.changed = changed
        view.measure()
    }

    final class MeasureView: UIView {
        var changed: ((Bool) -> Void)?
        private var previous: Bool?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            measure()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            measure()
        }

        func measure() {
            guard #available(iOS 26, *), let window, let scene = window.windowScene else { return }
            let windowed = window.bounds.width < scene.screen.bounds.width || window.bounds.height < scene.screen.bounds.height
            guard windowed != previous else { return }
            previous = windowed
            DispatchQueue.main.async { [weak self] in self?.changed?(windowed) }
        }
    }
}

@Observable final class PadScene {
    var sidebarOpen = false
    var inspectorOpen = false
    var searchRequest = 0
    var taskSearchOpen = false
    var settingsOpen = false
    var sidebarPicker = false

    func search() {
        sidebarOpen = true
        searchRequest += 1
    }
}

struct PadScrim: View {
    let dismiss: () -> Void
    var body: some View {
        Color.black.opacity(RiffetMetrics.floatingShadowOpacity)
            .ignoresSafeArea()
            .onTapGesture(perform: dismiss)
            .accessibilityHidden(true)
    }
}

struct PadPaneShadow: ViewModifier {
    let floating: Bool
    func body(content: Content) -> some View {
        content.riffetFloatingShadow(visible: floating)
    }
}

struct PadSidebar: View {
    let workbench: Workbench
    let sessionID: String?
    let actions: RouteAction
    let new: () -> Void
    let team: () -> Void
    let inbox: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.padScene) private var scene
    @Environment(\.padLayout) private var layout
    @State private var switcher = false
    @State private var panel: Panel?
    @State private var downloaded: ImportedAttachment?

    private enum Panel: String, Identifiable {
        case pair, downloads, terminals, plugins, stats
        var id: Self { self }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            serverRow
            row(String(localized: "新会话", bundle: .riffet), symbol: "square.and.pencil", action: new)
            row(String(localized: "搜索", bundle: .riffet), symbol: "magnifyingglass") { scene?.search() }
            row(String(localized: "收件箱", bundle: .riffet), symbol: "tray", badge: workbench.inboxBadgeCount, action: inbox)
            row(RootTab.assistant.title(team: workbench.teamMembers != nil),
                symbol: workbench.teamMembers == nil ? "sparkles" : "person.2", suffix: runningMembers, action: team)
            SessionHomeView(workbench: workbench, openSessionID: sessionID, onOpen: actions, sidebar: true)
            HStack(spacing: 0) {
                row(String(localized: "设置", bundle: .riffet), symbol: "gearshape") { scene?.settingsOpen = true }
                icon(String(localized: "下载", bundle: .riffet), "arrow.down.to.line") { panel = .downloads }
                icon(String(localized: "继续终端会话", bundle: .riffet), "terminal") { panel = .terminals }
                icon(String(localized: "插件中心", bundle: .riffet), "square.grid.2x2") { panel = .plugins }
            }.padding(.trailing, RiffetMetrics.floatingGap)
        }
        .background(palette.bgSidebar.ignoresSafeArea())
        .sheet(item: $panel) { destination in
            switch destination {
            case .pair: NavigationStack { PairingView(model: model) }
            case .downloads: DocumentAttachmentPicker { result in
                panel = nil
                if case let .success(files) = result {
                    downloaded = files.first
                    files.dropFirst().forEach { $0.removeLocalCopy() }
                }
            }
            case .terminals:
                ExternalSessionPicker(workbench: workbench, projectID: nil) { actions.run(.session($0, false)) }
            case .plugins: NavigationStack { PluginListView(workbench: workbench) }
            case .stats: NavigationStack { NativeStatsView(workbench: workbench) }
            }
        }
        .sheet(isPresented: Binding(get: { downloaded != nil }, set: { if !$0 { downloaded?.removeLocalCopy(); downloaded = nil } })) {
            if let downloaded { FilePreview(url: downloaded.url) }
        }
    }

    private var runningMembers: Int {
        let projects = Set((workbench.teamMembers ?? []).compactMap(\.projectId))
        return workbench.homeList.sessions.filter { $0.state.isActive && projects.contains($0.projectId) }.count
    }

    private var serverRow: some View {
        Button { switcher = true } label: {
            HStack(spacing: RiffetMetrics.floatingGap) {
                Circle().fill(workbench.serverReachable ? palette.success : palette.fg4)
                    .frame(width: RiffetMetrics.floatingGap, height: RiffetMetrics.floatingGap)
                Text(model.pairedServers.first(where: model.isCurrent)?.displayName ?? workbench.baseURL.host ?? "")
                    .riffetFont(.barTitle, weight: .medium).lineLimit(1)
                Image(systemName: "chevron.down").riffetFont(.caption).foregroundStyle(palette.fg3)
                Spacer(minLength: 0)
            }
            .foregroundStyle(palette.fg)
            .padding(.horizontal, RiffetMetrics.pageInset)
            .padding(.leading, layout.controlInset)
            .frame(minHeight: RiffetMetrics.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetRowPressStyle.sidebar)
        .accessibilityIdentifier("ipadServerSwitcher")
        .onChange(of: switcher) { _, open in scene?.sidebarPicker = open }
        .riffetAdaptivePicker(isPresented: $switcher, onDismiss: { panel = pendingPanel; pendingPanel = nil }) {
            PadServerSwitcher(workbench: workbench, close: { switcher = false }, pair: { openAfterSwitcher(.pair) }, stats: { openAfterSwitcher(.stats) })
        }
    }

    @State private var pendingPanel: Panel?
    private func openAfterSwitcher(_ next: Panel) {
        pendingPanel = next
        switcher = false
    }

    private func row(_ title: String, symbol: String, suffix: Int = 0, badge: Int = 0, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: RiffetMetrics.groupGap) {
                Image(systemName: symbol).foregroundStyle(palette.fg2).frame(width: RiffetMetrics.iconSlot)
                Text(title).riffetFont(.body).lineLimit(1)
                Spacer(minLength: 0)
                if badge > 0 {
                    Text(badge > 99 ? "99+" : badge.formatted())
                        .riffetFont(.caption, weight: .semibold)
                        .monospacedDigit()
                        .foregroundStyle(palette.danger)
                }
                if suffix > 0 {
                    RunningArc(color: palette.accent)
                        .frame(width: RiffetMetrics.terminalInset * 2, height: RiffetMetrics.terminalInset * 2)
                    Text(suffix.formatted()).riffetFont(.caption).foregroundStyle(palette.fg3)
                }
            }
            .foregroundStyle(palette.fg)
            .padding(.horizontal, RiffetMetrics.floatingGap)
            .frame(minHeight: RiffetMetrics.hitTarget)
            .contentShape(Rectangle())
        }.buttonStyle(RiffetRowPressStyle.sidebar)
    }

    private func icon(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).riffetFont(.body).foregroundStyle(palette.fg2)
                .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
        }.buttonStyle(RiffetDimPressStyle()).accessibilityLabel(title)
    }
}

private struct PadServerSwitcher: View {
    let workbench: Workbench
    let close: () -> Void
    let pair: () -> Void
    let stats: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    /// The same reads and the same cache as the phone's side panel: global scope, kept per server on this device.
    private var figures: DrawerFigures { DrawerFigures.of(workbench.baseURL) }

    var body: some View {
        ViewThatFits(in: .vertical) {
            sections.fixedSize(horizontal: false, vertical: true)
            ScrollView { sections }.riffetHideTopScrollEdge()
        }
        .task(id: DrawerFigures.readKey(workbench)) { await figures.refresh(workbench) }
    }

    private var sections: some View {
        VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap) {
            RiffetSectionTitle(String(localized: "服务器", bundle: .riffet))
            ForEach(model.pairedServers, id: \.origin) { server in
                let current = model.isCurrent(server)
                Button {
                    if current { close() } else { Task { if await model.switchServer(server) { close() } } }
                } label: {
                    item(server.displayName, symbol: "server.rack", value: model.serverFailures[server.origin])
                        .background(current ? palette.bgActive : .clear, in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius))
                }.buttonStyle(RiffetRowPressStyle.rounded).accessibilityAddTraits(current ? .isSelected : [])
            }
            Button(action: pair) { item(String(localized: "添加服务器", bundle: .riffet), symbol: "plus") }.buttonStyle(RiffetRowPressStyle.rounded)
            if !figures.quotas.isEmpty {
                RiffetSectionTitle(String(localized: "用量", bundle: .riffet))
                ForEach(figures.quotas) { quota in
                    HStack(spacing: RiffetMetrics.floatingGap) {
                        AgentGlyph(agent: quota.agent, size: RiffetMetrics.pageInset)
                        Text(workbench.agentLabel(quota.agent)).riffetFont(.body).lineLimit(1)
                        Spacer()
                        Text(quota.left).riffetFont(.caption, weight: quota.leftPercent < 20 ? .semibold : nil)
                            .foregroundStyle(quota.leftPercent <= 0 ? palette.danger : quota.leftPercent < 20 ? palette.warning : palette.fg3).lineLimit(1)
                    }.padding(.horizontal, RiffetMetrics.floatingGap).frame(minHeight: RiffetMetrics.hitTarget)
                }
                Button(action: stats) { item(String(localized: "使用统计", bundle: .riffet), symbol: "chart.bar") }.buttonStyle(RiffetRowPressStyle.rounded)
            }
        }.padding(RiffetMetrics.pageInset)
    }

    private func item(_ title: String, symbol: String, value: String? = nil) -> some View {
        HStack(spacing: RiffetMetrics.floatingGap) {
            Image(systemName: symbol).foregroundStyle(palette.fg3)
            Text(title).riffetFont(.body).lineLimit(1)
            Spacer()
            if let value { Text(value).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
        }
        .foregroundStyle(palette.fg)
        .padding(.horizontal, RiffetMetrics.floatingGap)
        .frame(minHeight: RiffetMetrics.hitTarget)
        .contentShape(Rectangle())
    }
}
