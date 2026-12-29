import CryptoKit
import SwiftUI
import UIKit
import WebKit
import RiffetKit

/// Bridges shared `PluginPageDocument.swift` (`bootstrap(theme: PluginBridgeTheme)`) directly to KMP's `RiffetKit.PluginBridgeTheme`.
typealias PluginBridgeTheme = RiffetKit.PluginBridgeTheme

/// Compiled WebKit content rules blocking every network scheme unless the plugin holds `network` (`https:` only).
@MainActor
enum PluginContentRules {
    private static var closedTask: Task<WKContentRuleList, Error>?
    private static var httpsTask: Task<WKContentRuleList, Error>?

    static func list(network: Bool) async throws -> WKContentRuleList {
        if let existing = network ? httpsTask : closedTask { return try await existing.value }
        let schemes = (network ? ["^http://"] : ["^https?://", "^ftps?://"]) + ["^wss?://"]
        let rules = schemes.map { ["trigger": ["url-filter": $0], "action": ["type": "block"]] as [String: Any] }
        let json = String(decoding: try JSONSerialization.data(withJSONObject: rules), as: UTF8.self)
        let task = Task { @MainActor () -> WKContentRuleList in
            guard let store = WKContentRuleListStore.default() else {
                throw PluginPageFailure(String(localized: "无法加载插件页", bundle: .riffet))
            }
            let identifier = network ? "io.github.riffable.plugin.network-https" : "io.github.riffable.plugin.network-closed"
            guard let list = try await store.compileContentRuleList(forIdentifier: identifier, encodedContentRuleList: json) else {
                throw PluginPageFailure(String(localized: "无法加载插件页", bundle: .riffet))
            }
            return list
        }
        if network { httpsTask = task } else { closedTask = task }
        do { return try await task.value } catch {
            if network { httpsTask = nil } else { closedTask = nil }
            throw error
        }
    }
}

/// SHA-256 verified disk cache (`Caches/plugin-web/`, LRU 32 files) matching Android `PluginWebView.android.kt`.
enum PluginEntryCache {
    private static let maxFiles = 32

    private static var directory: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent("plugin-web", isDirectory: true)
    }

    static func load(server: PluginServer, plugin: PluginDescriptor, view: ViewDeclaration) async throws -> Data {
        guard let entry = plugin.webEntry else {
            throw PluginPageFailure(String(localized: "插件未提供页面脚本", bundle: .riffet))
        }
        // Activate view first (best-effort) so lazy server backends & SSE hooks wake even on a cache hit.
        try await server.activateWebView(pluginId: plugin.id, viewId: view.id)

        let cacheURL = cacheFileURL(pluginID: plugin.id, integrity: entry.integrity)
        if let cacheURL, let cached = try? Data(contentsOf: cacheURL) {
            if (try? PluginEntry.verify(cached, integrity: entry.integrity)) != nil {
                try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: cacheURL.path)
                return cached
            }
            try? FileManager.default.removeItem(at: cacheURL)
        }

        let bytes = try await server.readWebEntry(pluginId: plugin.id, path: entry.path, versionKey: entry.integrity ?? plugin.version)
        let data = dataFromByteArray(bytes: bytes) as Data
        if data.count > PluginEntry.maxBytes {
            throw PluginPageFailure(String(localized: "插件页面脚本过大", bundle: .riffet))
        }
        try PluginEntry.verify(data, integrity: entry.integrity)
        if let cacheURL { save(data, to: cacheURL) }
        return data
    }

    private static func cacheFileURL(pluginID: String, integrity: String?) -> URL? {
        guard let integrity, integrity.hasPrefix("sha256-"), let dir = directory else { return nil }
        let safePlugin = String(pluginID.unicodeScalars.map { scalar -> Character in
            let v = scalar.value
            let ok = (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x5a) || (v >= 0x61 && v <= 0x7a) || v == 0x2e || v == 0x5f || v == 0x2d
            return ok ? Character(scalar) : "_"
        })
        let digest = SHA256.hash(data: Data(integrity.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
        return dir.appendingPathComponent("\(safePlugin)_\(digest).js")
    }

    private static func save(_ data: Data, to target: URL) {
        let fm = FileManager.default
        let dir = target.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let tmp = dir.appendingPathComponent("\(target.lastPathComponent).\(UUID().uuidString).tmp")
        do {
            try data.write(to: tmp, options: .atomic)
            _ = try? fm.removeItem(at: target)
            try fm.moveItem(at: tmp, to: target)
            prune(dir)
        } catch {
            try? fm.removeItem(at: tmp)
        }
    }

    private static func prune(_ dir: URL) {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey], options: .skipsHiddenFiles) else { return }
        let jsFiles = files.filter { $0.pathExtension == "js" }
        guard jsFiles.count > maxFiles else { return }
        let sorted = jsFiles.sorted { a, b in
            let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return da < db
        }
        for file in sorted.prefix(jsFiles.count - maxFiles) { try? fm.removeItem(at: file) }
    }
}

/// Projects all 53 semantic `Palette` roles plus layout radii and safe-area insets into CSS custom properties
/// matching Android's `toPluginBridgeTheme`.
enum PluginWebThemeBuilder {
    static func theme(palette: Palette, dark: Bool, safeBottom: CGFloat) -> PluginBridgeTheme {
        let half = dark ? palette.values.dark : palette.values.light
        func css(_ rgba: RiffetRGBA) -> String {
            let r = Int((rgba.red * 255).rounded().clamped(to: 0...255))
            let g = Int((rgba.green * 255).rounded().clamped(to: 0...255))
            let b = Int((rgba.blue * 255).rounded().clamped(to: 0...255))
            if rgba.alpha >= 0.999 {
                return String(format: "#%02x%02x%02x", r, g, b)
            }
            let a = (rgba.alpha * 1000).rounded() / 1000
            return "rgba(\(r),\(g),\(b),\(a))"
        }
        let vars: [String: String] = [
            "--bg": css(half.bg),
            "--bg-sidebar": css(half.bgSidebar),
            "--bg-subtle": css(half.bgSubtle),
            "--bg-muted": css(half.bgMuted),
            "--bg-elevated": css(half.bgElevated),
            "--bg-popover": css(half.bgPopover),
            "--bg-hover": css(half.bgHover),
            "--bg-active": css(half.bgActive),
            "--bg-bubble": css(half.bgBubble),
            "--fg": css(half.fg),
            "--fg-2": css(half.fg2),
            "--fg-3": css(half.fg3),
            "--fg-4": css(half.fg4),
            "--line": css(half.line),
            "--line-soft": css(half.lineSoft),
            "--line-strong": css(half.lineStrong),
            "--primary": css(half.primary),
            "--primary-hover": css(half.primaryHover),
            "--primary-fg": css(half.primaryFg),
            "--accent": css(half.accent),
            "--accent-hover": css(half.accentHover),
            "--accent-soft": css(half.accentSoft),
            "--accent-fg": css(half.accentFg),
            "--success": css(half.success),
            "--success-soft": css(half.successSoft),
            "--warning": css(half.warning),
            "--warning-soft": css(half.warningSoft),
            "--danger": css(half.danger),
            "--danger-soft": css(half.dangerSoft),
            "--danger-fg": css(half.dangerFg),
            "--diff-add": css(half.diffAdd),
            "--diff-add-gutter": css(half.diffAddGutter),
            "--diff-add-marker": css(half.diffAddMarker),
            "--diff-add-strong": css(half.diffAddStrong),
            "--diff-del": css(half.diffDel),
            "--diff-del-gutter": css(half.diffDelGutter),
            "--diff-del-marker": css(half.diffDelMarker),
            "--diff-del-strong": css(half.diffDelStrong),
            "--toast": css(half.toast),
            "--toast-success": css(half.toastSuccess),
            "--toast-danger": css(half.toastDanger),
            "--agent-cursor": css(half.agentCursor),
            "--agent-codex": css(half.agentCodex),
            "--agent-claude": css(half.agentClaude),
            "--agent-dsh": css(half.agentDsh),
            "--chart-1": css(half.chart1),
            "--chart-2": css(half.chart2),
            "--chart-3": css(half.chart3),
            "--chart-4": css(half.chart4),
            "--chart-5": css(half.chart5),
            "--chart-6": css(half.chart6),
            "--chart-7": css(half.chart7),
            "--chart-8": css(half.chart8),
            "--text-scale": "1",
            "--riffet-radius-control": "\(Int(RiffetMetrics.controlRadius.rounded()))px",
            "--riffet-radius-container": "\(Int(RiffetMetrics.groupRadius.rounded()))px",
            "--riffet-radius-card": "\(Int(RiffetMetrics.groupRadius.rounded()))px",
            "--riffet-safe-bottom": "\(Int(max(0, safeBottom).rounded()))px",
        ]
        return PluginBridgeTheme(scheme: dark ? "dark" : "light", vars: vars)
    }
}

private extension Comparable {
    func clamped(to range: ClosedRange<Self>) -> Self {
        min(max(self, range.lowerBound), range.upperBound)
    }
}

/// Hosts one isolated iOS plugin `WKWebView` backed by KMP's `PluginBridgeDispatcher` via `PluginServer.bridgeSession`.
@MainActor
final class IOSPluginWebSession: NSObject, WKNavigationDelegate, WKScriptMessageHandler, UIGestureRecognizerDelegate {
    private static let handlerName = "riffetBridge"
    private static let world = WKContentWorld.world(name: "io.github.riffable.plugin-bridge")
    private static let interactionWindow: TimeInterval = 10
    private static let maxEvictionRecoveries = 2

    let webView: WKWebView
    var onLoadingChanged: ((Bool) -> Void)?
    var onFailure: ((String) -> Void)?
    var onNotify: ((String, String) -> Void)?
    var onOpenExternal: ((String) -> Void)?

    private let server: PluginServer
    private let plugin: PluginDescriptor
    private let view: ViewDeclaration
    private let scheme: PluginSchemeHandler
    private let viewport: String
    private var currentContext: PluginBridgeContext
    private var currentTheme: PluginBridgeTheme
    private var bridge: PluginBridgeSession?
    private var channel = 0
    private var allowedLoad = false
    private var finished = false
    private var closed = false
    private var lastTouchAt: Date = .distantPast
    private var evictionRecoveries = 0
    private var pendingRecovery = false

    init(
        server: PluginServer,
        plugin: PluginDescriptor,
        view: ViewDeclaration,
        rules: WKContentRuleList,
        viewport: String,
        context: PluginBridgeContext,
        theme: PluginBridgeTheme,
        background: UIColor
    ) {
        self.server = server
        self.plugin = plugin
        self.view = view
        self.viewport = viewport
        self.currentContext = context
        self.currentTheme = theme

        let network = (plugin.capabilities ?? []).contains("network")
        var themeBox: (() -> PluginBridgeTheme)?
        var localeBox: (() -> String)?
        scheme = PluginSchemeHandler(pluginId: plugin.id) {
            let data = try await PluginEntryCache.load(server: server, plugin: plugin, view: view)
            let controls: String?
            if view.usesControls {
                guard let resource = Bundle.main.url(forResource: "controls.generated", withExtension: "html") else {
                    throw PluginPageFailure(String(localized: "无法加载插件页", bundle: .riffet))
                }
                controls = try await Task.detached { try String(contentsOf: resource, encoding: .utf8) }.value
            } else {
                controls = nil
            }
            let resolvedTheme = themeBox?() ?? theme
            let resolvedLocale = localeBox?() ?? context.locale
            let html = PluginPageDocument.bootstrap(code: PluginEntry.code(data), network: network, theme: resolvedTheme, locale: resolvedLocale, controls: controls)
            return PluginSchemeHandler.Page(html: html, policy: PluginPageDocument.policy(network: network))
        }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        configuration.userContentController.add(rules)
        configuration.userContentController.addUserScript(WKUserScript(source: Self.shim, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: Self.world))
        configuration.setURLSchemeHandler(scheme, forURLScheme: PluginPageDocument.scheme)

        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.allowsLinkPreview = false
        webView.isOpaque = true
        webView.backgroundColor = background
        webView.scrollView.backgroundColor = background

        super.init()
        themeBox = { [weak self] in self?.currentTheme ?? theme }
        localeBox = { [weak self] in self?.currentContext.locale ?? context.locale }

        configuration.userContentController.add(self, contentWorld: Self.world, name: Self.handlerName)
        webView.navigationDelegate = self

        let touchTracker = UILongPressGestureRecognizer(target: self, action: #selector(handleTouch(_:)))
        touchTracker.minimumPressDuration = 0
        touchTracker.cancelsTouchesInView = false
        touchTracker.delaysTouchesBegan = false
        touchTracker.delegate = self
        webView.addGestureRecognizer(touchTracker)
    }

    func start() {
        guard !closed else { return }
        guard let url = PluginPageDocument.url(pluginId: plugin.id) else {
            fail(String(localized: "无法加载插件页", bundle: .riffet))
            return
        }
        allowedLoad = false
        finished = false
        reportLoading(true)
        webView.load(URLRequest(url: url))
    }

    private func reportLoading(_ value: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.closed else { return }
            self.onLoadingChanged?(value)
        }
    }

    func update(context: PluginBridgeContext, theme: PluginBridgeTheme, background: UIColor) {
        guard !closed else { return }
        webView.backgroundColor = background
        webView.scrollView.backgroundColor = background
        if currentContext != context {
            currentContext = context
            bridge?.pushContext(context: context)
        }
        if currentTheme != theme {
            currentTheme = theme
            bridge?.pushTheme(theme: theme)
        }
        if pendingRecovery && context.visible {
            pendingRecovery = false
            recoverAfterEviction()
        }
    }

    func close() {
        guard !closed else { return }
        closed = true
        bridge?.close()
        bridge = nil
        scheme.cancelAll()
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: Self.handlerName, contentWorld: Self.world)
        controller.removeAllUserScripts()
        controller.removeAllContentRuleLists()
        webView.navigationDelegate = nil
        webView.stopLoading()
    }

    // MARK: - Touch Tracking

    @objc private func handleTouch(_ recognizer: UIGestureRecognizer) {
        if recognizer.state == .began || recognizer.state == .ended {
            lastTouchAt = Date()
        }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }

    // MARK: - Bridge

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard !closed, message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
              PluginPageDocument.isPage(url, pluginId: plugin.id), let text = message.body as? String else { return }
        if let opened = Self.channelNumber(text) {
            openChannel(opened)
        } else {
            bridge?.onMessage(raw: text)
        }
    }

    private func openChannel(_ number: Int) {
        guard bridge == nil else { return }
        channel = number
        bridge = server.bridgeSession(
            plugin: plugin,
            view: view,
            baseStyleVersion: Int32(PluginPageDocument.baseStyleVersion),
            viewport: viewport,
            pointer: "coarse",
            contextProvider: { [weak self] in self?.currentContext ?? PluginBridgeContext(serviceId: "", instanceId: "", visible: false, locale: "en", projectId: nil, sessionId: nil, path: nil) },
            themeProvider: { [weak self] in self?.currentTheme ?? PluginBridgeTheme(scheme: "light", vars: [:]) },
            activeProvider: { [weak self] in
                guard let self else { return KotlinBoolean(bool: false) }
                let ok = self.currentContext.visible && Date().timeIntervalSince(self.lastTouchAt) <= Self.interactionWindow
                return KotlinBoolean(bool: ok)
            },
            onNotify: { [weak self] tone, text in
                Task { @MainActor in self?.onNotify?(tone, text) }
            },
            onOpenExternal: { [weak self] url in
                Task { @MainActor in self?.onOpenExternal?(url) }
            },
            send: { [weak self] payload in
                Task { @MainActor in self?.deliver(payload, channel: number) }
            }
        )
    }

    private func deliver(_ text: String, channel number: Int) {
        guard !closed, channel == number else { return }
        webView.evaluateJavaScript("window.__riffetDeliver(\(number),\(PluginPageDocument.literal(text)))", in: nil, in: Self.world) { _ in }
    }

    private static func channelNumber(_ text: String) -> Int? {
        guard text.utf8.count < 32, text.hasPrefix("{\"ready\":"), text.hasSuffix("}") else { return nil }
        return Int(text.dropFirst(9).dropLast())
    }

    // MARK: - Navigation

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if !allowedLoad, navigationAction.targetFrame?.isMainFrame == true, let url = navigationAction.request.url,
           PluginPageDocument.isPage(url, pluginId: plugin.id) {
            allowedLoad = true
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finished = true
        reportLoading(false)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loadFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadFailed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !closed else { return }
        bridge?.close()
        bridge = nil
        channel = 0
        if evictionRecoveries < Self.maxEvictionRecoveries {
            evictionRecoveries += 1
            if currentContext.visible {
                recoverAfterEviction()
            } else {
                pendingRecovery = true
            }
        } else {
            fail(String(localized: "插件页面进程已中断", bundle: .riffet))
        }
    }

    private func recoverAfterEviction() {
        bridge?.close()
        bridge = nil
        channel = 0
        start()
    }

    private func loadFailed(_ error: Error) {
        let nsError = error as NSError
        if finished || (nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled) || (nsError.domain == "WebKitErrorDomain" && nsError.code == 102) {
            return
        }
        fail(error.localizedDescription)
    }

    private func fail(_ message: String) {
        guard !closed else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.closed else { return }
            self.onLoadingChanged?(false)
            self.onFailure?(message)
        }
    }

    private static let shim = """
    (function () {
      var post = function (text) { window.webkit.messageHandlers.riffetBridge.postMessage(text); };
      var port = null, generation = 0;
      window.__riffetDeliver = function (channel, text) {
        if (port !== null && channel === generation) port.postMessage(JSON.parse(text));
      };
      window.addEventListener('message', function (event) {
        var data = event.data;
        if (event.source !== window || data === null || typeof data !== 'object' || data.type !== 'riffet-plugin:ready' || data.version !== 1) return;
        if (port !== null) return;
        var channel = new MessageChannel();
        var mine = channel.port1;
        port = mine;
        generation += 1;
        mine.onmessage = function (message) {
          var text;
          try { text = JSON.stringify(message.data); } catch (error) { text = undefined; }
          if (typeof text === 'string') post(text);
          else if (message.data && typeof message.data.id === 'number') mine.postMessage({ id: message.data.id, error: { code: 'invalid_request', message: 'The request is not plain data' } });
        };
        post('{"ready":' + generation + '}');
        window.postMessage({ type: 'riffet-plugin:init', version: 1 }, '*', [channel.port2]);
      });
    })();
    """
}

struct IOSPluginWebHost: UIViewRepresentable {
    let server: PluginServer
    let plugin: PluginDescriptor
    let view: ViewDeclaration
    let rules: WKContentRuleList
    let viewport: String
    let bridgeContext: PluginBridgeContext
    let theme: PluginBridgeTheme
    let background: UIColor
    let onLoadingChanged: (Bool) -> Void
    let onFailure: (String) -> Void
    let onNotify: (String, String) -> Void
    let onOpenExternal: (String) -> Void

    func makeCoordinator() -> IOSPluginWebSession {
        IOSPluginWebSession(
            server: server,
            plugin: plugin,
            view: view,
            rules: rules,
            viewport: viewport,
            context: bridgeContext,
            theme: theme,
            background: background
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let session = context.coordinator
        session.onLoadingChanged = onLoadingChanged
        session.onFailure = onFailure
        session.onNotify = onNotify
        session.onOpenExternal = onOpenExternal
        session.start()
        return session.webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        let session = context.coordinator
        session.onLoadingChanged = onLoadingChanged
        session.onFailure = onFailure
        session.onNotify = onNotify
        session.onOpenExternal = onOpenExternal
        session.update(context: bridgeContext, theme: theme, background: background)
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: IOSPluginWebSession) {
        coordinator.close()
    }
}
