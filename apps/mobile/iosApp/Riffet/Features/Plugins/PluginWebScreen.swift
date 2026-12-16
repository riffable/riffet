import SwiftUI
import UIKit
import WebKit
import RiffetKit

/// Full-screen isolated L3 web code view for a responsive plugin (`layout == "responsive"`, `main` location),
/// matching Android's `PluginWebScreen` in `ui/plugins/PluginWebPage.kt`.
struct PluginWebScreen: View {
    let workbench: Workbench
    let plugin: PluginDescriptor
    let view: ViewDeclaration

    @State private var instanceID = UUID().uuidString
    @State private var compiledRules: (network: Bool, list: WKContentRuleList)?
    @State private var loading = true
    @State private var error: String?
    @State private var reloadToken = 0
    @State private var appeared = false
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    private var plugins: PluginState { workbench.plugins }
    private var livePlugin: PluginDescriptor? { plugins.directory.plugins.first { $0.id == plugin.id } }
    private var current: PluginDescriptor { livePlugin ?? plugin }
    private var currentView: ViewDeclaration? {
        current.declared?.views?.first { $0.id == view.id } ?? current.mainWebView
    }
    private var enabled: Bool { livePlugin?.enabled ?? (!plugins.directory.loaded && plugin.enabled) }
    private var networkAllowed: Bool { (current.capabilities ?? []).contains("network") }
    private var title: String {
        localizedText(currentView?.title ?? view.title, fallback: current.shownTitle)
    }

    private func hostFingerprint(server: PluginServer, viewport: String) -> String {
        let entry = current.webEntry
        let caps = (current.capabilities ?? []).sorted().joined(separator: ",")
        let cmds = (current.declared?.commands ?? []).map(\.id).sorted().joined(separator: ",")
        let requires = (currentView?.requires ?? []).sorted().joined(separator: ",")
        let queriesHash = current.declared?.queries?.description ?? ""
        return "\(ObjectIdentifier(server).hashValue)|\(current.id)|\(currentView?.id ?? view.id)|\(viewport)|\(entry?.path ?? "")|\(entry?.integrity ?? "")|\(current.version ?? "")|\(caps)|\(cmds)|\(requires)|\(queriesHash)|\(reloadToken)"
    }

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            let viewport = width < 600 ? "compact" : (width < 840 ? "medium" : "expanded")
            let dark = colorScheme == .dark
            let theme = PluginWebThemeBuilder.theme(palette: palette, dark: dark, safeBottom: proxy.safeAreaInsets.bottom)
            let rawServerID = plugins.server?.serverId ?? ""
            let context = PluginBridgeContext(
                serviceId: rawServerID.isEmpty ? "local" : rawServerID,
                instanceId: instanceID,
                visible: appeared && scenePhase == .active,
                locale: AppLocalization.shared.language,
                projectId: nil,
                sessionId: nil,
                path: nil
            )

            ZStack {
                palette.bg.ignoresSafeArea()

                if !enabled || currentView == nil || current.webEntry == nil || plugins.server == nil {
                    errorOverlay(error ?? String(localized: "无法加载插件页", bundle: .riffet))
                } else if let compiledRules, compiledRules.network == networkAllowed, let server = plugins.server, let activeView = currentView {
                    IOSPluginWebHost(
                        server: server,
                        plugin: current,
                        view: activeView,
                        rules: compiledRules.list,
                        viewport: viewport,
                        bridgeContext: context,
                        theme: theme,
                        background: palette.uiColor(\.bg),
                        onLoadingChanged: { loading = $0 },
                        onFailure: { error = $0 },
                        onNotify: { tone, text in
                            if tone == "error" { RiffetToastCenter.shared.error(text) }
                            else { RiffetToastCenter.shared.show(text) }
                        },
                        onOpenExternal: { raw in
                            guard let url = URL(string: raw) else { return }
                            openURL(url)
                        }
                    )
                    .id(hostFingerprint(server: server, viewport: viewport))
                    .ignoresSafeArea(edges: .bottom)

                    if let error {
                        errorOverlay(error)
                    } else if loading {
                        ProgressView()
                    }
                } else if let error {
                    errorOverlay(error)
                } else {
                    ProgressView()
                }
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                NavigationLink {
                    PluginPageScreen(workbench: workbench, plugin: current)
                } label: {
                    Image(systemName: "puzzlepiece")
                }
                .accessibilityLabel(String(localized: "管理插件", bundle: .riffet))
            }
        }
        .onAppear { appeared = true }
        .onDisappear { appeared = false }
        .task(id: "\(networkAllowed)-\(reloadToken)") {
            let allowNetwork = networkAllowed
            do {
                let list = try await PluginContentRules.list(network: allowNetwork)
                guard !Task.isCancelled else { return }
                compiledRules = (allowNetwork, list)
            } catch {
                guard !Task.isCancelled else { return }
                self.error = error.localizedDescription
                self.loading = false
            }
        }
    }

    private func errorOverlay(_ message: String) -> some View {
        VStack {
            RiffetNotice(
                kind: .error,
                message: message.isEmpty ? String(localized: "操作未完成", bundle: .riffet) : message,
                actionTitle: String(localized: "重试", bundle: .riffet),
                action: {
                    plugins.server?.plugins.refresh()
                    error = nil
                    loading = true
                    reloadToken &+= 1
                },
                boxed: true
            )
            .padding(RiffetMetrics.pageInset)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.bg)
    }
}
