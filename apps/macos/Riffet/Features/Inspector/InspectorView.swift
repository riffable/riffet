import SwiftUI
import RiffetKit

struct UnsavedFilePreference: SwiftUI.PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

struct InspectorView: View {
    @State private var unsavedFile = false
    private struct ProcessesTarget: Identifiable {
        let id: String
        let title: String
    }

    let workbench: Workbench
    let chrome: PanelChrome
    /// The panel floats over the conversation.
    var floating = false
    @Environment(\.openSettings) private var openSettings
    /// The views shown since the panel appeared; they stay mounted behind the shown one while their tab is open.
    @State private var visited: Set<InspectorTab> = []
    /// LRU-ordered terminal tab IDs kept mounted behind other tabs up to `TERMINAL_BUDGET_KEEP_ALIVE_LIMIT`.
    @State private var visitedTerminals: [String] = []
    @State private var processesTarget: ProcessesTarget?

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
                let info = dock.terminals[id] ?? shell
                let controller = dock.existingController(for: id)
                // Shells in the same folder read alike: the second and later get a number, in the order they started.
                let base = shell.map(dock.name(of:)) ?? (id == workbench.selected?.terminalId || (dock.terminals[id] != nil && !dock.isPlainShell(id)) ? String(localized: "Agent 终端") : "Shell")
                seen[base, default: 0] += 1
                let title = seen[base] == 1 ? base : "\(base) \(seen[base]!)"
                let passwordInput = controller?.passwordInput ?? (info?.passwordInput?.boolValue ?? false)
                let recording = controller?.recording ?? (info?.recording?.boolValue ?? false)
                let commandRunning = controller?.commandRunning ?? info?.commandRunning?.boolValue
                let lastExitCode = controller?.lastExitCode ?? info?.lastExitCode.map { Int($0.int64Value) }
                let failedExit = (lastExitCode ?? 0) != 0 && commandRunning != true
                let ports = (controller?.listeningPorts.isEmpty == false ? controller?.listeningPorts : nil) ?? info?.listeningPorts ?? []
                let portsLine = ports.map { entry in
                    entry.processName.isEmpty ? ":\(entry.port)" : ":\(entry.port) (\(entry.processName))"
                }.joined(separator: " · ")
                let oomKills = max(controller?.cgroupOomKills ?? 0, info?.cgroupOomKills?.int64Value ?? 0)
                let tipParts: [String?] = [
                    controller?.customTitle ?? info?.customTitle ?? controller?.paneTitle ?? info?.paneTitle ?? title,
                    controller?.foregroundCommand ?? info?.foregroundCommand,
                    controller?.cwd ?? info?.cwd,
                    passwordInput ? String(localized: "密码输入中") : nil,
                    recording ? String(localized: "录制中") : nil,
                    portsLine.isEmpty ? nil : portsLine,
                    oomKills > 0 ? String(localized: "因内存不足终止进程 \(oomKills) 次") : nil,
                    (lastExitCode ?? 0) != 0 ? String(localized: "退出码 \(lastExitCode!)") : nil,
                ]
                var dedupedTip: [String] = []
                for part in tipParts.compactMap({ $0?.trimmingCharacters(in: .whitespacesAndNewlines) }) where !part.isEmpty {
                    if !dedupedTip.contains(part) { dedupedTip.append(part) }
                }
                return PanelTabItem(
                    tab: tab,
                    title: title,
                    symbol: "terminal",
                    tip: dedupedTip.joined(separator: " · "),
                    passwordInput: passwordInput,
                    recording: recording,
                    failedExit: failedExit,
                    listeningPort: ports.first.map { Int($0.port) },
                    portTip: portsLine.isEmpty ? nil : portsLine
                )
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
        VStack(spacing: 0) {
            InspectorHeader(floating: floating, chrome: chrome) {
                PanelTabBar(
                    items: items, selected: current,
                    select: { tab in
                        if let id = tab.terminalId { dock.focusTarget = id }
                        workbench.selectInspectorTab(tab)
                    },
                    close: { close($0, shown: items.map(\.tab)) },
                    newTab: { workbench.showInspector(.start) },
                    inspectPorts: { tab in
                        guard let id = tab.terminalId else { return }
                        let title = items.first { $0.tab == tab }?.title ?? ""
                        processesTarget = ProcessesTarget(id: id, title: title)
                    }
                )
            }
            content(views: views, current: current)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .environment(\.conversationProjectId, project?.id)
        }
        .onPreferenceChange(UnsavedFilePreference.self) { unsavedFile = $0 }
        .task(id: project?.id) { if let project { await dock.refresh(projectId: project.id) } }
        // A shell that ended on its own leaves its tab.
        .onChange(of: workbench.inspector.tabs.compactMap(\.terminalId).filter { dock.existingController(for: $0)?.exited == true }) { _, ended in
            if !ended.isEmpty, let project { Task { await dock.refresh(projectId: project.id) } }
        }
        .onChange(of: current, initial: true) { _, shown in
            visited.insert(shown)
            recordVisitedTerminal(shown)
            dock.readerChose(shown)
            if let project { dock.noteShown(shown, projectId: project.id) }
        }
        .onChange(of: workbench.inspector.tabs) { _, tabs in
            visited.formIntersection(tabs)
            let openTerminals = Set(tabs.compactMap(\.terminalId))
            visitedTerminals.removeAll { !openTerminals.contains($0) }
        }
        .onChange(of: workbench.inspectorKey) { _, _ in
            visited.removeAll()
            visitedTerminals.removeAll()
        }
        .onChange(of: views.filter(\.isPerSession).map(\.id), initial: true) { _, _ in
            workbench.prunePerSessionInspectorTabs()
        }
        .sheet(item: $processesTarget) { target in
            TerminalProcessesSheet(workbench: workbench, terminalId: target.id, title: target.title)
        }
    }

    private func recordVisitedTerminal(_ tab: InspectorTab) {
        guard let id = tab.terminalId else { return }
        visitedTerminals.removeAll { $0 == id }
        visitedTerminals.append(id)
        let limit = max(1, Int(BudgetsKt.TERMINAL_BUDGET_KEEP_ALIVE_LIMIT))
        if visitedTerminals.count > limit {
            visitedTerminals.removeFirst(visitedTerminals.count - limit)
        }
    }

    /// Terminal tabs kept mounted in the panel: any visited open terminal tab (within the LRU budget)
    /// plus the currently selected terminal tab.
    private func keptTerminalIds(in tabs: [InspectorTab], current: InspectorTab) -> [String] {
        let open = Set(tabs.compactMap(\.terminalId))
        var kept = visitedTerminals.filter { open.contains($0) }
        if let active = current.terminalId, !kept.contains(active) {
            kept.append(active)
        }
        return kept
    }

    /// Closing a plain shell's tab ends the shell, after asking once when a command runs in it; any
    /// other tab only leaves the panel.
    private func close(_ tab: InspectorTab, shown: [InspectorTab]) {
        if tab == .files, unsavedFile,
           !DrawnDialog.confirm(String(localized: "放弃未保存的修改？"), action: String(localized: "放弃修改"), kind: .danger) { return }
        dock.close(tab, projectId: project?.id ?? workbench.inspectorKey, panelKey: workbench.inspectorKey, among: shown)
    }

    @ViewBuilder
    private func content(views: [InspectorViewEntry], current: InspectorTab) -> some View {
        if let project {
            let tabs = workbench.inspector.tabs
            let keptTerminals = keptTerminalIds(in: tabs, current: current)
            ZStack {
                // Each view stays alive once opened, so switching back keeps its data, scroll
                // position and open page.
                ForEach(views.filter { tabs.contains($0.tab) && ($0.tab == current || visited.contains($0.tab)) }) { view in
                    view.makeView(workbench, project).keptAlive(hidden: view.tab != current)
                }
                // Opened terminal tabs stay alive across tab switches so SwiftUI state and the
                // underlying terminal surface are preserved without tear-down/recreation.
                ForEach(keptTerminals, id: \.self) { id in
                    TerminalTabPane(
                        workbench: workbench, projectId: project.id, terminalId: id,
                        title: dock.shells(of: project.id).first { $0.id == id }.map(dock.name(of:)) ?? String(localized: "Agent 终端"),
                        isShell: dock.isPlainShell(id),
                        end: { dock.requestEnd(id, projectId: project.id, panelKey: workbench.inspectorKey) }
                    )
                    .keptAlive(hidden: current != .terminal(id))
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
                if let symbol { Image(icon: symbol).font(RiffetFont.label).frame(width: 16) }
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
            Button(action: back) { Image(icon: closes ? "xmark" : "chevron.left").font(RiffetFont.text(RiffetTextSize.xs, weight: .medium)) }
                .buttonStyle(IconButtonStyle())
                .keyboardShortcut(.cancelAction)
                .tip(closes ? "关闭" : "返回")
                .accessibilityLabel(closes ? "关闭" : "返回")
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: title).font(RiffetFont.barTitle).foregroundStyle(palette.fg).lineLimit(1)
                if let subtitle, !subtitle.isEmpty {
                    Text(verbatim: subtitle).font(RiffetFont.footnote).foregroundStyle(palette.fg4).lineLimit(1).truncationMode(.head)
                }
            }
            Spacer(minLength: Space.sm)
            actions
        }
        .padding(.horizontal, Space.sm)
        .frame(height: InspectorMetrics.headerHeight)
    }
}

struct InspectorHeader: View {
    let floating: Bool
    let chrome: PanelChrome
    @ViewBuilder let tabs: PanelTabBar

    var body: some View {
        HStack(spacing: Space.sm) {
            tabs.panelDragHandle()
            Spacer(minLength: 0)
            PanelWindowControls(chrome: chrome)
        }
        .padding(.horizontal, Space.sm)
        // Floating, there is no header beside it to line up with.
        .frame(height: floating ? InspectorMetrics.floatingTabHeight : DisplayPreferences.shared.style.layout.header)
        .background {
            if floating {
                Color.clear
                    .panelDragHandle()
                    .pointerStyle(.grabIdle)
                    .allowsWindowActivationEvents()
            }
        }
    }
}

/// Sizes the side panel's bars share: the inspector's tab bar, a page's header and the terminal dock's.
enum InspectorMetrics {
    static var headerHeight: CGFloat { StyleSpec.riffet.layout.header }
    /// The grab strip and tabs share a single header when floating.
    static let grabHeight = Space.md
    static let floatingTabHeight = headerHeight - grabHeight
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
