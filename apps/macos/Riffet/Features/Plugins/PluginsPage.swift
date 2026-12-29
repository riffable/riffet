import AppKit
import SwiftUI
import RiffetKit

struct PluginsPage: View {
    let workbench: Workbench
    private let store: PluginManagementStore
    @Environment(\.palette) private var palette
    @Environment(\.openSettings) private var openSettings
    @State private var selection: PluginDescriptor?
    @State private var deletingData = false
    @State private var force = false
    @State private var recoveryConfirm = false
    @State private var flow: PluginAction?
    @State private var installing = false
    @State private var rereading = false
    @State private var collapsing = false
    @State private var removing: PluginDescriptor?
    @State private var removingVersion: InstalledPluginVersion?
    @State private var detailTab = "overview"
    @State private var configurationPage = ""
    @State private var pendingDetailTab: String?
    @State private var pendingConfigurationPage: String?
    @State private var browsing = false
    @State private var browsed: PluginMarketEntry?
    @State private var managingSources = false

    init(workbench: Workbench) { self.workbench = workbench; store = workbench.pageModels.plugins }
    private var installedEntries: [PluginDescriptor] {
        store.items.filter { item in
            // Remote state changes must not filter out a live editor or operation.
            if (store.dirty || store.busy) && item.managementKey == store.selected?.managementKey { return true }
            if !store.query.isEmpty {
                let fields = [item.displayTitle, item.id, item.vendor, source(item), localizedText(item.description_, fallback: "")]
                guard fields.joined(separator: " ").localizedCaseInsensitiveContains(store.query) else { return false }
            }
            switch store.filter {
            case "enabled": return item.enabled
            case "disabled": return !item.enabled
            case "updates": return store.update(for: item) != nil
            case "setup": return !item.rejected && item.stopping == nil && item.status?.state == "setup"
            case "attention": return item.rejected || (item.stopping == nil && (item.status?.state == "unavailable" || item.status?.state == "attention"))
            default: return true
            }
        }
    }
    var body: some View {
        PageScaffold(page: .plugins, workbench: workbench, column: .board, search: PageSearch(
            text: Binding(get: { store.query }, set: { store.query = $0; store.collapse() }),
            prompt: String(localized: "搜索插件")
        )) {
            VStack(alignment: .leading, spacing: Space.lg) {
                SegmentedTrack(selection: $browsing) {
                    Text("已安装").tag(false)
                    Text("浏览").tag(true)
                }
                .accessibilityLabel("插件")
                if browsing { browseContent } else { installedContent }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .font(RiffetFont.label)
        } actions: {
            PageMenuButton(symbol: (browsing ? store.marketSource : store.filter) == "all" ? "line.3.horizontal.decrease" : "line.3.horizontal.decrease.circle.fill", help: String(localized: "筛选"), build: filterMenu)
                .disabled(store.busy || store.dirty || (browsing && !store.multipleSources))
            PageMenuButton(symbol: "ellipsis", help: String(localized: "更多"), build: moreMenu)
            PageActionButton(title: String(localized: "安装"), symbol: "plus") {
                if store.dirty { installing = true } else { Task { await store.choosePackage() } }
            }
            .disabled(store.busy || !store.connected)
        }
        .task(id: workbench.host.api.map(ObjectIdentifier.init)) {
            await store.connect(workbench.host.api)
            guard !Task.isCancelled else { return }
            await store.loadMarket()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                if !store.busy { await store.refresh() }
            }
        }
        .onChange(of: PluginsStore.shared.revision) {
            guard !store.busy, !store.loading, store.items != workbench.plugins else { return }
            Task { await store.refresh() }
        }
        .sheet(isPresented: managementPresentation) {
            if store.grant != nil { grantSheet } else { inspectorSheet }
        }
        .sheet(isPresented: $managingSources) { PluginSourcesSheet(store: store) }
        .sheet(isPresented: Binding(get: { browsed != nil && store.grant == nil }, set: { if !$0 { browsed = nil } })) {
            if let entry = browsed { marketDetail(entry) }
        }
        .confirmSheet(
            "暂停所有外部插件？",
            isPresented: $recoveryConfirm,
            message: Text("保留原启用策略，可随时恢复"),
            action: SheetAction("暂停") { Task { await store.setRecovery(true) } }
        )
    }

    @ViewBuilder private var installedContent: some View {
        let visible = installedEntries
        Group {
            if store.recovery {
                Section {
                    HStack {
                        Text("外部插件已暂停").foregroundStyle(palette.fg2)
                        Spacer(minLength: Space.md)
                        Button("恢复原启用策略") { Task { await store.setRecovery(false) } }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || store.dirty || !store.connected)
                    }
                }
            }
            if store.error != nil { Section { errorNotice } }
            if store.filter == "updates" { marketFailures }
            if (store.loading && store.items.isEmpty) || (store.filter == "updates" && store.marketLoading && visible.isEmpty) {
                Section { Spinner(size: .small).frame(maxWidth: .infinity) }
            } else if store.filter == "updates", visible.isEmpty, store.query.isEmpty {
                if !store.marketLoading, store.marketError == nil, store.enabledSources.allSatisfy({ $0.error == nil }), store.error == nil, store.marketList != nil {
                    Section { Text("没有可用更新").foregroundStyle(palette.fg3).frame(maxWidth: .infinity) }
                }
            } else if visible.isEmpty {
                Section {
                    Text(store.connected ? String(localized: "没有匹配的插件") : String(localized: "未连接"))
                        .foregroundStyle(palette.fg3)
                        .frame(maxWidth: .infinity)
                }
            }
            if !visible.isEmpty {
                PluginCatalog(entries: visible, key: \.managementKey, group: { $0.placement },
                              scope: [store.filter, store.query], categories: store.filter != "updates" && store.filter != "setup" && store.filter != "attention") { item in
                    installedTile(item)
                }
                if let host = serverName {
                    Text("安装和启停影响连接 \(host) 的所有客户端")
                        .font(RiffetFont.caption).foregroundStyle(palette.fg3)
                }
            }
        }
    }

    private func installedTile(_ item: PluginDescriptor) -> some View {
        let switching = store.switching[item.managementKey]
        let enabled = switching ?? item.enabled
        let showStatus = item.rejected || item.stopping != nil || (item.status != nil && item.status?.state != "ready")
        let detail = item.status?.message?.trimmingCharacters(in: .whitespacesAndNewlines)
        return PluginTile(title: item.displayTitle, source: source(item), version: item.installed?.selected ?? item.version,
                          summary: localizedText(item.description_, fallback: ""), installed: item, api: store.client,
                          enabled: enabled, problem: showStatus ? (item.stopping == nil && detail?.isEmpty == false ? detail : status(item)) : nil,
                          problemTone: item.stopping != nil ? .quiet
                              : item.rejected || item.status?.state == "unavailable" ? .danger
                              : item.status?.state == "attention" ? .warning : .quiet,
                          open: { if switching == nil { select(item, tab: item.enabled && Self.hasPage(item) ? "page" : "overview") } }) { reveal in
            if let update = store.update(for: item) { marketAction(update).disabled(switching != nil) }
            if !item.rejected {
                Toggle(item.displayTitle, isOn: Binding(get: { enabled }, set: { value in
                    Task { await store.setEnabled(value, for: item) }
                }))
                .labelsHidden().toggleStyle(.riffetSwitch)
                .disabled(switching != nil || store.busy || store.dirty || !store.connected || item.stopping != nil)
                .opacity(reveal || !enabled || switching != nil ? 1 : 0)
            }
        }
    }

    private var inspectedPlugin: PluginDescriptor? {
        if store.dirty || store.busy, let baseline = store.baseline,
           PluginManagementStore.key(baseline) == store.selectedID || baseline.id == store.selectedID {
            return baseline
        }
        return store.selected
    }

    private var managementPresentation: Binding<Bool> {
        Binding(get: { store.grant != nil || inspectedPlugin != nil }, set: { presented in
            guard !presented else { return }
            if store.grant != nil { if !store.busy { store.cancelInstall() } }
            else { closeInspector() }
        })
    }

    private var inspectorSheet: some View {
        let item = inspectedPlugin
        return SheetScaffold(
            Text(verbatim: item?.displayTitle ?? ""),
            detail: item.map { item in
                Text(verbatim: [item.version.flatMap { $0.isEmpty ? nil : "v" + $0 }, source(item), status(item)]
                    .compactMap { $0 }.joined(separator: " · "))
            },
            width: .content,
            surface: .flush,
            primary: SheetAction("关闭", perform: closeInspector),
            cancelTitle: nil,
            onCancel: closeInspector,
            busy: store.busy
        ) {
            VStack(spacing: 0) {
                if let item {
                    SegmentedTrack(selection: Binding(get: { shownTab(item) }, set: { selectDetailTab($0) })) {
                        Text("介绍").tag("overview")
                        if Self.hasPage(item) { Text(pageTitle(item)).tag("page") }
                        Text("管理").tag("management")
                    }
                    .accessibilityLabel("插件详情").disabled(store.busy)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Space.lg + Space.xs).padding(.bottom, Space.lg)
                    if shownTab(item) == "page", item.declared?.page != nil, item.enabled, store.selected != nil, let api = store.client {
                        // The plugin's own page is a settings form of its own, scrolling as one.
                        PluginPageForm(api: api, plugin: item, disabled: store.busy || !store.connected,
                                       isCurrent: { workbench.host.api === api && store.selected?.managementKey == item.managementKey && store.selected?.enabled == true },
                                       onChanged: { Task { await store.refresh() } })
                            .id(item.managementKey)
                            .id(ObjectIdentifier(api))
                    } else {
                        ScrollView {
                            VStack(alignment: .leading, spacing: Space.lg) {
                                errorNotice
                                if store.dirty && (store.selected == nil || store.selected?.rejected == true) {
                                    Text("插件已不可用，当前内容会保留到关闭").font(RiffetFont.label).foregroundStyle(palette.fg3)
                                }
                                detail(item)
                            }
                            .padding(.horizontal, Space.lg + Space.xs)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .task(id: PluginManagementStore.readmeKey(item)) {
                            if shownTab(item) == "overview" { await store.loadReadme(item) }
                        }
                        .id(item.managementKey + ":" + shownTab(item))
                        .id(store.client.map(ObjectIdentifier.init))
                    }
                }
            }
            .frame(minHeight: 0, idealHeight: 520, maxHeight: 520, alignment: .top)
        } leading: {
            if let item { WebHandoffButton(page: .plugins(id: item.id), workbench: workbench) }
        }
        .interactiveDismissDisabled(store.dirty || store.busy)
        .background(SheetOutsideClick { closeInspector() })
        // The action reads the pending flags; the sheet clears them once it has run.
        .confirmSheet(
            "放弃未保存的配置？",
            isPresented: Binding(get: { selection != nil || installing || rereading || collapsing || pendingDetailTab != nil || pendingConfigurationPage != nil }, set: { if !$0 { cancelPendingChange() } }),
            action: SheetAction("放弃修改", kind: .danger) {
                store.discard()
                if let selected = selection { store.select(selected); configurationPage = "" }
                if let tab = pendingDetailTab { detailTab = tab }
                if let page = pendingConfigurationPage { configurationPage = page }
                if collapsing { store.collapse(); detailTab = "overview"; configurationPage = "" }
                if installing { Task { await store.choosePackage() } }
                if rereading { Task { await store.refresh(clearError: true) } }
                cancelPendingChange()
            },
            onCancel: { cancelPendingChange() }
        )
        .confirmSheet(
            "删除插件数据？",
            isPresented: $deletingData,
            message: Text("删除后无法恢复"),
            action: SheetAction("删除", kind: .danger) { Task { await store.deleteData() } }
        )
        .confirmSheet(
            item: $removing,
            title: { _ in Text("卸载插件？") },
            message: { Text($0.source == "development" ? String(localized: "源目录、设置和数据会保留") : String(localized: "设置和数据会保留")) },
            action: { target in SheetAction("卸载插件", kind: .danger) { Task { await store.remove(target) } } }
        )
        .confirmSheet(
            item: $removingVersion,
            title: { _ in Text("卸载插件版本？") },
            message: { version in Text(verbatim: [item?.displayTitle, version.version].compactMap { $0 }.joined(separator: " · ")) },
            action: { version in SheetAction("卸载", kind: .danger) { Task { await store.uninstall(version.version) } } }
        )
        .confirmSheet(
            "立即停用或切换版本？",
            isPresented: $force,
            message: Text("运行中的任务会继续，插件功能立即撤下"),
            action: SheetAction("继续") { Task { await store.enable(store.selected?.enablement ?? "auto", force: true) } }
        )
        .sheet(isPresented: Binding(get: { flow != nil }, set: { if !$0 { flow = nil } })) {
            if let action = flow, let plugin = store.selected {
                PluginFlowSheet(workbench: workbench, pluginId: plugin.id, action: action) { Task { await store.refresh() } }
            }
        }
    }

    private func closeInspector() {
        guard !store.busy else { return }
        if store.dirty { collapsing = true }
        else { store.collapse(); detailTab = "overview"; configurationPage = "" }
    }

    /// Whether the plugin has a page of its own: one it builds, its settings, a settings view for the Mac or a sign-in.
    static func hasPage(_ item: PluginDescriptor) -> Bool {
        item.declared?.page != nil || !item.settings.isEmpty
            || item.declared?.views?.contains { $0.locations.contains("settings") && $0.clients.contains("macos") } == true
            || ((item.declared?.actions ?? []) + item.actions).contains { $0.kind == "device-flow" }
    }

    private func pageTitle(_ item: PluginDescriptor) -> String {
        localizedText(item.declared?.page?.title, fallback: String(localized: "设置"))
    }

    private func shownTab(_ item: PluginDescriptor) -> String {
        detailTab == "page" && !Self.hasPage(item) ? "overview" : detailTab
    }

    private func selectDetailTab(_ tab: String) {
        guard !store.busy, tab != detailTab else { return }
        if store.dirty { pendingDetailTab = tab } else { detailTab = tab }
    }

    private func selectConfigurationPage(_ page: String) {
        guard !store.busy, page != configurationPage else { return }
        if store.dirty { pendingConfigurationPage = page } else { configurationPage = page }
    }

    private func cancelPendingChange() {
        selection = nil; installing = false; rereading = false; collapsing = false
        pendingDetailTab = nil; pendingConfigurationPage = nil
    }

    @ViewBuilder private var errorNotice: some View {
        if let error = store.error {
            HStack(alignment: .top) {
                Text(error).font(RiffetFont.label).foregroundStyle(palette.danger).textSelection(.enabled)
                Spacer()
                Button("重新读取") { if store.dirty { rereading = true } else { Task { await store.refresh(clearError: true) } } }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy)
            }
        }
    }

    /// The server the switches act on, as the footnote names it.
    private var serverName: String? {
        guard let base = workbench.host.api?.baseUrl, let url = URL(string: base), let host = url.host() else { return nil }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    private func filterMenu() -> NSMenu {
        let menu = NSMenu()
        if browsing {
            let all = MenuAction.item(String(localized: "全部")) { store.marketSource = "all" }
            all.state = store.marketSource == "all" ? .on : .off
            menu.addItem(all)
            for source in store.enabledSources {
                let item = MenuAction.item(PluginManagementStore.displayName(source)) { store.marketSource = source.id }
                item.state = store.marketSource == source.id ? .on : .off
                menu.addItem(item)
            }
            return menu
        }
        let options: [(String, String)] = [
            ("all", String(localized: "全部")), ("enabled", String(localized: "已启用")),
            ("disabled", String(localized: "已停用")), ("updates", String(localized: "有更新")),
            ("setup", String(localized: "待配置")), ("attention", String(localized: "异常")),
        ]
        for (value, title) in options {
            let item = MenuAction.item(title) { store.filter = value; store.collapse() }
            item.state = store.filter == value ? .on : .off
            menu.addItem(item)
        }
        return menu
    }

    private func moreMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let ready = store.connected && !store.busy && !store.dirty
        let sources = MenuAction.item(String(localized: "管理插件源…"), symbol: "square.stack.3d.up") { managingSources = true }
        sources.isEnabled = ready && store.marketList != nil
        menu.addItem(sources)
        WorkbenchPage.plugins.addWebAction(to: menu, in: workbench)
        menu.addItem(.separator())
        let start = menu.items.count
        menu.addItem(MenuAction.item(String(localized: "检查更新"), symbol: "arrow.down.circle") {
            if !browsing { store.filter = "updates" }
            Task { await store.loadMarket(refresh: true) }
        })
        menu.addItem(MenuAction.item(String(localized: "重新检测"), symbol: "arrow.clockwise") {
            Task { await store.refresh(detect: true); await store.loadMarket(refresh: true) }
        })
        menu.addItem(.separator())
        if store.recovery {
            menu.addItem(MenuAction.item(String(localized: "恢复原启用策略"), symbol: "play") { Task { await store.setRecovery(false) } })
        } else {
            menu.addItem(MenuAction.item(String(localized: "暂停所有外部插件"), symbol: "pause") { recoveryConfirm = true })
        }
        for item in menu.items.dropFirst(start) where !item.isSeparatorItem { item.isEnabled = ready }
        return menu
    }

    private func select(_ item: PluginDescriptor, tab: String = "overview") {
        guard !store.busy else { return }
        guard store.selected?.managementKey != item.managementKey else { return }
        if store.dirty { selection = item; pendingDetailTab = tab }
        else { store.select(item); detailTab = tab; configurationPage = "" }
    }

    @ViewBuilder private func detail(_ item: PluginDescriptor) -> some View {
        switch shownTab(item) {
        case "page": configuration(item)
        case "management":
            // Both rare: one tab, diagnostics below.
            management(item)
            PanelRule()
            Text("诊断").font(RiffetFont.barTitle)
            diagnostics(item)
        default: overview(item)
        }
    }

    @ViewBuilder private func overview(_ item: PluginDescriptor) -> some View {
        let readme = store.readmes[PluginManagementStore.readmeKey(item)]
        if let readme, !readme.isEmpty {
            MarkdownView(source: readme, webLinksOnly: true).frame(maxWidth: .infinity, alignment: .leading)
        } else if readme == nil && !item.rejected {
            Spinner(size: .small).frame(maxWidth: .infinity)
        } else {
            let description = localizedText(item.description_, fallback: "")
            if !description.isEmpty { Text(description).font(RiffetFont.label).foregroundStyle(palette.fg3).textSelection(.enabled) }
        }
        features(item)
    }

    @ViewBuilder private func management(_ item: PluginDescriptor) -> some View {
        HStack {
            if item.source == "installed" || item.source == "development" {
                Button("卸载插件", role: .destructive) { removing = item }
                    .buttonStyle(SolidButtonStyle(kind: .secondary))
                    .disabled(store.busy || store.dirty || !store.connected || store.selected == nil || !PluginManagementStore.canRemove(item))
            } else {
                Text("内置插件不可卸载").font(RiffetFont.caption).foregroundStyle(palette.fg3)
            }
            Spacer()
        }
        VStack(alignment: .leading, spacing: Space.sm) {
            LabeledContent("发布者") { Text(item.vendor).foregroundStyle(palette.fg) }
            if let version = item.version, !version.isEmpty {
                LabeledContent("版本") { Text(version).foregroundStyle(palette.fg) }
            }
            LabeledContent("来源") { Text(source(item)).foregroundStyle(palette.fg) }
            LabeledContent("插件 ID") { Text(item.id).foregroundStyle(palette.fg) }
        }.font(RiffetFont.label).foregroundStyle(palette.fg3).textSelection(.enabled)
        if !item.rejected {
            FormPicker("启用策略", selection: Binding(get: { item.enablement }, set: { value in Task { await store.enable(value) } })) {
                Text("自动").tag("auto"); Text("开启").tag("on"); Text("关闭").tag("off")
            }.disabled(store.busy || store.dirty || !store.connected || store.selected == nil)
        }
        versions(item)
        PanelRule()
        if let capabilities = item.capabilities, !capabilities.isEmpty {
            Text("权限").font(RiffetFont.barTitle)
            ForEach(capabilities, id: \.self) { value in
                Text(capability(value)).font(RiffetFont.label)
                if value == "models.provide" { modelSourceNote(item.declared?.modelSources?.map(\.hosts) ?? []) }
                if value == "process.exec" { executableNote(item.executables ?? []) }
            }
        }
        if item.source == "development" || item.installed?.versions.contains(where: { $0.selected && $0.trusted }) == true {
            Text("以服务器进程的权限运行").font(RiffetFont.caption).foregroundStyle(palette.fg3)
        }
        Text("安装和启停影响连接这台服务器的所有客户端").font(RiffetFont.caption).foregroundStyle(palette.fg3)
    }

    @ViewBuilder private func diagnostics(_ item: PluginDescriptor) -> some View {
        if let activation = item.activation {
            LabeledContent("激活状态") {
                switch activation.state {
                case "idle": Text("按需加载")
                case "activating": Text("加载中")
                case "active": Text("已加载")
                case "failed": Text("加载失败")
                default: Text(activation.state)
                }
            }.font(RiffetFont.label).foregroundStyle(palette.fg3)
        }
        if let message = item.status?.message { Text(message).font(RiffetFont.label).foregroundStyle(palette.fg3).textSelection(.enabled) }
        if let execution = item.execution {
            Text("server · " + execution.platform + " · " + execution.mode).font(RiffetFont.codeSmall).foregroundStyle(palette.fg3)
        }
        if item.compatibility?.server?.ok == false { Text("服务器版本不兼容") }
        if item.compatibility?.web?.ok == false { Text("客户端视图版本不兼容") }
        ForEach(item.requires ?? [], id: \.id) { requirement in
            Button(requirement.id) {
                if let plugin = store.items.first(where: { $0.id == requirement.id }) {
                    store.query = ""; store.filter = "all"
                    select(plugin)
                }
            }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy)
        }
        HStack(spacing: Space.md) {
            Button("运行诊断") { Task { await store.diagnose() } }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || !store.connected || store.selected == nil)
            Button("日志") { Task { await store.readLogs() } }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || !store.connected || store.selected == nil)
            if !item.rejected {
                Button("重载插件") { Task { await store.reload() } }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || store.dirty || !store.connected || store.selected == nil)
            }
            if item.stopping != nil {
                Button("立即处理") { force = true }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || store.dirty || !store.connected || store.selected == nil)
            }
        }
        ForEach(Array(store.diagnostics.enumerated()), id: \.offset) { _, check in
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(check.label).fontWeight(.medium)
                Text(check.detail).foregroundStyle(palette.fg3).textSelection(.enabled)
                if let fix = check.fix { Text(fix).foregroundStyle(palette.fg3).textSelection(.enabled) }
            }
        }
        if !store.logs.isEmpty {
            ScrollView {
                Text(store.logs.map { "\($0.at) \($0.version ?? "") #\($0.generation) \($0.level) \($0.phase) \($0.message)" }.joined(separator: "\n"))
                    .font(RiffetFont.codeSmall).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
            }.frame(maxHeight: 220)
        }
    }

    private func configuration(_ item: PluginDescriptor) -> some View {
        let pages = item.declared?.views?.filter { $0.locations.contains("settings") && $0.clients.contains("macos") } ?? []
        let page = pages.first(where: { $0.id == configurationPage }) ?? pages.first
        let declaredActions = item.declared?.actions ?? []
        let actions = (declaredActions + item.actions.filter { action in !declaredActions.contains { $0.id == action.id } })
            .filter { $0.kind == "device-flow" }
        let generic = item.declared?.page == nil
        return VStack(alignment: .leading, spacing: Space.md) {
            if !generic {
                // Shown here only while the plugin is off: when on, the page replaces this view.
                Text("启用插件后可用").foregroundStyle(palette.fg3)
                Button("启用插件") { Task { await store.enable("on") } }.buttonStyle(SolidButtonStyle(kind: .primary))
                    .disabled(store.busy || store.dirty || !store.connected || store.selected == nil || item.rejected || item.stopping != nil)
            }
            ForEach(generic ? item.settings : [], id: \.key) { field in
                VStack(alignment: .leading, spacing: Space.xs) {
                    Text(field.label).font(RiffetFont.barTitle)
                    HStack {
                        let value = Binding(get: { store.draft[field.key] ?? store.baseline?.settings.first(where: { $0.key == field.key })?.value ?? "" }, set: { store.draft[field.key] = $0 })
                        if field.kind == "secret" {
                            SecureField(field.set?.boolValue == true ? String(localized: "已设置") : "", text: value)
                            if field.set?.boolValue == true { Button("清除") { store.draft[field.key] = "" }.buttonStyle(SolidButtonStyle(kind: .secondary)) }
                        } else { TextField("", text: value) }
                    }.textFieldStyle(RiffetFieldStyle()).disabled(store.busy)
                }
            }
            if generic && !item.settings.isEmpty {
                HStack {
                    Button("保存") { Task { await store.save() } }.buttonStyle(SolidButtonStyle(kind: .primary)).disabled(!store.dirty || store.busy || !store.connected || store.selected == nil || store.selected?.rejected == true)
                    Button("取消") { store.discard() }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(!store.dirty || store.busy || !store.connected)
                }
            }
            if pages.count > 1 {
                SegmentedTrack(selection: Binding(get: { page?.id ?? "" }, set: { if $0 != page?.id { selectConfigurationPage($0) } })) {
                    ForEach(pages, id: \.id) { view in Text(localizedText(view.title, fallback: view.id)).tag(view.id) }
                }.accessibilityLabel("配置页面").disabled(store.busy)
            }
            if let page {
                if !item.enabled { Text("启用插件后可打开专用配置").foregroundStyle(palette.fg3) }
                else if let content = PluginAgentRegistry.configuration(page.id, workbench: workbench) { content.id(page.id).disabled(store.selected == nil || store.selected?.rejected == true || store.selected?.enabled == false) }
                else { Text("此配置在当前客户端不可用").font(RiffetFont.label).foregroundStyle(palette.fg3) }
            }
            ForEach(actions, id: \.id) { action in
                Button(action.label) { flow = action }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || store.selected == nil || !item.enabled || !item.actions.contains { $0.id == action.id })
            }

        }
    }

    @ViewBuilder private func versions(_ item: PluginDescriptor) -> some View {
        if let installed = item.installed {
            ForEach(installed.versions, id: \.version) { version in
                HStack {
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(version.version)
                        Text(version.source).font(RiffetFont.caption).foregroundStyle(palette.fg3).textSelection(.enabled)
                        if version.trusted { Text("以服务器进程的权限运行").font(RiffetFont.caption).foregroundStyle(palette.fg3) }
                    }
                    Spacer()
                    if version.selected && !item.rejected { Text("使用中").foregroundStyle(palette.fg3) }
                    else { Button("使用") { Task { await store.selectVersion(version.version) } }.buttonStyle(SolidButtonStyle(kind: .secondary)) }
                    if !version.selected { Button("卸载") { removingVersion = version }.buttonStyle(SolidButtonStyle(kind: .secondary)) }
                }.disabled(store.busy || store.dirty || !store.connected || store.selected == nil)
                PanelRule()
            }
            if installed.hasData { Button("删除数据", role: .destructive) { deletingData = true }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || store.dirty || !store.connected || store.selected == nil) }
        } else { Text(item.source == "development" ? String(localized: "开发包随源码更新") : String(localized: "版本随 Riffet 更新")).foregroundStyle(palette.fg3) }
    }

    @ViewBuilder private func features(_ item: PluginDescriptor) -> some View {
        let declared = item.declared
        let views = (declared?.views ?? []).filter { !$0.locations.contains("settings") }
        let declaredActions = declared?.actions ?? []
        let actions = (declaredActions + item.actions.filter { action in !declaredActions.contains { $0.id == action.id } })
            .filter { $0.kind == "run" }
        if let agents = declared?.agentBackends, !agents.isEmpty {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("Agent").font(RiffetFont.barTitle)
                ForEach(agents, id: \.id) { agent in Text(localizedText(agent.title, fallback: agent.id)).font(RiffetFont.label) }
            }
        }
        if declared?.modelSources?.isEmpty == false || !item.contributes.modelSources.isEmpty {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("模型源").font(RiffetFont.barTitle)
                if let sources = declared?.modelSources, !sources.isEmpty {
                    ForEach(sources, id: \.id) { source in Text(localizedText(source.title, fallback: source.id)).font(RiffetFont.label) }
                } else {
                    ForEach(item.contributes.modelSources, id: \.id) { source in Text(source.label).font(RiffetFont.label) }
                }
            }
        }
        if declared?.modelSources?.isEmpty == false || !item.contributes.modelSources.isEmpty || declared?.agentBackends?.isEmpty == false {
            if declared?.agentBackends?.isEmpty == false {
                Button("Agent") { UserDefaults.standard.set(SettingsSection.agents.rawValue, forKey: PreferenceKey.settingsSection); openSettings() }.buttonStyle(SolidButtonStyle(kind: .secondary))
            }
            if declared?.modelSources?.isEmpty == false || !item.contributes.modelSources.isEmpty {
                Button("模型提供商") { UserDefaults.standard.set(SettingsSection.modelProviders.rawValue, forKey: PreferenceKey.settingsSection); openSettings() }.buttonStyle(SolidButtonStyle(kind: .secondary))
            }
        }
        let webViews = item.webMainViews ?? []
        if !views.isEmpty || !webViews.isEmpty {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("视图").font(RiffetFont.barTitle)
                ForEach(webViews, id: \.id) { target in
                    HStack {
                        Text(localizedText(target.title, fallback: target.id)); Spacer()
                        WebHandoffButton(page: .mainView(id: target.id), workbench: workbench)
                            .disabled(!item.enabled || item.stopping != nil || item.rejected)
                    }
                }
                ForEach(views, id: \.id) { view in
                    HStack {
                        Text(localizedText(view.title, fallback: view.id)); Spacer()
                        if view.locations.contains("main") && view.clients.contains("web") && view.instances == "single" {
                            WebHandoffButton(page: .mainView(id: view.id), workbench: workbench)
                                .disabled(!item.enabled || item.stopping != nil || item.rejected)
                        } else if view.locations.contains("sidebar") {
                            Button("打开") { workbench.page = nil; workbench.showInspector(InspectorTab(rawValue: view.id)) }.buttonStyle(SolidButtonStyle(kind: .secondary))
                                .disabled(!item.enabled || item.stopping != nil || workbench.currentProject == nil || !workbench.inspectorViews.contains { $0.id == view.id })
                        }
                    }
                }
            }
        }
        if let commands = declared?.commands, !commands.isEmpty {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("命令").font(RiffetFont.barTitle)
                ForEach(commands, id: \.id) { command in
                    HStack {
                        Text(localizedText(command.title, fallback: command.id)); Spacer()
                        if let key = command.keybinding {
                            let rejected = PluginKeybindings.resolve(workbench.plugins).rejected.contains(command.id)
                            Text(key).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                                .opacity(rejected ? 0.5 : 1).strikethrough(rejected)
                                .tip(rejected ? "快捷键未生效" : "")
                        }
                        if command.menus?.contains("message") == true {
                            Text("回答的更多菜单").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                        } else if let runnable = workbench.pluginCommandList.first(where: { $0.id == command.id }) {
                            Button("运行") { workbench.pluginCommands.run(runnable, in: workbench) }
                                .buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy)
                        }
                    }
                }
            }
        }
        if let tasks = declared?.tasks, !tasks.isEmpty {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("任务").font(RiffetFont.barTitle)
                ForEach(tasks, id: \.id) { task in Text(localizedText(task.title, fallback: task.id)).font(RiffetFont.label) }
            }
        }
        if let appearance = declared?.appearance {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("外观").font(RiffetFont.barTitle)
                ForEach(Array((appearance.palettes + appearance.fonts + appearance.backgrounds + appearance.presets).enumerated()), id: \.offset) { _, entry in
                    Text(localizedText(entry.title, fallback: entry.id)).font(RiffetFont.label)
                }
                Button("选择外观") { UserDefaults.standard.set(SettingsSection.appearance.rawValue, forKey: PreferenceKey.settingsSection); openSettings() }.buttonStyle(SolidButtonStyle(kind: .secondary))
            }
        }
        if declared?.sharePublisher != nil || item.contributes.sharePublisher != nil {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("分享").font(RiffetFont.barTitle)
                Text(localizedText(declared?.sharePublisher?.title, fallback: item.contributes.sharePublisher?.label ?? item.displayTitle)).font(RiffetFont.label)
            }
        }
        ForEach(actions, id: \.id) { action in
            Button(action.label) { flow = action }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.busy || store.selected == nil || !item.enabled || !item.actions.contains { $0.id == action.id })
        }
    }
    private var browseEntries: [PluginMarketEntry] {
        (store.marketList?.plugins ?? []).filter {
            store.marketSource == "all" || $0.sourceId == store.marketSource
        }.filter {
            store.query.isEmpty || [marketTitle($0), $0.id, $0.vendor, store.sourceName($0.sourceId), localizedText($0.description_, fallback: "")]
                .joined(separator: " ").localizedCaseInsensitiveContains(store.query)
        }
    }

    @ViewBuilder private var marketFailures: some View {
        if let message = store.marketError {
            Section {
                HStack(alignment: .center, spacing: Space.md) {
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text("无法读取插件目录").font(RiffetFont.label).foregroundStyle(palette.fg)
                        Text(message).font(RiffetFont.caption).foregroundStyle(palette.fg3).textSelection(.enabled)
                    }
                    Spacer()
                    Button("重试") { Task { await store.loadMarket() } }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.marketLoading)
                }
            }
        }
        let failed = store.enabledSources.filter { $0.error != nil && (!browsing || store.marketSource == "all" || store.marketSource == $0.id) }
        if !failed.isEmpty {
            Section {
                ForEach(failed, id: \.id) { source in
                    HStack(alignment: .center, spacing: Space.md) {
                        VStack(alignment: .leading, spacing: Space.xs) {
                            Text(PluginManagementStore.displayName(source)).font(RiffetFont.label).foregroundStyle(palette.fg)
                            Text(source.error ?? "").font(RiffetFont.caption).foregroundStyle(palette.fg3).textSelection(.enabled)
                        }
                        Spacer()
                        Button("重试") { Task { await store.loadMarket(refresh: true) } }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(store.marketLoading)
                    }
                }
            }
        }
    }

    @ViewBuilder private var browseContent: some View {
        let entries = browseEntries
        if store.error != nil { Section { errorNotice } }
        marketFailures
        if store.marketLoading && store.marketList == nil {
            Section { Spinner(size: .small).frame(maxWidth: .infinity) }
        } else if entries.isEmpty && store.marketError == nil {
            Section {
                Text(store.connected ? String(localized: "没有匹配的插件") : String(localized: "未连接"))
                    .foregroundStyle(palette.fg3).frame(maxWidth: .infinity)
            }
        }
        if !entries.isEmpty {
            PluginCatalog(entries: entries, key: \.rowID, group: { $0.placement }, scope: [store.marketSource, store.query]) { entry in
                PluginTile(title: marketTitle(entry), source: store.sourceName(entry.sourceId), version: entry.version,
                           summary: localizedText(entry.description_, fallback: ""), svg: entry.iconSvg,
                           open: { browsed = entry }) { _ in marketAction(entry) }
            }
        }
    }

    @ViewBuilder private func marketAction(_ entry: PluginMarketEntry) -> some View {
        if let installed = entry.installed {
            if installed.sameSource && entry.update && entry.compatible {
                Button("更新") { installFromMarket(entry) }
                    .buttonStyle(SolidButtonStyle(kind: .secondary))
                    .tip(Text(verbatim: "\(installed.version) → \(entry.version)"))
                    .disabled(!canInstall(entry))
            } else {
                Text("已安装").font(RiffetFont.caption).foregroundStyle(palette.fg3)
            }
        } else if !entry.compatible {
            Text("不兼容").font(RiffetFont.caption).foregroundStyle(palette.fg3)
        } else {
            Button("安装") { installFromMarket(entry) }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(!canInstall(entry))
        }
    }

    private func canInstall(_ entry: PluginMarketEntry) -> Bool {
        guard store.connected, !store.busy, !store.dirty, !store.sourceBusy, store.marketError == nil,
              entry.compatible, store.enabledSources.contains(where: { $0.id == entry.sourceId && $0.error == nil }) else { return false }
        if entry.installed != nil {
            return store.items.contains { $0.id == entry.id && store.update(for: $0) == entry }
        }
        return !store.items.contains { $0.id == entry.id && $0.installed != nil }
    }

    private func installFromMarket(_ entry: PluginMarketEntry) {
        guard canInstall(entry) else { return }
        browsed = nil
        Task { await store.requestMarketInstall(id: entry.id, version: entry.version, source: entry.sourceId, updating: entry.update && entry.installed?.sameSource == true) }
    }

    private func marketTitle(_ entry: PluginMarketEntry) -> String {
        localizedText(entry.title, fallback: entry.id)
    }

    /// Installed and incompatible releases have only a close action.
    private func marketPrimary(_ entry: PluginMarketEntry) -> SheetAction? {
        let ready = canInstall(entry)
        if let installed = entry.installed {
            if installed.sameSource && entry.update && entry.compatible {
                return SheetAction("更新", isEnabled: ready) { installFromMarket(entry) }
            }
            return nil
        }
        if !entry.compatible { return nil }
        return SheetAction("安装", isEnabled: ready) { installFromMarket(entry) }
    }

    private func marketMetadata(_ entry: PluginMarketEntry) -> String {
        let state = entry.installed != nil ? String(localized: "已安装") : entry.compatible ? nil : String(localized: "不兼容")
        let source = store.multipleSources ? store.sourceName(entry.sourceId) : nil
        return [entry.vendor, "v" + entry.version, entry.date, entry.license, source, state].compactMap { $0 }.joined(separator: " · ")
    }

    private func marketDetail(_ entry: PluginMarketEntry) -> some View {
        let action = marketPrimary(entry)
        return SheetScaffold(
            Text(verbatim: marketTitle(entry)),
            detail: Text(verbatim: marketMetadata(entry)),
            width: .content,
            primary: action ?? SheetAction("关闭") { browsed = nil },
            cancelTitle: action == nil ? nil : "取消",
            onCancel: { browsed = nil }
        ) {
            VStack(alignment: .leading, spacing: Space.lg) {
                let description = localizedText(entry.description_, fallback: "")
                if !description.isEmpty { Text(description).font(RiffetFont.label).foregroundStyle(palette.fg3).textSelection(.enabled) }
                if !entry.capabilities.isEmpty || entry.trustedRequired?.boolValue == true {
                    VStack(alignment: .leading, spacing: Space.sm) {
                        Text("权限").font(RiffetFont.barTitle)
                        if entry.trustedRequired?.boolValue == true { Text("以服务器进程的权限运行").foregroundStyle(palette.warning) }
                        ForEach(entry.capabilities, id: \.self) { value in
                            Text(capability(value)).font(RiffetFont.label)
                            if value == "models.provide" { modelSourceNote(entry.modelSources?.map(\.hosts) ?? []) }
                            if value == "process.exec" { executableNote(entry.executables ?? []) }
                        }
                    }
                }
                if let readme = entry.readme, !readme.isEmpty {
                    MarkdownView(source: readme, webLinksOnly: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        } leading: {
            HStack(spacing: Space.lg) {
                if let page = entry.page, let url = URL(string: page), ["https", "http"].contains(url.scheme) {
                    Link("在网页中查看", destination: url).buttonStyle(.riffetLink)
                }
                if let source = entry.source, let url = URL(string: source), url.scheme == "https" {
                    Link("源码", destination: url).buttonStyle(.riffetLink)
                }
            }
        }
    }

    private var grantDetail: String {
        guard let grant = store.grant else { return "" }
        if store.updating, let current = store.items.first(where: { $0.id == grant.id && $0.installed != nil })?.installed?.selected {
            return "v" + current + " → v" + grant.version
        }
        return "v" + grant.version
    }

    private var grantSheet: some View {
        SheetScaffold(
            Text(verbatim: store.grant?.id ?? ""),
            detail: Text(verbatim: grantDetail),
            primary: SheetAction(
                verbatim: store.updating ? String(localized: "更新") : String(localized: "安装"),
                isEnabled: !(store.grant?.trustedRequired == true && (!store.trustedInstall || store.grant?.trustedAllowed != true))
            ) {
                guard let grant = store.grant else { return }
                let trusted = store.trustedInstall && grant.trustedAllowed
                Task {
                    guard store.grant === grant else { return }
                    await store.install(grant: grant.capabilities, trusted: trusted)
                }
            },
            onCancel: { store.cancelInstall() },
            busy: store.busy
        ) {
            VStack(alignment: .leading, spacing: Space.md) {
                ForEach(store.grant?.capabilities ?? [], id: \.self) { value in
                    Text(capability(value))
                    if value == "models.provide" { modelSourceNote(store.grant?.modelSources?.map(\.hosts) ?? []) }
                    if value == "process.exec" { executableNote(store.grant?.executables ?? []) }
                }
                if store.grant?.trustedAllowed == true {
                    Toggle("信任此插件", isOn: Binding(get: { store.trustedInstall }, set: { store.trustedInstall = $0 })).toggleStyle(.riffetCheckbox).disabled(store.busy)
                    Text("允许插件使用 Riffet 的文件、网络和进程权限").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                } else if store.grant?.trustedRequired == true {
                    Text("请通过加密连接以管理员权限安装此插件").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                }
                HStack(spacing: Space.xs) {
                    Text("安装到当前连接的服务器")
                    if let serverName { Text(verbatim: serverName).textSelection(.enabled) }
                }.font(RiffetFont.caption).foregroundStyle(palette.fg3)
            }
        }
        .interactiveDismissDisabled(store.busy)
    }
    private func source(_ item: PluginDescriptor) -> String {
        if item.source == "development" { return String(localized: "开发包") }
        guard item.source == "installed" else { return String(localized: "内置") }
        return item.marketSourceID.map(store.sourceName) ?? String(localized: "本地安装")
    }
    private func status(_ item: PluginDescriptor) -> String {
        if item.stopping != nil { return String(localized: "等待任务结束") }
        if item.rejected || item.status?.state == "unavailable" { return String(localized: "不可用") }
        if item.status?.state == "attention" { return String(localized: "异常") }
        if item.status?.state == "setup" { return String(localized: "待配置") }
        return item.enabled ? String(localized: "已启用") : String(localized: "已停用")
    }
    /// Where a model source sends requests and the key: the hosts every source declares, otherwise any address it names.
    @ViewBuilder private func modelSourceNote(_ sources: [[String]?]) -> some View {
        let hosts = declaredHosts(sources)
        if hosts.isEmpty {
            Text("模型请求与密钥发往插件指定的地址").font(RiffetFont.caption).foregroundStyle(palette.fg3)
        } else {
            (Text("模型请求与密钥发往") + Text(" ") + Text(hosts.joined(separator: ", ")).font(RiffetFont.codeSmall))
                .font(RiffetFont.caption).foregroundStyle(palette.fg3)
        }
    }
    /// The commands `process.exec` runs outside the sandbox, as the user.
    @ViewBuilder private func executableNote(_ names: [String]) -> some View {
        if !names.isEmpty { Text(names.joined(separator: ", ")).font(RiffetFont.codeSmall).foregroundStyle(palette.fg3) }
    }
    private func declaredHosts(_ sources: [[String]?]) -> [String] {
        guard !sources.isEmpty, sources.allSatisfy({ !($0 ?? []).isEmpty }) else { return [] }
        var seen = Set<String>()
        return sources.flatMap { $0 ?? [] }.filter { seen.insert($0).inserted }
    }
    private func capability(_ value: String) -> String {
        switch value {
        case "models.provide": String(localized: "提供模型源")
        case "tasks.run": String(localized: "运行项目命令")
        case "projects.read": String(localized: "读取项目文件")
        case "sessions.read": String(localized: "读取所在项目的会话内容，可由插件界面发出")
        case "network": String(localized: "访问网络")
        case "process.exec": String(localized: "以你的身份运行本机命令")
        default: value
        }
    }
}

@MainActor
private extension PluginDescriptor {
    var managementKey: String { PluginManagementStore.key(self) }
}

private extension PluginMarketEntry {
    /// The same id may be listed by several sources.
    var rowID: String { sourceId + "/" + id }
}
