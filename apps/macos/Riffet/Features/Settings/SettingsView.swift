import SwiftUI

/// The settings window, drawn by the app like the main window (DECISIONS 2026-12-12): a sidebar of
/// sections on the window's canvas, and the chosen section's page on the grouped surface, its name on
/// the row of the traffic lights. The command palette writes `PreferenceKey.settingsSection` and then
/// opens this window, so the selection is the stored value rather than a local default.
struct SettingsView: View {
    @AppStorage(PreferenceKey.settingsSection) private var sectionID = SettingsSection.general.rawValue
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var query = ""
    @FocusState private var searching: Bool

    /// The unified title bar's height: the traffic lights sit in its middle, and so do the page's name
    /// and the sidebar's first gap.
    private static let titleRow: CGFloat = 52 // design-rules: allow the system title bar's height, where the traffic lights are
    private static let sidebarWidth: CGFloat = 220 // design-rules: allow the settings sidebar's column

    private var selection: SettingsSection {
        // An earlier pane's selection or link lands on the pane that took it over; the pane reads the
        // stored value to open or scroll to what was asked for.
        SettingsSection(rawValue: sectionID)?.pane ?? .general
    }

    var body: some View {
        // A constant size range: a minimum on the content made the window measure every row of the
        // section's form on each change.
        WindowContentLayout(minimum: CGSize(width: 820, height: 600), ideal: CGSize(width: 1000, height: 820)) {
            split
        }
    }

    private var split: some View {
        HStack(spacing: 0) {
            sidebar
                .frame(width: Self.sidebarWidth)
                .frame(maxHeight: .infinity)
                .background(palette.bgSidebar)
            page
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(palette.bgGrouped)
        }
        .ignoresSafeArea(.container)
        // The system toolbar stays, empty and clear, as in the main window: it keeps the traffic lights
        // in the middle of a 52pt title bar. Clicks outside its one item reach the drawn rows under it.
        .toolbar {
            ToolbarItem(placement: .principal) { Color.clear.frame(width: 1, height: 1).accessibilityHidden(true) }
                .hideSharedToolbarBackground()
        }
        .toolbar(removing: .title)
        .toolbarBackgroundVisibility(.hidden, for: .windowToolbar)
        // Section changes keep the columns in place. The first presentation also needs the hosting
        // panes laid out before the window is visible (SettingsPaneController.viewWillAppear).
        .transaction { $0.disablesAnimations = true }
        .onChange(of: query) { _, value in
            // Keep the highlighted row and the page in step while filtering. A blank query leaves the
            // reader's choice alone.
            let trimmed = value.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty, let first = matches.first else { return }
            if !matches.contains(selection) { sectionID = first.rawValue }
        }
    }

    // MARK: Sidebar

    private var sidebar: some View {
        let style = DisplayPreferences.shared.style
        return VStack(alignment: .leading, spacing: 0) {
            WindowDragArea().frame(height: Self.titleRow)
            searchField
                .padding(.horizontal, Space.sm)
                .padding(.bottom, Space.xs)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if visibleGroups.isEmpty {
                        Text("没有匹配的设置")
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                            .padding(.horizontal, rowInset)
                            .padding(.vertical, Space.sm)
                    }
                    ForEach(visibleGroups) { entry in
                        if let title = entry.group.title {
                            Text(title)
                                .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                                .foregroundStyle(palette.fg4)
                                .padding(.leading, rowInset)
                                .padding(.top, Space.md)
                                .padding(.bottom, Space.xs)
                                .accessibilityAddTraits(.isHeader)
                        }
                        ForEach(entry.sections) { section in
                            CustomNavRow(symbol: section.symbol, title: section.title, selected: selection == section, style: style) {
                                sectionID = section.rawValue
                            }
                            .tip(section.summary)
                        }
                        ForEach(entry.webRows) { web in
                            CustomNavRow(symbol: web.symbol, title: web.title, mark: AnyView(
                                Image(icon: "arrow.up.right.square").font(RiffetFont.caption).foregroundStyle(palette.fg4)
                            ), style: style) {
                                if let workbench = model.workbench { WebHandoff.open(.settings(section: web.section), in: workbench) }
                            }
                            .tip("在 Web 中打开")
                        }
                    }
                }
                .padding(.horizontal, Space.sm)
                .padding(.bottom, Space.md)
            }
            .scrollIndicators(.automatic)
            // Keyboard navigation reaches the list as it reaches a button; ↑ ↓ then move the selection.
            .focusable(interactions: .activate)
            .focusEffectDisabled()
            .onKeyPress(.upArrow) { move(-1); return .handled }
            .onKeyPress(.downArrow) { move(1); return .handled }
        }
    }

    private var searchField: some View {
        HStack(spacing: Space.xs + Space.xxs) {
            Image(icon: "magnifyingglass")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg4)
            TextField("搜索设置", text: $query)
                .textFieldStyle(.plain)
                .font(RiffetFont.label)
                .focused($searching)
                .onExitCommand { query = ""; searching = false }
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(icon: "xmark.circle.fill").font(RiffetFont.caption).foregroundStyle(palette.fg4)
                }
                .buttonStyle(.plain)
                .tip("清除搜索")
                .accessibilityLabel("清除搜索")
            }
        }
        .padding(.horizontal, Space.sm)
        .frame(height: Space.xl + Space.xs)
        .background(palette.bgHover, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .overlay {
            if searching {
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous).strokeBorder(palette.accent, lineWidth: 1)
            }
        }
        // ⌘F reaches the field, as the system's search fields do.
        .background {
            Button { searching = true } label: { EmptyView() }
                .keyboardShortcut("f")
                .opacity(0)
                .accessibilityHidden(true)
        }
    }

    private func move(_ delta: Int) {
        let order = visibleGroups.flatMap(\.sections)
        guard !order.isEmpty else { return }
        let index = order.firstIndex(of: selection).map { min(max($0 + delta, 0), order.count - 1) } ?? 0
        sectionID = order[index].rawValue
    }

    // MARK: Page

    private var page: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Space.sm) {
                Text(selection.title)
                    .font(RiffetFont.dialogTitle)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                Spacer(minLength: Space.sm)
                if let web = retiredWebSection ?? selection.webSection, let workbench = model.workbench {
                    WebHandoffButton(page: .settings(section: web), workbench: workbench)
                }
            }
            .padding(.horizontal, Space.xl)
            .frame(height: Self.titleRow)
            .background(WindowDragArea())
            if let retired = retiredWebSection {
                WebSectionRedirect(section: retired)
            } else {
                SettingsPanes(section: selection, style: "\(palette.values.id)|\(palette.revision)") { section in
                    AnyView(
                        detail(section)
                            .environment(model)
                            .environment(\.palette, palette)
                            .environment(\.settingsPaneScope, section.scope)
                            .environment(\.onGroupedSurface, true)
                    )
                }
            }
        }
    }

    private var matches: [SettingsSection] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return SettingsSection.navigable }
        return SettingsSection.navigable.filter { section in
            let haystack = [section.title, section.summary, section.keywords].joined(separator: " ").lowercased()
            return haystack.contains(needle)
        }
    }

    private struct GroupEntry: Identifiable {
        let group: SettingsGroup
        let sections: [SettingsSection]
        let webRows: [WebSettingsRow]
        var id: SettingsGroup { group }
    }

    private var visibleGroups: [GroupEntry] {
        let allowed = Set(matches)
        return SettingsGroup.allCases.compactMap { group in
            let sections = group.sections.filter { allowed.contains($0) }
            let web = webRows(in: group)
            return sections.isEmpty && web.isEmpty ? nil : GroupEntry(group: group, sections: sections, webRows: web)
        }
    }

    /// The Web-only sections of [group] that match the search, while a server is connected.
    private func webRows(in group: SettingsGroup) -> [WebSettingsRow] {
        guard let workbench = model.workbench, WebHandoff.isAvailable(workbench) else { return [] }
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return WebSettingsRow.macCatalog.filter { $0.group == group && (needle.isEmpty || $0.title.lowercased().contains(needle)) }
    }

    /// Retired native panes whose persisted or deep-linked raw selection still has to land
    /// somewhere: the Web section that took the pane over. `projectConfigs` keeps its own target
    /// even though its pane collapses to `.agents`.
    private var retiredWebSection: String? {
        switch SettingsSection(rawValue: sectionID) {
        case .agents: "backends"
        case .modelProviders: "providers"
        case .channels: "channels"
        case .projectConfigs: "projects"
        case .cli: "backends"
        default: nil
        }
    }

    @ViewBuilder
    private func detail(_ section: SettingsSection) -> some View {
        switch section.pane {
        case .profile: ProfileSettings()
        case .general: GeneralSettings()
        case .appearance: ThemeSettings()
        case .window: WindowSettings()
        case .sidebar: SidebarSettings()
        case .tabs: TabsSettings()
        case .typography: TypographySettings()
        case .terminal: TerminalSettings()
        case .appIcon: AppIconSettings()
        case .sessionView: SessionViewSettings()
        case .input: InputSettings()
        case .shortcuts: ShortcutSettings()
        case .notifications: NotificationSettings()
        case .files: FilesSettings()
        case .auxiliaryModels: AuxiliaryModelSettings()
        case .quickChat: QuickChatSettingsView()
        case .assistant: AssistantSettingsView()
        case .workItems: WorkItemsSettingsView()
        case .connection: ConnectionSettings()
        case .shares: SharesSettings()
        case .server: ServerSettings()
        case .storage: StorageSettings()
        case .backup: BackupSettings()
        case .diagnostics: DiagnosticsSettings()
        default: AboutSettings()
        }
    }
}

/// The detail column. A section's view is built the first time it shows and kept, hidden, while the
/// window is open, so going back to it shows a view instead of building and measuring its form again.
/// Closing the window drops all but the current one, so the next visit loads fresh state.
private struct SettingsPanes: NSViewControllerRepresentable {
    let section: SettingsSection
    /// The palette's identity: a change rebuilds the kept sections' roots with the new one.
    let style: String
    let content: (SettingsSection) -> AnyView

    func makeNSViewController(context: Context) -> SettingsPaneController { SettingsPaneController() }

    func updateNSViewController(_ controller: SettingsPaneController, context: Context) {
        controller.show(section, style: style, content: content)
    }
}

final class SettingsPaneController: NSViewController {
    private final class Root: NSView {
        var onWindow: ((NSWindow?) -> Void)?
        var onLayout: (() -> Void)?
        override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); onWindow?(window) }
        override func layout() { super.layout(); onLayout?() }
        override func setFrameSize(_ newSize: NSSize) { super.setFrameSize(newSize); onLayout?() }
    }

    private var panes: [SettingsSection: NSHostingView<AnyView>] = [:]
    private static let keepsWork: Set<SettingsSection> = [
        .backup, .diagnostics, .input, .general, .window, .shares, .server, .connection,
    ]
    private var current: SettingsSection?
    private var style = ""
    private var closing: NSObjectProtocol?

    override func loadView() {
        let root = Root()
        root.onLayout = { [weak self] in self?.fit() }
        root.onWindow = { [weak self] window in self?.watch(window) }
        view = root
    }

    override func viewWillAppear() {
        super.viewWillAppear()
        // The representable's first update can install a pane while its root still has zero bounds.
        // Resolve the split view's column size, then the hosted form, before AppKit orders the
        // window in. Later opens reuse those bounds, which is why they did not show this first pass.
        (view.window?.contentView ?? view.superview ?? view).layoutSubtreeIfNeeded()
        view.layoutSubtreeIfNeeded()
        fit()
        if let current { panes[current]?.layoutSubtreeIfNeeded() }
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        // Opening settings focuses nothing (as on the web): AppKit hands the first key view, the search
        // field or a page's control, the focus and its ring.
        DispatchQueue.main.async { [weak self] in
            guard let window = self?.view.window, window.firstResponder is NSText || window.firstResponder is NSTextView else { return }
            window.makeFirstResponder(nil)
        }
    }

    deinit {
        if let closing { NotificationCenter.default.removeObserver(closing) }
    }

    fileprivate func show(_ section: SettingsSection, style: String, content: (SettingsSection) -> AnyView) {
        if style != self.style {
            self.style = style
            for (key, pane) in panes { pane.rootView = content(key) }
        }
        guard section != current else { return }
        let pane = panes[section] ?? {
            let pane = NSHostingView(rootView: content(section))
            // The column's size comes from the split view; measuring the form for constraints is wasted work.
            pane.sizingOptions = []
            // The window's title bar belongs to `SettingsView`. A pane bridging its own (empty) title
            // and toolbar re-tiled the title bar against it as the window opened.
            pane.sceneBridgingOptions = []
            panes[section] = pane
            return pane
        }()
        // Hidden rather than removed: a hosting view taken out of the window rebuilds and measures
        // everything when it comes back.
        let previous = current
        if let current, let old = panes[current] {
            old.isHidden = true
        }
        current = section
        // The section just left stays warm for a quick return; the others are released, except panes
        // that can hold unfinished work in their @State (a running backup, a save, a test), which a
        // rebuilt view would lose and let the user repeat.
        for (key, stale) in panes where key != section && key != previous && !Self.keepsWork.contains(key) {
            stale.removeFromSuperview()
            panes[key] = nil
        }
        // Adopt the available column size now; the initial size is finalized in viewWillAppear.
        pane.frame = view.bounds
        if pane.superview == nil { view.addSubview(pane) }
        pane.isHidden = false
        // Kept panes keep their tasks alive; tell the one on screen that this is the moment to
        // re-read anything another device may have changed.
        NotificationCenter.default.post(name: .settingsSectionDidShow, object: section.rawValue)
    }

    /// Only the section on screen follows the column's size; the hidden ones catch up when shown.
    private func fit() {
        guard let current, let pane = panes[current], pane.frame != view.bounds else { return }
        pane.frame = view.bounds
    }

    private func watch(_ window: NSWindow?) {
        if let closing { NotificationCenter.default.removeObserver(closing) }
        closing = window.map { window in
            NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.dropHidden() }
            }
        }
        // Keep the window's native presentation unanimated and single-row unified; layout preparation is separate above.
        window?.animationBehavior = .none
        window?.toolbarStyle = .unified
    }

    private func dropHidden() {
        for (key, pane) in panes where key != current {
            pane.removeFromSuperview()
            panes[key] = nil
        }
    }
}

/// The landing for a stored or deep-linked selection whose native pane was retired to Web
/// (mac-scope §3.5). It hands the reader to the Web section once and keeps a manual action for
/// when the first handoff did not open.
struct WebSectionRedirect: View {
    let section: String
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var didOpen = false

    var body: some View {
        if model.workbench == nil {
            NeedsServerView()
        } else {
            VStack(spacing: Space.lg) {
                Image(icon: "arrow.up.right.square")
                    .font(RiffetFont.body)
                    .foregroundStyle(palette.fg2)
                    .frame(width: 40, height: 40)
                    .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: Radius.container, style: .continuous))
                    .accessibilityHidden(true)
                Button {
                    open()
                } label: {
                    Text("在 Web 中打开")
                }
                .buttonStyle(SolidButtonStyle(kind: .primary))
                .disabled(model.workbench.map { !WebHandoff.isAvailable($0) } ?? true)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .task { open() }
        }
    }

    private func open() {
        guard !didOpen, let workbench = model.workbench, WebHandoff.isAvailable(workbench) else { return }
        didOpen = true
        WebHandoff.open(.settings(section: section), in: workbench)
    }
}
