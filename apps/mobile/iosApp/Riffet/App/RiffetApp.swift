import SwiftUI
import UIKit
import AppIntents
import RiffetKit

/// Static 0 Hz launch handoff matching the system launch screen while Keychain pairing restores (~30 ms).
/// Avoids mounting an animated `TimelineView`/`Canvas` before `RiffetRootView` takes over.
private struct LaunchSplash: View {
    @Environment(\.palette) private var palette

    var body: some View {
        palette.bg
            .ignoresSafeArea()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("正在恢复连接…")
    }
}

@main
struct RiffetApp: App {
    @UIApplicationDelegateAdaptor(RiffetAppDelegate.self) private var delegate
    @State private var model = AppModel.shared
    private var themeStore: ThemeStore { model.themeStore }
    @State private var localization = AppLocalization.shared
    @Environment(\.scenePhase) private var phase
    @AppStorage(ThemeStore.modeKey) private var appearance = "system"
    init() {
        RiffetNotifications.shared.install()
        // Keeps the installed server's clients on the current route when a channel changes it.
        RiffetAppProxyBridge.observeChanges()
        #if RIFFET_EXTENSIONS
        RiffetExtensions.register()
        #endif
        // TextKit initializes NSParagraphArbitrator on first NSLayoutManager use and posts an
        // NSUserDefaults notification from +initialize. On a background prose-layout queue that
        // notification reaches SwiftUI's update lock while the main thread waits for the ObjC
        // initialization lock. Warm it up on the main thread before any prose operation.
        do {
            let storage = NSTextStorage(string: " ")
            let manager = NSLayoutManager()
            storage.addLayoutManager(manager)
            let container = NSTextContainer(size: CGSize(width: 320, height: CGFloat.greatestFiniteMagnitude))
            manager.addTextContainer(container)
            manager.ensureLayout(for: container)
        }
    }
    var body: some Scene {
        WindowGroup {
            Group {
                if model.starting { LaunchSplash() }
                else if model.onboarding { OnboardingView(model: model) }
                else { RiffetRootView(workbench: model.workbench).id(model.workbench.map { ObjectIdentifier($0) }) }
            }
            .environment(model)
            .environment(themeStore)
            .environment(\.palette, themeStore.palette)
            .environment(\.locale, localization.locale)
            .preferredColorScheme(appearance == "system" ? nil : appearance == "dark" ? .dark : .light)
            .tint(themeStore.palette.accent)
            .modifier(TerminalLaunchAppearance(host: model.host, theme: themeStore.entry))
            .onAppear { applyChrome() }
            // Bars already on screen keep the appearance proxy they were
            // built with; re-applying on a theme change at least re-points
            // every bar created from then on (the dynamic colour itself is
            // identity-stable, so nothing else needs to move).
            .onChange(of: themeStore.themeId) { applyChrome() }
            .task { await model.start() }
            .onChange(of: phase, initial: true) { _, next in model.scene(next) }
            .onChange(of: RiffetNotifications.shared.openedSessionID) { _, _ in
                model.consumeNotification()
            }
            .onChange(of: RiffetNotifications.shared.openedApprovalKey) { _, _ in
                model.consumeNotification()
            }
            .onOpenURL { model.open($0) }
        }
        // A hardware keyboard's ⌘N, and the iPad menu bar; the app has one window, so this replaces New Window.
        .commands {
            WorkbenchCommands(model: model)
        }
    }

    /// Bar appearances for the whole app. On iOS 26 the bars are left to the
    /// system: Liquid Glass controls over the page, with the soft scroll edge
    /// fading content beneath them — any background set here would replace both.
    /// Earlier systems get a clear bar at the scroll edge and the default
    /// material once content scrolls under it, with no shadow line.
    private func restyle(_ view: UIView, navigation: UINavigationBarAppearance, tabs: UITabBarAppearance) {
        if let bar = view as? UINavigationBar {
            bar.standardAppearance = navigation; bar.scrollEdgeAppearance = navigation; bar.compactAppearance = navigation
        } else if let bar = view as? UITabBar {
            bar.standardAppearance = tabs; bar.scrollEdgeAppearance = tabs
        }
        for child in view.subviews { restyle(child, navigation: navigation, tabs: tabs) }
    }

    private func applyChrome() {
        if #available(iOS 26.0, *) { return }
        let navigation = UINavigationBarAppearance()
        navigation.configureWithDefaultBackground()
        navigation.shadowColor = .clear
        let edge = UINavigationBarAppearance()
        edge.configureWithTransparentBackground()
        UINavigationBar.appearance().standardAppearance = navigation
        UINavigationBar.appearance().scrollEdgeAppearance = edge
        UINavigationBar.appearance().compactAppearance = navigation
        let tabs = UITabBarAppearance()
        tabs.configureWithDefaultBackground()
        tabs.shadowColor = .clear
        UITabBar.appearance().standardAppearance = tabs
        UITabBar.appearance().scrollEdgeAppearance = tabs
        for window in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap(\.windows) {
            restyle(window, navigation: navigation, tabs: tabs)
        }
    }
}

struct PrepareRiffetTask: AppIntent {
    static var title: LocalizedStringResource = "准备 Riffet 任务"
    static var description = IntentDescription("在 Riffet 打开新任务编辑页，检查项目与 Agent 后发送。")
    static var openAppWhenRun = true
    @Parameter(title: "任务内容") var prompt: String
    @MainActor func perform() async throws -> some IntentResult {
        AppModel.shared.pendingPrompt = prompt
        return .result()
    }
}
/// The visible page offers only the actions it can currently perform.
extension FocusedValues {
    @Entry var workbenchSearch: (() -> Void)?
    @Entry var workbenchInspector: (() -> Void)?
    @Entry var workbenchSend: (() -> Void)?
    @Entry var workbenchInterrupt: (() -> Void)?
}

private struct WorkbenchCommands: Commands {
    let model: AppModel
    @FocusedValue(\.workbenchSearch) private var search
    @FocusedValue(\.workbenchInspector) private var inspector
    @FocusedValue(\.workbenchSend) private var send
    @FocusedValue(\.workbenchInterrupt) private var interrupt

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button(String(localized: "新会话", bundle: .riffet)) { model.pendingPrompt = "" }
                .keyboardShortcut(IOSShortcut.newSession).disabled(model.workbench == nil)
        }
        CommandMenu(String(localized: "会话", bundle: .riffet)) {
            Button(String(localized: "搜索", bundle: .riffet)) { search?() }
                .keyboardShortcut(IOSShortcut.search).disabled(search == nil)
            Button(String(localized: "详情", bundle: .riffet)) { inspector?() }
                .keyboardShortcut(IOSShortcut.toggleInspector).disabled(inspector == nil)
            Button(String(localized: "发送消息", bundle: .riffet)) { send?() }
                .keyboardShortcut(IOSShortcut.send).disabled(send == nil)
            Button(String(localized: "停止当前任务", bundle: .riffet)) { interrupt?() }
                .keyboardShortcut(IOSShortcut.interrupt).disabled(interrupt == nil)
        }
    }
}

struct RiffetShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: PrepareRiffetTask(), phrases: ["使用 \(.applicationName) 准备任务"], shortTitle: "新任务", systemImageName: "square.and.pencil") // i18n-ignore: App Shortcut phrases use a separate catalog
    }
}

private struct TerminalLaunchAppearance: ViewModifier {
    let host: IOSHost
    let theme: ThemeEntry
    @Environment(\.colorScheme) private var colorScheme
    func body(content: Content) -> some View {
        content.onChange(of: "\(theme.id)|\(colorScheme)", initial: true) { _, _ in
            let colors = colorScheme == .dark ? theme.values.dark : theme.values.light
            host.terminalAppearance = TerminalAppearance(foreground: String(colors.fg.hex.prefix(7)), background: String(colors.bg.hex.prefix(7)))
        }
    }
}
