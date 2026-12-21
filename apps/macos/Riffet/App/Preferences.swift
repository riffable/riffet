import AppKit
import SwiftUI

/// Local display preferences (the web's `display-settings.ts`), stored per Mac. The settings window
/// writes them through `@AppStorage` with these keys; the views read them from `DisplayPreferences`.
enum PreferenceKey {
    /// `system`, `light` or `dark`.
    static let appearance = "riffet.appearance"
    /// 0.9, 1.0, 1.1 or 1.2.
    static let textScale = "riffet.text-scale"
    /// Transcript spacing: 0.75, 1.0 or 1.25.
    static let density = "riffet.density"
    /// Terminal font family name; empty follows the app's mono font or system monospaced font.
    static let terminalFontFamily = "riffet.terminal-font-family"
    /// Terminal font size in points, 10–24.
    static let terminalFontSize = "riffet.terminal-font-size"
    /// Terminal font weight (`regular`, `medium`, `semibold`).
    static let terminalFontWeight = "riffet.terminal-font-weight"
    /// Terminal content padding in points.
    static let terminalHorizontalPadding = "riffet.terminal-horizontal-padding"
    static let terminalVerticalPadding = "riffet.terminal-vertical-padding"
    /// Terminal cursor shape (`block`, `underline`, `bar`), blink, Option-as-Meta, copy-on-select, right-click, scroll, and bell.
    static let terminalCursorStyle = "riffet.terminal-cursor-style"
    static let terminalCursorBlink = "riffet.terminal-cursor-blink"
    static let terminalOptionAsMeta = "riffet.terminal-option-as-meta"
    static let terminalCopyOnSelect = "riffet.terminal-copy-on-select"
    static let terminalOsc52Policy = "riffet.terminal-osc52-policy"
    static let terminalRightClick = "riffet.terminal-right-click"
    static let terminalScrollOnInput = "riffet.terminal-scroll-on-input"
    static let terminalScrollOnOutput = "riffet.terminal-scroll-on-output"
    static let terminalScrollSensitivity = "riffet.terminal-scroll-sensitivity"
    static let terminalBell = "riffet.terminal-bell"
    /// Reading column width in points, 640–1600.
    static let contentWidth = "riffet.content-width"
    /// Whether an answer shows its chapter navigation.
    static let chapterNavigation = "riffet.chapter-navigation"
    /// Whether the conversation shows the overview column beside the transcript, where its style has one.
    static let sessionOverview = "riffet.session-overview"
    /// Whether the turn rail draws dots instead of lines.
    static let railDots = "riffet.rail-dots"
    /// Dock icon variant id (`AppIconVariant`).
    static let appIcon = "riffet.app-icon"
    /// Permission mode icon style (`PermissionIconStyle.rawValue`).
    static let permissionIconStyle = "riffet.permission-icons"
    /// What shows behind the window (`WindowMaterial.rawValue`).
    static let windowMaterial = "riffet.window-material"
    /// Code syntax highlighting theme (`auto` or a built-in id).
    static let codeTheme = "riffet.code-theme"
    /// How much of the material shows through the sidebar and the content, in percent.
    static let sidebarTransparency = "riffet.sidebar-transparency"
    static let contentTransparency = "riffet.content-transparency"
    /// The settings window's selected section (`SettingsSection.rawValue`).
    static let settingsSection = "riffet.settings-section"
}

/// The settings window's panes, plus the panes they replaced.
///
/// The raw values are persisted in `riffet.settings-section`, used by `riffet://settings?section=`
/// and by the perf benchmark's report keys. Rename the display title, never the case. An earlier
/// pane's case stays so stored selections and links open the pane that took it over (`pane`).
/// `appearance` is the theme pane: the appearance pane it named was split into its group's pages.
enum SettingsSection: String, CaseIterable, Identifiable {
    case profile, general, assistant, workItems, appearance, window, sidebar, tabs, typography, terminal, appIcon, sessionView
    case input, shortcuts, notifications, files
    case agents, modelProviders, auxiliaryModels, quickChat
    case connection, shares, channels, server, storage, backup
    case diagnostics, about
    case cli, service, projectConfigs

    var id: String { rawValue }

    /// The pane that shows this section. Project configuration opens as a sheet over Agent.
    var pane: SettingsSection {
        switch self {
        case .cli, .projectConfigs: .agents
        case .service: .server
        default: self
        }
    }

    var title: String {
        switch pane {
        case .profile: String(localized: "个人资料")
        case .appearance: String(localized: "主题")
        case .window: String(localized: "界面")
        case .sidebar: String(localized: "侧栏")
        case .tabs: String(localized: "标签页")
        case .typography: String(localized: "排版")
        case .terminal: String(localized: "终端")
        case .appIcon: String(localized: "图标")
        case .sessionView: String(localized: "会话")
        case .input: String(localized: "输入")
        case .shortcuts: String(localized: "快捷键")
        case .notifications: String(localized: "通知")
        case .files: String(localized: "文件与编辑器")
        case .agents: String(localized: "Agent")
        case .modelProviders: String(localized: "模型提供商")
        case .auxiliaryModels: String(localized: "辅助模型")
        case .quickChat: String(localized: "快速对话")
        case .assistant: String(localized: "团队")
        case .workItems: String(localized: "任务看板")
        case .connection: String(localized: "连接与设备")
        case .shares: String(localized: "会话分享")
        case .channels: String(localized: "机器人")
        case .server: String(localized: "服务管理")
        case .storage: String(localized: "存储空间")
        case .backup: String(localized: "备份与恢复")
        case .diagnostics: String(localized: "诊断")
        case .about: String(localized: "关于 Riffet")
        default: String(localized: "通用设置")
        }
    }

    var symbol: String {
        switch pane {
        case .profile: "person.crop.circle"
        case .appearance: "paintpalette"
        case .window: "macwindow"
        case .sidebar: "sidebar.left"
        case .tabs: "rectangle.split.3x1"
        case .typography: "textformat.size"
        case .terminal: "terminal"
        case .appIcon: "app.badge"
        case .sessionView: "bubble.left"
        case .input: "character.cursor.ibeam"
        case .shortcuts: "command"
        case .notifications: "bell"
        case .files: "folder"
        case .agents: "sparkles"
        case .modelProviders: "network"
        case .auxiliaryModels: "wand.and.stars"
        case .quickChat: "bubble.left.and.bubble.right"
        case .assistant: "person.crop.square"
        case .workItems: "checklist"
        case .connection: "laptopcomputer.and.iphone"
        case .shares: "square.and.arrow.up"
        case .channels: "paperplane"
        case .server: "server.rack"
        case .storage: "internaldrive"
        case .backup: "externaldrive"
        case .diagnostics: "stethoscope"
        case .about: "info.circle"
        default: "gearshape"
        }
    }

    var group: SettingsGroup {
        switch pane {
        case .appearance, .window, .sidebar, .tabs, .typography, .terminal, .appIcon, .sessionView: .appearance
        case .input, .shortcuts, .notifications, .files: .behavior
        case .assistant, .workItems, .quickChat, .channels: .features
        case .agents, .modelProviders, .auxiliaryModels: .models
        case .connection, .shares: .access
        case .server, .storage, .backup: .serverGroup
        case .diagnostics, .about: .support
        default: .general
        }
    }

    /// What the pane holds, for the command palette and the sidebar's tooltip.
    var summary: String {
        switch pane {
        case .profile: String(localized: "名称与头像")
        case .appearance: String(localized: "明暗、配色主题与自定义主题")
        case .window: String(localized: "材质与透明度")
        case .sidebar: String(localized: "固定的页面与顺序")
        case .tabs: String(localized: "标签栏与打开方式")
        case .typography: String(localized: "文字大小、间距与阅读宽度")
        case .terminal: String(localized: "终端字号与边距")
        case .appIcon: String(localized: "Dock 中的应用图标与权限图标")
        case .sessionView: String(localized: "处理中、回复脚注与输入框的可选项")
        case .input: String(localized: "发送键与运行中发送的消息")
        case .shortcuts: String(localized: "全局快捷键与应用内快捷键")
        case .notifications: String(localized: "系统通知与网页端提醒")
        case .files: String(localized: "编辑器、无项目会话的目录与文件访问")
        case .agents: String(localized: "默认 Agent、审批与启动设置")
        case .modelProviders: String(localized: "连接、模型与额度")
        case .auxiliaryModels: String(localized: "会话标题与交接摘要")
        case .quickChat: String(localized: "默认模型与归档")
        case .assistant: String(localized: "能力包与委托")
        case .workItems: String(localized: "新会话和任务的默认 Agent")
        case .connection: String(localized: "服务器与已配对设备")
        case .shares: String(localized: "已发布的分享链接")
        case .channels: String(localized: "飞书机器人与可用账号")
        case .server: String(localized: "状态、数据目录与资源回收")
        case .storage: String(localized: "各部分占用与数据库整理")
        case .backup: String(localized: "备份位置与恢复")
        case .diagnostics: String(localized: "诊断信息与性能监测")
        case .about: String(localized: "版本与更新")
        default: String(localized: "语言、启动与审批")
        }
    }

    /// Extra search terms, separated by spaces. The sidebar matches title, summary and these words.
    var keywords: String {
        switch pane {
        case .profile: String(localized: "个人 资料 名称 昵称 头像 profile name avatar", comment: "Search terms, space-separated")
        case .appearance: String(localized: "外观 主题 颜色 配色 暗色 浅色 明暗 appearance theme", comment: "Search terms, space-separated")
        case .window: String(localized: "外观 窗口 材质 透明 玻璃 磨砂 侧栏 window material", comment: "Search terms, space-separated")
        case .sidebar: String(localized: "侧栏 导航 页面 固定 更多 sidebar pin navigation", comment: "Search terms, space-separated")
        case .tabs: String(localized: "标签 标签栏 会话 快捷键 tab tabs shortcut", comment: "Search terms, space-separated")
        case .typography: String(localized: "外观 文字 字号 字体 间距 宽度 预览 font", comment: "Search terms, space-separated")
        case .terminal: String(localized: "外观 终端 字体 字号 字重 边距 光标 右键 滚动 滚轮 terminal font scroll", comment: "Search terms, space-separated")
        case .appIcon: String(localized: "外观 图标 dock icon", comment: "Search terms, space-separated")
        case .sessionView: String(localized: "外观 会话 计时 速度 时间 脚注 稍后发送 权限 上下文 全屏 session timer speed footer", comment: "Search terms, space-separated")
        case .input: String(localized: "回车 enter 发送 排队 引导 steer queue 键盘", comment: "Search terms, space-separated")
        case .shortcuts: String(localized: "快捷 热键 快捷键 键盘 hotkey shortcut command", comment: "Search terms, space-separated")
        case .notifications: String(localized: "通知 提醒 权限 notification", comment: "Search terms, space-separated")
        case .files: String(localized: "编辑器 文件 路径 editor 读取", comment: "Search terms, space-separated")
        case .agents: String(localized: "Agent 审批 启动 CLI 项目配置 rules skills commands", comment: "Search terms, space-separated")
        case .modelProviders: String(localized: "模型 提供商 网关 API Key 额度 provider gateway quota", comment: "Search terms, space-separated")
        case .auxiliaryModels: String(localized: "标题 交接 摘要 模型 title handoff summary model", comment: "Search terms, space-separated")
        case .quickChat: String(localized: "快速会话 归档 chat quick archive retention", comment: "Search terms, space-separated")
        case .assistant: String(localized: "团队 助理 能力包 委托 team assistant capability pack delegation", comment: "Search terms, space-separated")
        case .workItems: String(localized: "任务 看板 新会话 默认 agent 模型 task board work item", comment: "Search terms, space-separated")
        case .connection: String(localized: "服务器 设备 配对 配对码 二维码 地址 remote", comment: "Search terms, space-separated")
        case .shares: String(localized: "分享 链接 发布 取消分享 share publish link", comment: "Search terms, space-separated")
        case .channels: String(localized: "机器人 飞书 lark 卡片 绑定 群聊 话题 bot feishu channel", comment: "Search terms, space-separated")
        case .server: String(localized: "守护进程 启动 重启 日志 doctor 托管 daemon 回收 监控 cpu 内存 进程", comment: "Search terms, space-separated")
        case .storage: String(localized: "存储 空间 磁盘 占用 数据库 整理 清理 storage disk database compact", comment: "Search terms, space-separated")
        case .backup: String(localized: "备份 恢复 backup restore", comment: "Search terms, space-separated")
        case .diagnostics: String(localized: "诊断 导出 性能 帧率 基准 diagnostics performance", comment: "Search terms, space-separated")
        case .about: String(localized: "版本 更新 关于 version update", comment: "Search terms, space-separated")
        default: String(localized: "语言 language 菜单栏 登录 启动 后台 touch id 审批", comment: "Search terms, space-separated")
        }
    }

    /// Where most of the pane's settings live, stated once at the end of the pane
    /// (`SettingsScopeFooter`). A section stored elsewhere carries its own badge. `nil` for panes
    /// about this Mac's app and service.
    var scope: SettingsScope? {
        switch pane {
        case .general, .appearance, .window, .tabs, .typography, .terminal, .appIcon, .shortcuts, .notifications, .connection: .mac
        case .profile, .sidebar, .sessionView, .input, .files, .agents, .modelProviders, .auxiliaryModels, .quickChat, .assistant, .workItems, .shares, .channels: .server
        default: nil
        }
    }

    /// The sidebar and command palette walk these, in order.
    @MainActor static var navigable: [SettingsSection] {
        all
    }

    private static let all: [SettingsSection] = [
        .profile, .general,
        .appearance, .window, .sidebar, .tabs, .typography, .terminal, .appIcon, .sessionView,
        .input, .shortcuts, .notifications, .files,
        .assistant, .workItems, .quickChat, .channels,
        .agents, .modelProviders, .auxiliaryModels,
        .connection, .shares,
        .server, .storage, .backup,
        .diagnostics, .about,
    ]
}

/// The sidebar's groups. 通用设置 stands alone at the top, untitled; the others are titled.
enum SettingsGroup: String, CaseIterable, Identifiable {
    case general, appearance, behavior, features, models, access, serverGroup, support

    var id: String { rawValue }

    var title: String? {
        switch self {
        case .general: nil
        case .appearance: String(localized: "外观")
        case .behavior: String(localized: "行为")
        case .features: String(localized: "功能")
        case .models: String(localized: "模型")
        case .access: String(localized: "settings.group.connections")
        case .serverGroup: String(localized: "服务器")
        case .support: String(localized: "支持")
        }
    }

    @MainActor var sections: [SettingsSection] {
        SettingsSection.navigable.filter { $0.group == self }
    }
}

/// The display preferences as observable values, so changing one re-renders what reads it.
enum TerminalCursorShape: String, CaseIterable {
    case block
    case underline
    case bar
}

enum TerminalBellMode: String, CaseIterable {
    case none
    case visual
    case sound
}

enum TerminalOsc52Policy: String {
    case ask, allow, deny
}

enum TerminalFontWeight: String, CaseIterable {
    case regular
    case medium
    case semibold

    var nsWeight: NSFont.Weight {
        switch self {
        case .regular: .regular
        case .medium: .medium
        case .semibold: .semibold
        }
    }

    /// `NSFontManager` weight index (5 = regular, 6 = medium, 8 = semibold).
    var managerWeight: Int {
        switch self {
        case .regular: 5
        case .medium: 6
        case .semibold: 8
        }
    }
}

enum TerminalRightClickBehavior: String, CaseIterable {
    case menu
    case copyPaste
}

@MainActor
@Observable
final class DisplayPreferences {
    static let shared = DisplayPreferences()
    static let defaultTerminalFontSize: Double = 12.5
    static let terminalFontSizeRange: ClosedRange<Double> = 10...24
    static let defaultTerminalHorizontalPadding: Double = 24
    static let defaultTerminalVerticalPadding: Double = 16
    static let defaultTerminalScrollSensitivity: Double = 1.0
    static let terminalScrollSensitivityRange: ClosedRange<Double> = 0.5...3.0

    var appearance: String { didSet { save(PreferenceKey.appearance, appearance); applyAppearance() } }
    var textScale: Double { didSet { save(PreferenceKey.textScale, textScale) } }
    var density: Double { didSet { save(PreferenceKey.density, density) } }
    var terminalFontFamily: String { didSet { save(PreferenceKey.terminalFontFamily, terminalFontFamily) } }
    var terminalFontSize: Double { didSet { save(PreferenceKey.terminalFontSize, terminalFontSize) } }
    var terminalFontWeight: TerminalFontWeight { didSet { save(PreferenceKey.terminalFontWeight, terminalFontWeight.rawValue) } }
    var terminalHorizontalPadding: Double { didSet { save(PreferenceKey.terminalHorizontalPadding, terminalHorizontalPadding) } }
    var terminalVerticalPadding: Double { didSet { save(PreferenceKey.terminalVerticalPadding, terminalVerticalPadding) } }
    var terminalCursorStyle: TerminalCursorShape { didSet { save(PreferenceKey.terminalCursorStyle, terminalCursorStyle.rawValue) } }
    var terminalCursorBlink: Bool { didSet { save(PreferenceKey.terminalCursorBlink, terminalCursorBlink) } }
    var terminalOptionAsMeta: Bool { didSet { save(PreferenceKey.terminalOptionAsMeta, terminalOptionAsMeta) } }
    var terminalCopyOnSelect: Bool { didSet { save(PreferenceKey.terminalCopyOnSelect, terminalCopyOnSelect) } }
    var terminalOsc52Policy: TerminalOsc52Policy { didSet { save(PreferenceKey.terminalOsc52Policy, terminalOsc52Policy.rawValue) } }
    var terminalRightClick: TerminalRightClickBehavior { didSet { save(PreferenceKey.terminalRightClick, terminalRightClick.rawValue) } }
    var terminalScrollOnInput: Bool { didSet { save(PreferenceKey.terminalScrollOnInput, terminalScrollOnInput) } }
    var terminalScrollOnOutput: Bool { didSet { save(PreferenceKey.terminalScrollOnOutput, terminalScrollOnOutput) } }
    var terminalScrollSensitivity: Double { didSet { save(PreferenceKey.terminalScrollSensitivity, terminalScrollSensitivity) } }
    var terminalBell: TerminalBellMode { didSet { save(PreferenceKey.terminalBell, terminalBell.rawValue) } }
    var contentWidth: Double { didSet { save(PreferenceKey.contentWidth, contentWidth) } }
    /// The reading column until the reader drags or sets it; 640 is the narrowest it goes.
    static let defaultContentWidth: Double = 760
    var chapterNavigation: Bool { didSet { save(PreferenceKey.chapterNavigation, chapterNavigation) } }
    var sessionOverview: Bool { didSet { save(PreferenceKey.sessionOverview, sessionOverview) } }
    var railDots: Bool { didSet { save(PreferenceKey.railDots, railDots) } }
    var appIcon: String { didSet { save(PreferenceKey.appIcon, appIcon); applyIcon() } }
    var permissionIconStyle: PermissionIconStyle { didSet { save(PreferenceKey.permissionIconStyle, permissionIconStyle.rawValue) } }
    var windowMaterial: WindowMaterial { didSet { save(PreferenceKey.windowMaterial, windowMaterial.rawValue) } }
    var codeTheme: String { didSet { save(PreferenceKey.codeTheme, codeTheme) } }
    /// The workbench's sizes, faces and icons.
    var style: StyleSpec { .riffet }
    /// 0–100, for the sidebar and the content each.
    var sidebarTransparency: Double { didSet { save(PreferenceKey.sidebarTransparency, sidebarTransparency) } }
    var contentTransparency: Double { didSet { save(PreferenceKey.contentTransparency, contentTransparency) } }
    /// The system's 降低透明度, which overrides the material.
    private(set) var reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency

    /// The material on screen: the stored one unless the system asks for no transparency.
    var material: WindowMaterial { reduceTransparency ? .solid : windowMaterial }
    /// Alpha of the palette's sidebar and content colours over the material.
    var sidebarTint: Double { material == .solid ? 1 : 1 - sidebarTransparency / 100 }
    var contentTint: Double { material == .solid ? 1 : 1 - contentTransparency / 100 }

    private init() {
        let defaults = UserDefaults.standard
        appearance = defaults.string(forKey: PreferenceKey.appearance) ?? "system"
        textScale = defaults.object(forKey: PreferenceKey.textScale) as? Double ?? 1.0
        density = defaults.object(forKey: PreferenceKey.density) as? Double ?? 1.0
        terminalFontFamily = defaults.string(forKey: PreferenceKey.terminalFontFamily) ?? ""
        terminalFontSize = Self.terminalPadding(
            defaults.object(forKey: PreferenceKey.terminalFontSize),
            defaultValue: Self.defaultTerminalFontSize, in: Self.terminalFontSizeRange
        )
        terminalFontWeight = defaults.string(forKey: PreferenceKey.terminalFontWeight)
            .flatMap(TerminalFontWeight.init(rawValue:)) ?? .regular
        terminalHorizontalPadding = Self.terminalPadding(
            defaults.object(forKey: PreferenceKey.terminalHorizontalPadding),
            defaultValue: Self.defaultTerminalHorizontalPadding, in: 0...48
        )
        terminalVerticalPadding = Self.terminalPadding(
            defaults.object(forKey: PreferenceKey.terminalVerticalPadding),
            defaultValue: Self.defaultTerminalVerticalPadding, in: 0...32
        )
        terminalCursorStyle = defaults.string(forKey: PreferenceKey.terminalCursorStyle)
            .flatMap(TerminalCursorShape.init(rawValue:)) ?? .block
        terminalCursorBlink = defaults.object(forKey: PreferenceKey.terminalCursorBlink) as? Bool ?? true
        terminalOptionAsMeta = defaults.object(forKey: PreferenceKey.terminalOptionAsMeta) as? Bool ?? true
        terminalCopyOnSelect = defaults.object(forKey: PreferenceKey.terminalCopyOnSelect) as? Bool ?? false
        terminalOsc52Policy = defaults.string(forKey: PreferenceKey.terminalOsc52Policy)
            .flatMap(TerminalOsc52Policy.init(rawValue:)) ?? .ask
        terminalRightClick = defaults.string(forKey: PreferenceKey.terminalRightClick)
            .flatMap(TerminalRightClickBehavior.init(rawValue:)) ?? .menu
        terminalScrollOnInput = defaults.object(forKey: PreferenceKey.terminalScrollOnInput) as? Bool ?? true
        terminalScrollOnOutput = defaults.object(forKey: PreferenceKey.terminalScrollOnOutput) as? Bool ?? false
        terminalScrollSensitivity = Self.terminalPadding(
            defaults.object(forKey: PreferenceKey.terminalScrollSensitivity),
            defaultValue: Self.defaultTerminalScrollSensitivity, in: Self.terminalScrollSensitivityRange
        )
        terminalBell = defaults.string(forKey: PreferenceKey.terminalBell)
            .flatMap(TerminalBellMode.init(rawValue:)) ?? .sound
        contentWidth = defaults.object(forKey: PreferenceKey.contentWidth) as? Double ?? DisplayPreferences.defaultContentWidth
        chapterNavigation = defaults.object(forKey: PreferenceKey.chapterNavigation) as? Bool ?? true
        sessionOverview = defaults.object(forKey: PreferenceKey.sessionOverview) as? Bool ?? true
        railDots = defaults.object(forKey: PreferenceKey.railDots) as? Bool ?? false
        appIcon = defaults.string(forKey: PreferenceKey.appIcon) ?? AppIconVariant.defaultId
        permissionIconStyle = defaults.string(forKey: PreferenceKey.permissionIconStyle)
            .flatMap(PermissionIconStyle.init(rawValue:)) ?? .shield
        windowMaterial = defaults.string(forKey: PreferenceKey.windowMaterial)
            .flatMap(WindowMaterial.init(rawValue:))
            .flatMap { WindowMaterial.available.contains($0) ? $0 : nil } ?? .defaultValue
        let storedCodeTheme = defaults.string(forKey: PreferenceKey.codeTheme)
        codeTheme = storedCodeTheme.flatMap { id in
            RiffetCodeThemeCatalog.all.contains(where: { $0.id == id }) || ThemeLibraryRules.isValidID(id) ? id : nil
        } ?? "auto"
        sidebarTransparency = defaults.object(forKey: PreferenceKey.sidebarTransparency) as? Double ?? 25
        contentTransparency = defaults.object(forKey: PreferenceKey.contentTransparency) as? Double ?? 0
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated {
                DisplayPreferences.shared.reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
            }
        }
    }

    private func save(_ key: String, _ value: Any) {
        UserDefaults.standard.set(value, forKey: key)
    }

    private static func terminalPadding(_ stored: Any?, defaultValue: Double, in range: ClosedRange<Double>) -> Double {
        guard let number = stored as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite else { return defaultValue }
        let value = number.doubleValue
        return min(max(value, range.lowerBound), range.upperBound)
    }

    func applyAppearance() {
        switch appearance {
        case "light": NSApp.appearance = NSAppearance(named: .aqua)
        case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
        default: NSApp.appearance = nil
        }
    }

    /// Only the running app's icon changes: once it quits, the Dock shows the bundle's icon again.
    func applyIcon() {
        NSApp.applicationIconImage = AppIconVariant.named(appIcon).image
    }
}

/// A font size on the shared ladder, scaled by the reader's text size preference.
@MainActor
func S(_ size: CGFloat) -> CGFloat { ladderTextSize(size) * DisplayPreferences.shared.textScale }

/// Separate `UserDefaults` suite for runtime state written during normal use (drafts, session tabs,
/// last open session, project visits, prompt references, recent files, mention/tool memory).
/// Keeping these off `UserDefaults.standard` prevents every write from invalidating every
/// `@AppStorage` view across the app (`WorkbenchView`, `CustomSidebar`, `ConversationView`, etc.).
/// Existing keys stored in `UserDefaults.standard` are migrated transparently on first read.
enum AppStateDefaults {
    static let suiteName = "io.github.riffable.mac.state"
    private static let store: UserDefaults = UserDefaults(suiteName: suiteName) ?? .standard

    static func string(forKey key: String) -> String? {
        if let value = store.string(forKey: key) { return value }
        guard let legacy = UserDefaults.standard.string(forKey: key) else { return nil }
        store.set(legacy, forKey: key)
        UserDefaults.standard.removeObject(forKey: key)
        return legacy
    }

    /// Reads without migrating or removing a legacy `UserDefaults.standard` entry.
    static func peekString(forKey key: String) -> String? {
        store.string(forKey: key) ?? UserDefaults.standard.string(forKey: key)
    }

    static func data(forKey key: String) -> Data? {
        if let value = store.data(forKey: key) { return value }
        guard let legacy = UserDefaults.standard.data(forKey: key) else { return nil }
        store.set(legacy, forKey: key)
        UserDefaults.standard.removeObject(forKey: key)
        return legacy
    }

    /// Reads without migrating or removing a legacy `UserDefaults.standard` entry.
    static func peekData(forKey key: String) -> Data? {
        store.data(forKey: key) ?? UserDefaults.standard.data(forKey: key)
    }

    static func dictionary(forKey key: String) -> [String: Any]? {
        if let value = store.dictionary(forKey: key) { return value }
        guard let legacy = UserDefaults.standard.dictionary(forKey: key) else { return nil }
        store.set(legacy, forKey: key)
        UserDefaults.standard.removeObject(forKey: key)
        return legacy
    }

    static func stringArray(forKey key: String) -> [String]? {
        if let value = store.stringArray(forKey: key) { return value }
        guard let legacy = UserDefaults.standard.stringArray(forKey: key) else { return nil }
        store.set(legacy, forKey: key)
        UserDefaults.standard.removeObject(forKey: key)
        return legacy
    }

    static func set(_ value: Any?, forKey key: String) {
        if let value {
            store.set(value, forKey: key)
        } else {
            removeObject(forKey: key)
        }
    }

    static func removeObject(forKey key: String) {
        store.removeObject(forKey: key)
        if UserDefaults.standard.object(forKey: key) != nil {
            UserDefaults.standard.removeObject(forKey: key)
        }
    }
}
