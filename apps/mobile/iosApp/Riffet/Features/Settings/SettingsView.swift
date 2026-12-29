import SwiftUI
import RiffetKit

// The settings home (mobile.md §2.4「设置首页」): the groups and their rows. The phone's page is in
// SettingsHome.swift, the iPad sheet's two columns in SettingsTablet.swift; the pages a row opens live beside them.

struct SettingsEntry: Identifiable {
    enum Kind {
        case link(() -> AnyView)
        case action(() -> Void)
        /// A choice among a few values: a menu picker in the row, the current value trailing.
        case choice(() -> AnyView)
        case plain
    }
    let title: String
    let icon: String
    var value: String?
    var identifier: String = ""
    var busy = false
    /// Names the row went by before, still found by search (mobile.md §2.4).
    var aliases: [String] = []
    let kind: Kind
    var id: String { title }

    func matches(_ needle: String) -> Bool {
        needle.isEmpty || ([title] + aliases).contains { $0.localizedCaseInsensitiveContains(needle) }
    }
}

struct SettingsGroup: Identifiable {
    let title: String
    /// What lives on the connected server: the first such group opens with the server's name.
    var server = false
    let entries: [SettingsEntry]
    var id: String { title }
}

struct SettingsLogFile: Identifiable {
    let url: URL
    var id: URL { url }
}

struct SettingsView: View {
    /// Nil while no server is connected: the local rows work, the server's show 未连接.
    let workbench: Workbench?
    var tablet = false
    var onOpenInbox: (() -> Void)? = nil
    @Environment(\.dismiss) var dismiss
    @State var searchFocused = false
    @State var searching = false
    @State var categoryIndex: Int?
    @State var categoryBarHeight = RiffetMetrics.hitTarget + 2 * RiffetMetrics.floatingGap
    @State var categoryScrolled = false
    @State var detailScrolled = false
    @State var fold = SettingsCoverFold()
    /// The profile: pushed on the phone; on the iPad, shown in the sheet's right column.
    @State var openingProfile = false
    @State var openingServers = false
    @Environment(AppModel.self) var model
    @Environment(ThemeStore.self) var themeStore
    @Environment(\.palette) var palette
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var widthClass
    @Environment(\.verticalSizeClass) private var heightClass
    @State var query = ""
    /// Read here so the row shows the tab just chosen on its page.
    @AppStorage(RootTab.launchKey) private var launchRaw = RootTab.newTask.rawValue
    @State private var language = AppLanguage.current
    @State private var exporting = false
    @State var exportError: String?
    @State private var logFile: SettingsLogFile?

    var body: some View {
        Group {
            if tablet { tabletSettings.riffetTypeBoundary() } else { phoneSettings.riffetTypeBoundary() }
        }
        .sheet(item: $logFile) { NativeShareSheet(items: [$0.url]).presentationDetents([.medium, .large]) }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await RiffetNotifications.shared.refreshAuthorization()
            await model.refreshPairedServers()
            await workbench?.refreshOwner()
        }
    }

    /// A phone's settings page covers the tab bar; a wide window keeps its tabs in reach, as 任务 does.
    var pushHidesTabs: Bool { !(widthClass == .regular && heightClass == .regular) }

    /// The current server's reported name, with the paired record available before its list arrives.
    var coverServer: String {
        let paired = model.pairedServers.first(where: model.isCurrent)
        return paired.map { model.pairedServerName($0) } ?? serverName ?? String(localized: "未连接", bundle: .riffet)
    }

    @ViewBuilder func row(_ entry: SettingsEntry) -> some View {
        switch entry.kind {
        case .link(let destination):
            // A settings page is pushed over the tab bar: it leaves with the push and returns with the pop.
            NavigationLink { destination().background(TabBarVisibility(hidden: pushHidesTabs)) } label: {
                SettingsRowLabel(title: entry.title, symbol: entry.icon, value: entry.value)
            }.accessibilityIdentifier(entry.identifier)
        case .choice(let picker):
            picker()
        case .action(let action):
            Button(action: action) {
                HStack(spacing: RiffetMetrics.floatingGap) {
                    SettingsRowLabel(title: entry.title, symbol: entry.icon, value: entry.value)
                    ProgressView().opacity(entry.busy ? 1 : 0).accessibilityHidden(!entry.busy)
                }.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(entry.busy)
        case .plain:
            SettingsRowLabel(title: entry.title, symbol: entry.icon, value: entry.value)
        }
    }

    /// A row that picks one of a few values in a menu; the picker shows the current one at the trailing edge.
    private func choiceRow<Value: Hashable>(_ title: String, _ icon: String, selection: Binding<Value>, options: [(Value, String)]) -> AnyView {
        AnyView(
            Picker(selection: selection) {
                ForEach(options, id: \.0) { Text($0.1).tag($0.0) }
            } label: { SettingsRowLabel(title: title, symbol: icon) }
                .pickerStyle(.menu).tint(palette.fg3)
        )
    }

    var visibleGroups: [SettingsGroup] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return groups }
        return groups.compactMap { group in
            let entries = group.entries.filter { $0.matches(needle) }
            return entries.isEmpty ? nil : SettingsGroup(title: group.title, server: group.server, entries: entries)
        }
    }

    var groups: [SettingsGroup] {
        let workbench = workbench
        /// A row that needs the server: its page, or 未连接 and the empty state while there is none.
        func server(_ title: String, _ icon: String, value: String? = nil, identifier: String = "", aliases: [String] = [], _ page: @escaping (Workbench) -> AnyView) -> SettingsEntry {
            guard let workbench else {
                return SettingsEntry(title: title, icon: icon, value: String(localized: "未连接", bundle: .riffet), identifier: identifier, aliases: aliases, kind: .link { AnyView(NeedsServerView()) })
            }
            return SettingsEntry(title: title, icon: icon, value: value, identifier: identifier, aliases: aliases, kind: .link { page(workbench) })
        }
        let connectionValue = workbench.map { host in
            !tablet && !host.serverReachable ? String(localized: "离线", bundle: .riffet) : coverServer
        }
        let connection = SettingsEntry(
            title: String(localized: "服务器与设备", bundle: .riffet), icon: "link", value: connectionValue,
            identifier: "connection", aliases: [String(localized: "连接与配对", bundle: .riffet), String(localized: "连接与访问", bundle: .riffet)],
            kind: .link { AnyView(ConnectionSettingsView(workbench: workbench)) }
        )
        let service = server(String(localized: "服务状态", bundle: .riffet), "gauge.with.dots.needle.33percent", identifier: "serviceStatus",
                             aliases: [String(localized: "服务器状态", bundle: .riffet)]) { AnyView(ServiceStatusView(workbench: $0)) }
        let team = server(String(localized: "团队", bundle: .riffet), tablet ? "sparkles" : "person.2") { AnyView(AssistantSettingsView(workbench: $0)) }
        var appearance = [
            SettingsEntry(title: String(localized: "深浅模式", bundle: .riffet), icon: "circle.lefthalf.filled", aliases: [String(localized: "显示模式", bundle: .riffet)], kind: .choice {
                choiceRow(String(localized: "深浅模式", bundle: .riffet), "circle.lefthalf.filled", selection: Binding(
                    get: { appearanceMode },
                    set: { mode in withAnimation(RiffetMotion.effects) { appearanceMode = mode } }
                ), options: [
                    ("system", String(localized: "跟随系统", bundle: .riffet)),
                    ("light", String(localized: "浅色", bundle: .riffet)),
                    ("dark", String(localized: "深色", bundle: .riffet)),
                ])
            }),
            SettingsEntry(title: String(localized: "主题", bundle: .riffet), icon: "paintpalette", value: themeStore.entry.name, kind: .link { AnyView(ThemeSettingsView()) }),
            SettingsEntry(title: String(localized: "代码高亮", bundle: .riffet), icon: "chevron.left.forwardslash.chevron.right", value: codeThemeName, kind: .link { AnyView(CodeThemeSettingsView()) }),
        ]
        if UIApplication.shared.supportsAlternateIcons {
            appearance.append(SettingsEntry(title: String(localized: "图标", bundle: .riffet), icon: "app", value: AppIconVariant.current.name, kind: .link { AnyView(AppIconSetting()) }))
        }
        var result: [SettingsGroup] = []
        if !tablet {
            var workspace = [connection, team]
            // Private network-channel providers (e.g. Feilian) register at launch in
            // personal builds; absent in default/CI builds.
            for channel in NetworkChannelRegistry.all {
                workspace.append(
                    SettingsEntry(
                        title: channel.title,
                        icon: channel.icon,
                        identifier: "network-channel-\(channel.id)",
                        kind: .link { channel.makeContentView() }
                    )
                )
            }
            if workbench != nil, let onOpenInbox {
                workspace.append(SettingsEntry(title: String(localized: "收件箱", bundle: .riffet), icon: "tray", kind: .action(onOpenInbox)))
            }
            workspace.append(service)
            result.append(SettingsGroup(title: String(localized: "工作环境", bundle: .riffet), server: true, entries: workspace))
        }
        result += [
            SettingsGroup(title: String(localized: "外观", bundle: .riffet), entries: appearance),
            SettingsGroup(title: String(localized: "通用", bundle: .riffet), entries: [
                SettingsEntry(title: String(localized: "语言", bundle: .riffet), icon: "globe", kind: .choice {
                    choiceRow(String(localized: "语言", bundle: .riffet), "globe", selection: Binding(
                        get: { language },
                        set: { language = $0; AppLocalization.shared.apply($0) }
                    ), options: AppLanguage.allCases.map { ($0, $0.name) })
                }),
                SettingsEntry(title: String(localized: "启动时打开", bundle: .riffet), icon: "rectangle.on.rectangle", kind: .choice {
                    choiceRow(String(localized: "启动时打开", bundle: .riffet), "rectangle.on.rectangle", selection: $launchRaw,
                              options: RootTab.allCases.map { ($0.rawValue, $0.title(team: workbench?.teamMembers != nil)) })
                }),
                SettingsEntry(title: String(localized: "通知", bundle: .riffet), icon: "bell", value: settingsNotificationStatus(), kind: .link { AnyView(NotificationSettingsView(workbench: workbench)) }),
                SettingsEntry(title: String(localized: "交互与输入", bundle: .riffet), icon: "keyboard", kind: .link { AnyView(InteractionSettingsView(workbench: workbench)) }),
            ]),
            SettingsGroup(title: String(localized: "Agent 与模型", bundle: .riffet), server: true, entries: [
                server(String(localized: "Agent", bundle: .riffet), "sparkles", value: defaultAgentName, identifier: "agentSettings") { AnyView(NativeAgentDirectory(workbench: $0, agentSettings: true)) },
                server(String(localized: "模型提供商", bundle: .riffet), "server.rack", identifier: "nativeManagement") { AnyView(NativeAgentDirectory(workbench: $0, agentSettings: false)) },
                server(String(localized: "辅助模型", bundle: .riffet), "brain") { AnyView(AuxiliaryModelsView(workbench: $0)) },
            ]),
            SettingsGroup(title: String(localized: "功能", bundle: .riffet), server: true, entries: (tablet ? [team] : []) + [
                server(String(localized: "任务看板", bundle: .riffet), "checklist") { AnyView(TaskBoardSettingsView(workbench: $0)) },
                server(String(localized: "快速对话", bundle: .riffet), "bubble.left") { AnyView(QuickChatSettingsView(workbench: $0)) },
                server(String(localized: "插件中心", bundle: .riffet), "puzzlepiece", identifier: "pluginSettings") { AnyView(PluginListView(workbench: $0, settings: true)) },
                server(String(localized: "扩展管理", bundle: .riffet), "puzzlepiece.extension") { AnyView(NativeExtensionsView(workbench: $0)) },
                server(String(localized: "文件与编辑器", bundle: .riffet), "doc.text") { AnyView(FilesSettingsView(workbench: $0)) },
            ]),
        ]
        if tablet {
            result.append(SettingsGroup(title: String(localized: "settings.group.connections", defaultValue: "连接", bundle: .riffet),
                                        server: true, entries: [connection, service]))
        }
        result.append(
            SettingsGroup(title: String(localized: "支持", bundle: .riffet), entries: [
                server(String(localized: "使用统计", bundle: .riffet), "chart.bar") { AnyView(NativeStatsView(workbench: $0)) },
                SettingsEntry(title: String(localized: "导出日志", bundle: .riffet), icon: "square.and.arrow.up", busy: exporting, kind: .action { Task { await exportLog() } }),
                SettingsEntry(title: String(localized: "关于 Riffet", bundle: .riffet), icon: "info.circle", value: appVersion, kind: .link { AnyView(AboutSettingsView(version: appVersion)) }),
            ])
        )
        return result
    }

    /// The name the connected server gives itself, else its host.
    var serverName: String? {
        guard let workbench else { return nil }
        let name = HomeServersKt.selfServerName(list: workbench.homeList) ?? workbench.baseURL.host
        return name?.isEmpty == false ? name : nil
    }

    @AppStorage(ThemeStore.modeKey) private var appearanceMode = "system"
    private var codeThemeName: String {
        if themeStore.codeThemeId == "auto" {
            return String(localized: "跟随界面主题", bundle: .riffet)
        }
        return CodeThemeSettingsView.displayName(for: themeStore.codeTheme)
    }

    private var defaultAgentName: String? {
        workbench.flatMap { workbench in workbench.settings?.defaultAgent.map { workbench.agentLabel($0) } }
    }

    private var appVersion: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "—"
        guard let build = info?["CFBundleVersion"] as? String else { return version }
        return "\(version) (\(build))"
    }

    private func exportLog() async {
        guard !exporting else { return }
        exporting = true
        defer { exporting = false }
        do {
            AppLog.shared.log(tag: "app", message: "export requested")
            let text = redactedLog(try await AppLog.shared.export())
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(AppLog.shared.exportName())
            try text.write(to: url, atomically: true, encoding: .utf8)
            exportError = nil
            logFile = SettingsLogFile(url: url)
        } catch is CancellationError {} catch { exportError = error.riffetMessage }
    }
}

/// The same redaction the Android export applies (shared `redactLog`): credentials never leave in a log.
private func redactedLog(_ text: String) -> String {
    let patterns: [(String, String)] = [
        (#"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=\-]+"#, "$1 <redacted>"),
        (#"\bwkn_([0-9a-f]{16})_[A-Za-z0-9_\-]+"#, "wkn_$1_<redacted>"),
        (#"\bwkn_share_preview=[^;\s]+"#, "wkn_share_preview=<redacted>"),
        (#"(?i)\b(authorization|cookie|set-cookie)(\s*[:=]\s*)[^\r\n]+"#, "$1$2<redacted>"),
        (#"(?i)\b(access_token|device_token|api_key|apikey|password|secret)(\s*[=:]\s*)[^\s&"',;]+"#, "$1$2<redacted>"),
    ]
    return patterns.reduce(text) { $0.replacingOccurrences(of: $1.0, with: $1.1, options: .regularExpression) }
}

@MainActor private func settingsNotificationStatus() -> String {
    switch RiffetNotifications.shared.authorization {
    case .authorized, .provisional, .ephemeral: String(localized: "已允许", bundle: .riffet)
    case .denied: String(localized: "已关闭", bundle: .riffet)
    default: String(localized: "尚未选择", bundle: .riffet)
    }
}
