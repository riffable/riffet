import SwiftUI
import RiffetKit

// A plugin page on the phone (docs/design/system/plugins.md §6, plugin-clients.md §5.2): the host's status, the
// blocks of the extension points it implements, then the plugin's own sections, all drawn with system
// controls. Subpages push up to the shared depth limit; a page that shows as a `main` view starts at its root and has a
// way to the plugin's page in its bar. Every change goes to the server, one at a time, and the page is redrawn
// from its answer.

/// The page kinds beyond the six every client draws (`PLUGIN_PAGE_EXTRA_KINDS`).
let pluginPageKinds = ["meter", "agent", "link"]

/// One screen's page: its controller (its own path, so a pushed subpage has its own) and the state it mirrors.
@MainActor @Observable
final class PluginPageModel {
    let server: PluginServer
    @ObservationIgnored nonisolated(unsafe) let controller: PluginPageController
    private(set) var state: PluginPageState
    @ObservationIgnored private let subscriptions = FlowSubscriptions()

    let readsPage: Bool
    private(set) var bots: PluginBots?
    private(set) var botError: String?
    @ObservationIgnored private var botRead = 0

    func readBots(_ plugin: PluginDescriptor) async {
        botRead += 1
        let read = botRead
        botError = nil
        do {
            let result = try await server.botAccounts(plugin: plugin)
            guard !Task.isCancelled, botRead == read else { return }
            bots = result
        } catch {
            if !Task.isCancelled, botRead == read { botError = error.riffetMessage }
        }
    }

    init(server: PluginServer, pluginID: String, root: String?, readsPage: Bool) {
        self.server = server
        self.readsPage = readsPage
        controller = server.pageController(pluginId: pluginID, root: root, kinds: pluginPageKinds)
        state = controller.state.value
        subscriptions.observe(controller.state) { [weak self] in self?.state = $0 }
        if readsPage { controller.load() }
    }

    deinit { controller.close() }

    func item(key: String) -> PluginPageItem? {
        state.page?.sections.lazy.flatMap(\.items).first { $0.key == key }
    }
}

/// The trailing puzzle button returns to a settings page already on the stack.
struct PluginSettingsAction: View {
    let workbench: Workbench
    let plugin: PluginDescriptor
    let fromSettings: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Group {
            if fromSettings {
                Button { dismiss() } label: { Image(systemName: "puzzlepiece") }
            } else {
                NavigationLink { PluginPageScreen(workbench: workbench, plugin: plugin, parent: .main) } label: {
                    Image(systemName: "puzzlepiece")
                }
            }
        }
        .accessibilityLabel(String(localized: "管理插件", bundle: .riffet))
    }
}

struct PluginPageScreen: View {
    let workbench: Workbench
    let plugin: PluginDescriptor
    /// The path this screen starts at; nil is the plugin page's root.
    var root: String? = nil
    /// Subpages opened above the first screen.
    var depth = 0
    /// The subpage's title until its page says its own.
    var title: String? = nil
    /// Set when this is the plugin's full page (`main` view): no status, a way to the plugin page instead.
    var mainView: ViewDeclaration? = nil
    enum Parent { case main, settings }
    var parent: Parent? = nil
    var onUsageChanged: (AccountUsageInvalidation) -> Void = { _ in }

    @State private var model: PluginPageModel?
    @State private var editing: EditedItem?
    @State private var confirming: PluginPageButton?
    @State private var rowMenu: PluginPageItem?
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss

    private var plugins: PluginState { workbench.plugins }
    /// The descriptor as the directory has it now: status and actions move while the page is open.
    private var livePlugin: PluginDescriptor? { plugins.directory.plugins.first { $0.id == plugin.id } }
    private var current: PluginDescriptor { livePlugin ?? plugin }
    private var enabled: Bool { livePlugin?.enabled ?? (!plugins.directory.loaded && plugin.enabled) }
    private var actionModel: PluginPageModel? {
        guard enabled, let model, plugins.server === model.server, let api = workbench.api,
              model.server.belongsTo(api: api) else { return nil }
        return model
    }
    private var isTop: Bool { depth == 0 }
    private var details: Bool { isTop && mainView == nil }
    private var readsPage: Bool { enabled && (root != nil || mainView != nil || current.hasPluginPage) }
    private var showsBots: Bool { enabled && details && current.hasBots }
    private struct Visit: Equatable {
        let server: ObjectIdentifier?
        let enabled: Bool
        let readsPage: Bool
        let platforms: [String]
    }
    private var visit: Visit {
        Visit(server: plugins.server.map(ObjectIdentifier.init), enabled: enabled, readsPage: readsPage,
              platforms: showsBots ? current.declared?.imChannels?.map(\.id) ?? [] : [])
    }
    private var state: PluginPageState? { model?.state }

    private var page: some View {
        RiffetForm { content }
            .disabled(state?.busy == true)
            .navigationTitle(navigationTitle).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if state?.busy == true { ProgressView() }
                    else if mainView != nil, isTop {
                        PluginSettingsAction(workbench: workbench, plugin: current, fromSettings: parent == .settings)
                    }
                }
            }
    }

    private var observed: some View {
        page
            .refreshable {
                if readsPage { actionModel?.controller.refresh() }
                else { plugins.server?.plugins.refresh() }
                if showsBots { await actionModel?.readBots(current) }
            }
            .task(id: visit) {
                guard enabled, let server = plugins.server, let api = workbench.api,
                      server.belongsTo(api: api) else { model = nil; return }
                if model?.server !== server || model?.readsPage != readsPage {
                    model = PluginPageModel(server: server, pluginID: plugin.id, root: root, readsPage: readsPage)
                }
                if showsBots { await model?.readBots(current) }
            }
            .onAppear { if readsPage { model?.controller.setVisible(value: true) } }
            .onDisappear { if readsPage { model?.controller.setVisible(value: false) } }
            .onChange(of: state?.usageInvalidation) { _, target in
                guard let target else { return }
                onUsageChanged(target)
                model?.controller.consumeUsageInvalidation()
            }
            .onChange(of: state?.message) { _, message in
                guard let message, !message.isEmpty else { return }
                RiffetToastCenter.shared.show(message)
                model?.controller.consumeMessage()
            }
            .onChange(of: state?.error) { _, error in
                // A failed read is drawn in place; a failed change is said once.
                guard let error, editing == nil, state?.page != nil else { return }
                RiffetToastCenter.shared.error(error.isEmpty ? String(localized: "操作未完成", bundle: .riffet) : error)
                model?.controller.consumeMessage()
            }
    }

    var body: some View {
        observed
            .sheet(item: $editing, onDismiss: { model?.controller.consumeMessage() }) { edited in
                if let model { PluginTextEditor(item: edited.item, model: model) }
            }
            .sheet(isPresented: flowShown) {
                if let model, let flow = model.state.flow {
                    PluginFlowSheet(flow: flow, retry: { model.controller.runAction(actionId: flow.actionId) }, close: { model.controller.cancelFlow() })
                }
            }
            .confirmationDialog(confirming?.confirm ?? "", isPresented: confirmShown, titleVisibility: .visible, presenting: confirming) { button in
                Button(button.label, role: button.destructive ? .destructive : nil) {
                    actionModel?.controller.press(button: button)
                }
            } message: { button in
                if let detail = button.confirmDetail { Text(detail) }
            }
            .confirmationDialog(rowMenu?.label ?? "", isPresented: rowMenuShown, titleVisibility: .visible, presenting: rowMenu) { item in
                ForEach(item.buttons, id: \.self) { button in
                    Button(button.label, role: button.destructive ? .destructive : nil) { press(button) }.disabled(button.disabled)
                }
            }
            .onChange(of: enabled) { _, enabled in
                if !enabled { confirming = nil; rowMenu = nil; editing = nil }
            }
    }

    private var navigationTitle: String {
        if isTop { return mainView.map { localizedText($0.title, fallback: current.shownTitle) } ?? current.shownTitle }
        return state?.page?.title ?? title ?? ""
    }
    private var flowShown: Binding<Bool> {
        Binding(get: { model?.state.flow != nil }, set: { if !$0 { model?.controller.cancelFlow() } })
    }
    private var confirmShown: Binding<Bool> { Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }) }
    private var rowMenuShown: Binding<Bool> { Binding(get: { rowMenu != nil }, set: { if !$0 { rowMenu = nil } }) }

    // MARK: Layers

    @ViewBuilder private var content: some View {
        if !enabled {
            RiffetNotice.section(.info, String(localized: "插件已停用，在网页上启用", bundle: .riffet))
        } else if details {
            statusSection
            if parent != .main, let webView = current.phoneWebView {
                Section {
                    NavigationLink { PluginWebScreen(workbench: workbench, plugin: current, view: webView, fromSettings: true) } label: {
                        SettingsRowLabel(title: String(localized: "打开\(localizedText(webView.title, fallback: current.shownTitle))", bundle: .riffet))
                    }
                }
            } else if parent != .main, let view = current.phonePageView, let root = view.renderer?.root,
                      state?.page?.sections.contains(where: { section in section.items.contains { $0.page == root } }) != true {
                Section {
                    NavigationLink { PluginPageScreen(workbench: workbench, plugin: plugin, root: root, mainView: view, parent: .settings) } label: {
                        SettingsRowLabel(title: String(localized: "打开\(localizedText(view.title, fallback: current.shownTitle))", bundle: .riffet))
                    }
                }
            }
            if let raw = plugins.server?.phoneEntry(plugin: current, allowManagement: true, mail: false, web: true).url,
               let url = URL(string: raw) {
                Section { Link(destination: url) { SettingsRowLabel(title: String(localized: "在网页中打开", bundle: .riffet), symbol: "arrow.up.right") } }
            }
            agentsBlock
            if showsBots, let model = actionModel { PluginBotSection(model: model, plugin: current) }
        }
        if readsPage {
            if let page = state?.page {
                let sections = page.sections.filter { $0.items.contains { Self.itemKinds.contains($0.kind) } }
                if sections.isEmpty {
                    Section { ContentUnavailableView(String(localized: "暂无数据", bundle: .riffet), systemImage: "puzzlepiece") }
                }
                ForEach(sections, id: \.id) { section in sectionView(section) }
            } else if let error = state?.error {
                RiffetNotice.section(.error, error.isEmpty ? String(localized: "无法读取插件页", bundle: .riffet) : error,
                                     actionTitle: String(localized: "重试", bundle: .riffet)) { actionModel?.controller.load() }
            } else {
                Section { ProgressView().frame(maxWidth: .infinity) }
            }
        }
    }

    private static let itemKinds: Set<String> = ["choice", "toggle", "text", "list", "row", "meter", "agent", "link", "buttons"]

    /// The host's status line: the plugin's own words, and the sign-in it lacks as the next step.
    @ViewBuilder private var statusSection: some View {
        let plugin = current
        // Sign-in flows sit with the status, whether or not it is ready: signing in again or as someone else.
        let flows = plugin.actions.filter { $0.kind == "device-flow" }
        if plugin.status != nil || !flows.isEmpty {
            Section {
                if let status = plugin.status {
                    HStack(spacing: 10) {
                        RiffetStatusDot(state: status.state == "ready" ? .ok : status.state == "setup" ? .idle : status.state == "attention" ? .waiting : .failed)
                        Text(status.message ?? statusWord(status.state)).riffetFont(.body).foregroundStyle(palette.fg)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                }
                ForEach(flows, id: \.id) { action in
                    RiffetActionRow(verbatim: action.label, enabled: actionModel != nil) { actionModel?.controller.runAction(actionId: action.id) }
                }
            }
        }
    }
    private func statusWord(_ state: String) -> String {
        switch state {
        case "ready": String(localized: "可以使用", bundle: .riffet)
        case "setup": String(localized: "待配置", bundle: .riffet)
        case "attention": String(localized: "需要处理", bundle: .riffet)
        default: String(localized: "不可用", bundle: .riffet)
        }
    }

    /// `agentBackends` (plugins.md §6.3): each Agent the plugin provides, with what keeps it from running.
    @ViewBuilder private var agentsBlock: some View {
        let ids = current.agentIDs
        if !ids.isEmpty {
            Section {
                ForEach(ids, id: \.self) { id in
                    let entry = workbench.backends.first { $0.agent == id }
                    HStack(spacing: 12) {
                        SettingsGlyphTile { AgentGlyph(agent: id, size: 18) }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(workbench.agentLabel(id)).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                            if let reason = entry?.reason, entry?.available == false {
                                Text(reason).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                            }
                        }
                        Spacer(minLength: 8)
                        if let entry, !entry.available {
                            Text(entry.needsLogin?.boolValue == true ? String(localized: "需要登录", bundle: .riffet) : String(localized: "不可用", bundle: .riffet))
                                .riffetFont(.caption).foregroundStyle(palette.warning)
                        } else if entry == nil {
                            Text(String(localized: "未启用", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3)
                        }
                    }
                }
                if current.declared?.modelSources?.isEmpty != false,
                   let raw = plugins.server?.agentSettingsUrl, let url = URL(string: raw) {
                    Link(destination: url) {
                        SettingsRowLabel(title: String(localized: "模型提供商", bundle: .riffet), symbol: "arrow.up.right")
                    }
                }
            } header: { RiffetSectionTitle(String(localized: "Agent", bundle: .riffet)) }
        }
    }

    // MARK: The plugin's sections

    @ViewBuilder private func sectionView(_ section: PluginPageSection) -> some View {
        Section {
            ForEach(Array(section.items.enumerated()), id: \.offset) { _, item in itemView(item, section: section) }
        } header: {
            if let title = section.title, !title.isEmpty { RiffetSectionTitle(title) }
        } footer: {
            if let footer = section.footer, !footer.isEmpty { Text(footer) }
        }
    }

    @ViewBuilder private func itemView(_ item: PluginPageItem, section: PluginPageSection) -> some View {
        switch item.kind {
        case "choice": choiceItem(item, section: section)
        case "toggle": toggleItem(item)
        case "text": textItem(item)
        case "list": listItem(item)
        case "row": rowItem(item)
        case "meter": meterItem(item)
        case "agent": agentItem(item)
        case "link": linkItem(item)
        case "buttons":
            ForEach(item.buttons, id: \.self) { button in
                RiffetActionRow(verbatim: button.label, destructive: button.destructive, enabled: !button.disabled) { press(button) }
            }
        default: EmptyView()
        }
    }

    private func press(_ button: PluginPageButton) {
        guard let model = actionModel, model.state.page?.offers(button: button) == true else { return }
        if button.confirm != nil { confirming = button } else { model.controller.press(button: button) }
    }

    /// One of a few values is a menu; more, or values with a second line, a picker sheet. Options that carry an
    /// icon or a button of their own (download what it needs) open a page of checks.
    @ViewBuilder private func choiceItem(_ item: PluginPageItem, section: PluginPageSection) -> some View {
        let key = item.key ?? ""
        // A choice named like its section does not repeat the name (plugins.md §6.4).
        let label = item.label == section.title ? "" : item.label
        if let model, item.options.contains(where: { $0.button != nil || $0.icon != nil }) {
            NavigationLink { PluginChoicePage(key: key, title: item.label, model: model) } label: {
                SettingsRowLabel(title: item.label, value: item.options.first { $0.value == item.value }?.label)
            }
        } else {
            RiffetPickerRow(title: label.isEmpty ? item.label : label,
                            options: item.options.filter { !$0.disabled || $0.value == item.value }.map { .init(id: $0.value, title: $0.label, subtitle: $0.detail) },
                            selection: Binding(get: { item.value ?? "" }, set: { next in
                                if next != item.value { model?.controller.setText(key: key, value: next) }
                            }))
        }
    }

    private func toggleItem(_ item: PluginPageItem) -> some View {
        Toggle(isOn: Binding(get: { item.on }, set: { model?.controller.setToggle(key: item.key ?? "", on: $0) })) {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.label).riffetFont(.body).foregroundStyle(palette.fg)
                if let detail = item.detail, !detail.isEmpty { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3) }
            }
        }
        .tint(palette.primary)
        .disabled(item.key == nil)
    }

    /// A value row that opens its edit page; a secret shows only whether one is saved.
    private func textItem(_ item: PluginPageItem) -> some View {
        Button { editing = EditedItem(item: item) } label: {
            SettingsRowLabel(title: item.label, value: textValue(item)).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(item.key == nil) // an item without a key has nowhere to save
        .accessibilityIdentifier("pluginItem.\(item.key ?? item.label)")
    }
    private func textValue(_ item: PluginPageItem) -> String? {
        if item.secret { return item.set ? (item.secretHint ?? String(localized: "已设置", bundle: .riffet)) : String(localized: "未设置", bundle: .riffet) }
        // The placeholder belongs to the field: drawn as a value it would read as one.
        if let value = item.value, !value.isEmpty { return value.replacingOccurrences(of: "\n", with: " ") }
        return nil
    }

    private func listItem(_ item: PluginPageItem) -> some View {
        NavigationLink {
            if let model { PluginListEditor(key: item.key ?? "", title: item.label, model: model) }
        } label: {
            SettingsRowLabel(title: item.label, value: item.values.isEmpty ? nil : "\(item.values.count)")
        }
    }

    /// A fact: a tone dot before the value, badges after the label, the object it stands for one tap away and its
    /// buttons in a menu (rows hold no buttons on a phone, mobile.md §2.4).
    @ViewBuilder private func rowItem(_ item: PluginPageItem) -> some View {
        let session = item.ref.flatMap { $0.kind == "session" ? workbench.listedSession($0.id) : nil }
        if let session {
            NavigationLink { ConversationView(workbench: workbench, sessionID: session.id) } label: {
                rowLabel(item, title: session.shownTitle.isEmpty ? item.label : session.shownTitle)
            }
            .contextMenu { rowButtons(item) }
        } else if !item.buttons.isEmpty {
            Button { rowMenu = item } label: { rowLabel(item, title: item.label).contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .contextMenu { rowButtons(item) }
        } else {
            rowLabel(item, title: item.label)
        }
    }
    @ViewBuilder private func rowButtons(_ item: PluginPageItem) -> some View {
        ForEach(item.buttons, id: \.self) { button in
            Button(button.label, role: button.destructive ? .destructive : nil) { press(button) }.disabled(button.disabled)
        }
    }
    private func rowLabel(_ item: PluginPageItem, title: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                    ForEach(Array(item.badges.prefix(3)), id: \.self) { badge in PluginBadge(text: badge) }
                }
                if let detail = item.detail, !detail.isEmpty { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
            }
            Spacer(minLength: 8)
            if let tone = item.tone { RiffetStatusDot(state: toneState(tone), size: 6) }
            if let value = item.value, !value.isEmpty { Text(value).riffetFont(.body).foregroundStyle(palette.fg3).lineLimit(1) }
        }
        .accessibilityElement(children: .combine)
    }
    private func toneState(_ tone: String) -> RiffetStatusDot.State {
        switch tone {
        case "ok": .ok
        case "warning": .waiting
        case "danger": .failed
        default: .idle
        }
    }

    /// An amount with a bar: a quota shows what is left (warning under 20%, danger when spent), a progress what is done.
    @ViewBuilder private func meterItem(_ item: PluginPageItem) -> some View {
        let percent = min(max(item.percent?.doubleValue ?? 0, 0), 100)
        let quota = item.sense == "quota"
        let left = 100 - percent
        let figure = item.value ?? (quota ? String(localized: "剩余 \(Int(left.rounded()))%", bundle: .riffet) : "\(Int(percent.rounded()))%")
        let tint = !quota ? palette.accent : left <= 0 ? palette.danger : left < 20 ? palette.warning : palette.accent
        let meter = VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(item.label).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                Spacer(minLength: 8)
                Text(figure).riffetFont(.caption).foregroundStyle(quota && left < 20 ? tint : palette.fg3).monospacedDigit().lineLimit(1)
            }
            ProgressView(value: quota ? left : percent, total: 100).tint(tint)
            if let detail = item.detail, !detail.isEmpty { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
        }
        .padding(.vertical, 6) // design-rules: allow the bar sits inside a list row, which already carries the row inset
        .accessibilityElement(children: .combine)
        if item.buttons.isEmpty { meter }
        else {
            Button { rowMenu = item } label: { meter.contentShape(Rectangle()) }.buttonStyle(.plain).contextMenu { rowButtons(item) }
        }
    }

    private func agentItem(_ item: PluginPageItem) -> some View {
        NavigationLink {
            if let model { PluginAgentChoice(workbench: workbench, item: item, model: model) }
        } label: {
            SettingsRowLabel(title: item.label, value: PluginAgentValue(item.value).describe(workbench) ?? item.placeholder)
        }
    }

    /// A subpage pushes up to the shared depth limit; the detail's link to the full page's root opens that page; an
    /// https address opens outside, its host as the value.
    @ViewBuilder private func linkItem(_ item: PluginPageItem) -> some View {
        if let path = item.page {
            if let view = current.phonePageView, details, let root = view.renderer?.root, root == path {
                if parent == .main {
                    Button { dismiss() } label: { linkLabel(item) }
                } else {
                    NavigationLink { PluginPageScreen(workbench: workbench, plugin: plugin, root: root, mainView: view, parent: .settings) } label: { linkLabel(item) }
                }
            } else if depth < Int(PluginPageControllerKt.PLUGIN_PAGE_MAX_DEPTH) {
                NavigationLink { PluginPageScreen(workbench: workbench, plugin: plugin, root: path, depth: depth + 1, title: item.label, onUsageChanged: onUsageChanged) } label: { linkLabel(item) }
            } else {
                linkLabel(item)
            }
        } else if let raw = item.url, let url = URL(string: raw), url.scheme == "https" {
            Button { openURL(url) } label: {
                HStack(spacing: 8) {
                    linkLabel(item, fallback: url.host())
                    Image(systemName: "arrow.up.right").riffetFont(.caption).foregroundStyle(palette.fg3)
                }.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else {
            linkLabel(item)
        }
    }
    private func linkLabel(_ item: PluginPageItem, fallback: String? = nil) -> some View {
        HStack(spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(item.label).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                    ForEach(Array(item.badges.prefix(3)), id: \.self) { badge in PluginBadge(text: badge) }
                }
                if let detail = item.detail, !detail.isEmpty { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
            }
            Spacer(minLength: 8)
            if let value = item.value ?? fallback, !value.isEmpty { Text(value).riffetFont(.body).foregroundStyle(palette.fg3).lineLimit(1) }
        }
    }
}

/// Account data and destinations are matched by the entry server in the shared client.
private struct PluginBotSection: View {
    let model: PluginPageModel
    let plugin: PluginDescriptor

    var body: some View {
        Section {
            if let error = model.botError {
                RiffetNotice(kind: .error, message: error.isEmpty ? String(localized: "无法读取机器人", bundle: .riffet) : error,
                             actionTitle: String(localized: "重试", bundle: .riffet), action: { Task { await model.readBots(plugin) } })
            }
            if let bots = model.bots {
                ForEach(bots.accounts, id: \.url) { bot in
                    destination(bot.url, title: bot.name, value: status(bot.state))
                }
                if let all = bots.allUrl { destination(all, title: String(localized: "全部机器人", bundle: .riffet)) }
                if let add = bots.addUrl { destination(add, title: String(localized: "添加机器人", bundle: .riffet)) }
            } else if model.botError == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        } header: { RiffetSectionTitle(String(localized: "机器人", bundle: .riffet)) }
    }

    @ViewBuilder private func destination(_ raw: String, title: String, value: String? = nil) -> some View {
        if let url = URL(string: raw) {
            Link(destination: url) { SettingsRowLabel(title: title, symbol: "arrow.up.right", value: value) }
        }
    }

    private func status(_ state: String) -> String {
        switch state {
        case "connected": String(localized: "已连接", bundle: .riffet)
        case "connecting": String(localized: "连接中", bundle: .riffet)
        case "disabled": String(localized: "已停用", bundle: .riffet)
        default: String(localized: "连接失败", bundle: .riffet)
        }
    }
}

// MARK: - Editing

/// A text item's edit page: one field, saved with the bar's button. A secret is typed blind and can be cleared.
/// The text item whose editor sheet is open.
private struct EditedItem: Identifiable {
    let item: PluginPageItem
    var id: ObjectIdentifier { ObjectIdentifier(item) }
}

private struct PluginTextEditor: View {
    let item: PluginPageItem
    let model: PluginPageModel
    @State private var text: String
    @State private var clearing = false
    @Environment(\.dismiss) private var dismiss

    init(item: PluginPageItem, model: PluginPageModel) {
        self.item = item; self.model = model
        _text = State(initialValue: item.secret ? "" : item.value ?? "")
    }

    var body: some View {
        RiffetEditPage(title: item.label, dirty: text != (item.secret ? "" : item.value ?? ""), canSave: valid, save: save) {
            RiffetNotice.section(.error, model.state.error.map { $0.isEmpty ? String(localized: "操作未完成", bundle: .riffet) : $0 })
            Section {
                RiffetField(prompt: item.placeholder ?? "", text: $text, secure: item.secret, axis: item.multiline && !item.secret ? .vertical : .horizontal)
                    .lineLimit(item.multiline ? 3...10 : 1...1)
                    .submitLabel(item.multiline ? .return : .done)
                    .onSubmit { if !item.multiline { Task { if await save() { dismiss() } } } }
            }
            if item.secret && item.set {
                Section { RiffetActionRow(verbatim: String(localized: "清除", bundle: .riffet), destructive: true) { clearing = true } }
            }
        }
        .confirmationDialog(String(localized: "清除「\(item.label)」？", bundle: .riffet), isPresented: $clearing, titleVisibility: .visible) {
            Button(String(localized: "清除", bundle: .riffet), role: .destructive) {
                Task { if await submit(nil) { dismiss() } }
            }
        }
    }

    private var valid: Bool { !item.secret || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private func save() async -> Bool {
        guard valid else { return false }
        return await submit(text.isEmpty ? nil : text)
    }

    private func submit(_ value: String?) async -> Bool {
        guard let key = item.key else { return false }
        let draft = text
        let saved = try? await model.controller.saveText(key: key, value: value)
        return saved?.boolValue == true && text == draft
    }
}

/// A row's badge: a short caption on the pressed fill.
private struct PluginBadge: View {
    let text: String
    @Environment(\.palette) private var palette
    var body: some View {
        Text(text).riffetFont(.caption).foregroundStyle(palette.fg2).lineLimit(1)
            .padding(.horizontal, 6) // design-rules: allow a caption pill sized to its text
            .background(palette.press, in: Capsule())
    }
}

/// A choice whose options carry an icon or a button: each option a check row, its button beside it.
private struct PluginChoicePage: View {
    let key: String
    let title: String
    let model: PluginPageModel
    @State private var confirming: PluginPageButton?
    @Environment(\.palette) private var palette

    private var item: PluginPageItem? { model.item(key: key) }

    var body: some View {
        RiffetForm {
            Section {
                ForEach(item?.options ?? [], id: \.value) { option in row(option) }
            }
        }
        .disabled(model.state.busy)
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        .confirmationDialog(confirming?.confirm ?? "", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            titleVisibility: .visible, presenting: confirming) { button in
            Button(button.label, role: button.destructive ? .destructive : nil) { model.controller.press(button: button) }
        } message: { button in
            if let detail = button.confirmDetail { Text(detail) }
        }
    }

    private func row(_ option: PluginPageOption) -> some View {
        let selected = option.value == item?.value
        return HStack(spacing: 12) {
            Button {
                if !selected { model.controller.setText(key: key, value: option.value) }
            } label: {
                HStack(spacing: 12) {
                    if let icon = option.icon, icon.kind == "agent" { AgentGlyph(agent: icon.id, size: 20) }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(option.label).riffetFont(.body).foregroundStyle(palette.fg)
                        if let detail = option.detail, !detail.isEmpty { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3) }
                    }
                    Spacer(minLength: 8)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .disabled(option.disabled)
            .opacity(option.disabled ? 0.5 : 1)
            if let button = option.button {
                Button(button.label, role: button.destructive ? .destructive : nil) {
                    if button.confirm != nil { confirming = button } else { model.controller.press(button: button) }
                }
                .buttonStyle(.bordered).controlSize(.small).disabled(button.disabled)
            }
            Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent).opacity(selected ? 1 : 0)
                .accessibilityHidden(true)
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// A list item's own page: each value a row (swipe to remove), a field at the end to add one. The list is sent whole.
private struct PluginListEditor: View {
    let key: String
    let title: String
    let model: PluginPageModel
    @State private var adding = ""
    @Environment(\.palette) private var palette

    private var item: PluginPageItem? { model.item(key: key) }
    private var values: [String] { item?.values ?? [] }

    var body: some View {
        RiffetForm {
            if !values.isEmpty {
                Section {
                    ForEach(values, id: \.self) { value in Text(value).riffetFont(.body).foregroundStyle(palette.fg) }
                        .onDelete { offsets in
                            var next = values
                            next.remove(atOffsets: offsets)
                            Task { _ = try? await model.controller.saveList(key: key, values: next) }
                        }
                }
            }
            Section {
                RiffetField(prompt: item?.placeholder ?? String(localized: "添加", bundle: .riffet), text: $adding)
                    .submitLabel(.done)
                    .onSubmit(add)
            }
        }
        .disabled(model.state.busy)
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if model.state.busy { ProgressView() }
                else { Button(String(localized: "添加", bundle: .riffet), action: add).disabled(adding.trimmingCharacters(in: .whitespaces).isEmpty) }
            }
        }
    }

    private func add() {
        let value = adding.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, !values.contains(value) else { return }
        let draft = adding
        let next = values + [value]
        Task {
            let saved = try? await model.controller.saveList(key: key, values: next)
            if saved?.boolValue == true && adding == draft { adding = "" }
        }
    }
}

/// What an `agent` item holds: `{backendId, profileId?, model?}` or, with members, `{memberId}`, saved as JSON text.
struct PluginAgentValue {
    var agent: String?
    var profileID: String?
    var model: String?
    var memberID: String?

    init(_ raw: String?) {
        guard let raw, let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        agent = object["backendId"] as? String
        profileID = object["profileId"] as? String
        model = object["model"] as? String
        memberID = object["memberId"] as? String
    }
    init(agent: String, profileID: String? = nil, model: String? = nil) {
        self.agent = agent; self.profileID = profileID; self.model = model
    }

    var json: String? {
        var object: [String: String] = [:]
        if let memberID { object["memberId"] = memberID }
        if let agent { object["backendId"] = agent }
        if let profileID, !profileID.isEmpty { object["profileId"] = profileID }
        if let model, !model.isEmpty { object["model"] = model }
        guard !object.isEmpty, let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @MainActor func describe(_ workbench: Workbench) -> String? {
        if let memberID { return workbench.teamMembers?.first { $0.id == memberID }?.name ?? memberID }
        guard let agent else { return nil }
        return [workbench.agentLabel(agent), model].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// An `agent` item's page: the Agents (and, when asked, the team's members) to pick from, then the chosen Agent's
/// model from every provider, as the new-session panel lists them.
private struct PluginAgentChoice: View {
    let workbench: Workbench
    let item: PluginPageItem
    let model: PluginPageModel
    @Environment(\.palette) private var palette

    private var current: PluginPageItem { model.item(key: item.key ?? "") ?? item }
    private var value: PluginAgentValue { PluginAgentValue(current.value) }
    private var projectID: String? { current.projectId ?? workbench.projects.first?.id }

    var body: some View {
        RiffetForm {
            Section {
                ForEach(workbench.pickableAgents(), id: \.agent) { entry in
                    SettingsCheckRow(title: workbench.agentLabel(entry.agent), selected: value.memberID == nil && value.agent == entry.agent) {
                        save(PluginAgentValue(agent: entry.agent))
                    }
                    .disabled(!entry.available)
                }
            }
            if current.includeMembers, let members = workbench.teamMembers, !members.isEmpty {
                Section {
                    ForEach(members, id: \.id) { member in
                        SettingsCheckRow(title: member.name, selected: value.memberID == member.id) {
                            var next = PluginAgentValue(nil); next.memberID = member.id
                            save(next)
                        }
                    }
                } header: { RiffetSectionTitle(String(localized: "成员", bundle: .riffet)) }
            }
            if value.memberID == nil, let agent = value.agent, let projectID, let entry = workbench.backends.first(where: { $0.agent == agent }) {
                Section {
                    NavigationLink {
                        NewTaskModelPicker(workbench: workbench, agent: agent, projectID: projectID, profiles: entry.profiles,
                                           selectedProfileID: value.profileID, selection: value.model) { _, profileID, picked in
                            save(PluginAgentValue(agent: agent, profileID: profileID, model: picked))
                        }
                    } label: {
                        SettingsRowLabel(title: String(localized: "模型", bundle: .riffet), value: value.model ?? String(localized: "默认模型", bundle: .riffet))
                    }
                }
            }
            if current.value?.isEmpty == false {
                Section { RiffetActionRow(verbatim: String(localized: "清除", bundle: .riffet), destructive: true) { model.controller.setText(key: item.key ?? "", value: nil) } }
            }
        }
        .disabled(model.state.busy)
        .navigationTitle(item.label).navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { if model.state.busy { ProgressView() } } }
    }

    private func save(_ next: PluginAgentValue) {
        guard let json = next.json, json != current.value else { return }
        model.controller.setText(key: item.key ?? "", value: json)
    }
}

// MARK: - Sign-in

/// A plugin action with a flow (device-code sign-in, plugins.md §7): the code to enter and the address to enter it
/// at, while the server is asked whether it is done. What the phone cannot finish shows its state and the hint.
private struct PluginFlowSheet: View {
    let flow: PluginFlowState
    let retry: () -> Void
    let close: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss
    @Environment(\.displayScale) private var displayScale
    @State private var qrImage: UIImage?

    var body: some View {
        NavigationStack {
            RiffetForm { content }
                .navigationTitle(String(localized: "登录", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(String(localized: "关闭", bundle: .riffet)) { close(); dismiss() }
                    }
                }
        }
        .presentationDetents([.medium, .large])
        .task(id: flow.qrSvg) {
            guard let svg = flow.qrSvg, !svg.isEmpty, let data = svg.data(using: .utf8) else {
                qrImage = nil
                return
            }
            qrImage = await PluginIconImages.image(key: "qr:\(flow.actionId):\(svg.hashValue)", data: data, scale: displayScale, points: 176)
        }
    }

    @ViewBuilder private var content: some View {
        switch flow.phase {
        case .starting:
            Section { HStack { Spacer(); ProgressView(); Spacer() } }
        case .showCode:
            Section {
                if let qrImage {
                    HStack {
                        Spacer()
                        Image(uiImage: qrImage)
                            .interpolation(.none)
                            .resizable()
                            .frame(width: 176, height: 176)
                            .padding(RiffetMetrics.floatingGap)
                            .background(Color.white, in: RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
                        Spacer()
                    }
                }
                if let code = flow.userCode {
                    HStack {
                        Text(code).riffetFont(.mono).foregroundStyle(palette.fg).textSelection(.enabled)
                            .accessibilityIdentifier("pluginFlowCode")
                        Spacer(minLength: 8)
                        RiffetCopyButton(text: code)
                    }
                }
                if let raw = flow.verificationUri, let url = URL(string: raw) {
                    RiffetActionRow(verbatim: String(localized: "打开登录页", bundle: .riffet)) { openURL(url) }
                }
            } footer: {
                HStack(spacing: 6) {
                    ProgressView()
                    if let host = flow.verificationUri.flatMap(URL.init(string:))?.host() { Text(host) }
                }
            }
        case .hint:
            Section {
                if let hint = flow.hint { Text(hint).riffetFont(.body).foregroundStyle(palette.fg).fixedSize(horizontal: false, vertical: true) }
                if let command = flow.command {
                    HStack {
                        Text(command).riffetFont(.mono).foregroundStyle(palette.fg).textSelection(.enabled).lineLimit(3)
                        Spacer(minLength: 8)
                        RiffetCopyButton(text: command)
                    }
                }
            }
        case .failed:
            RiffetNotice.section(.error, flow.expired ? String(localized: "验证码已过期", bundle: .riffet)
                                 : (flow.error?.isEmpty == false ? flow.error : String(localized: "登录没有完成", bundle: .riffet)))
            Section { RiffetActionRow(verbatim: String(localized: "重试", bundle: .riffet), action: retry) }
        }
    }
}
