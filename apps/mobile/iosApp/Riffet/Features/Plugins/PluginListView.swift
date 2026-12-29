import SwiftUI
import UIKit
import WebKit
import RiffetKit

// The shared directory chooses an action for this visit. Settings can also manage inactive plugins on the web.
extension PluginDescriptor {
    var shownTitle: String { localizedText(title, fallback: name.isEmpty ? id : name) }
    var shownDescription: String? {
        let text = localizedText(description_, fallback: "")
        return text.isEmpty ? nil : text
    }
    var agentIDs: [String] { declared?.agentBackends?.map(\.id) ?? [] }
}

struct PluginListView: View {
    let workbench: Workbench
    var settings = false
    @State private var query = ""
    @Environment(\.palette) private var palette
    private var plugins: PluginState { workbench.plugins }
    private var needle: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var shown: [PluginDescriptor] {
        plugins.directory.plugins.filter {
            needle.isEmpty || "\($0.shownTitle) \($0.shownDescription ?? "")".localizedCaseInsensitiveContains(needle)
        }
    }

    var body: some View {
        let all = shown
        // By where each plugin shows up (plugins.md §13); the ones that are off last, in the same order.
        let placed = all.map { (plugin: $0, group: $0.placement) }
        let on = Dictionary(grouping: placed.filter { $0.plugin.enabled }, by: \.group).mapValues { $0.map(\.plugin) }
        let off = PluginGroup.allCases.flatMap { group in placed.filter { !$0.plugin.enabled && $0.group == group }.map(\.plugin) }
        RiffetList {
            if let error = plugins.directory.error, plugins.directory.loaded || !plugins.directory.loading {
                RiffetNotice.section(.error, error.isEmpty ? String(localized: "无法读取插件", bundle: .riffet) : error,
                                     actionTitle: String(localized: "重试", bundle: .riffet)) { plugins.server?.plugins.refresh() }
            }
            ForEach(PluginGroup.allCases.filter { on[$0] != nil }, id: \.self) { group in
                Section { ForEach(on[group] ?? [], id: \.id) { row($0) } } header: { RiffetSectionTitle(Self.title(group)) }
            }
            if !off.isEmpty {
                Section { ForEach(off, id: \.id) { row($0) } } header: { RiffetSectionTitle(String(localized: "已停用", bundle: .riffet)) }
            }
        }
        .overlay {
            if !plugins.directory.loaded && plugins.directory.error == nil { ProgressView() }
            else if plugins.directory.loaded && plugins.directory.plugins.isEmpty {
                ContentUnavailableView(String(localized: "没有插件", bundle: .riffet), systemImage: "puzzlepiece")
            } else if all.isEmpty && !needle.isEmpty { ContentUnavailableView.search(text: needle) }
        }
        .navigationTitle(String(localized: "插件中心", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .riffetSearchable(text: $query, prompt: String(localized: "搜索插件", bundle: .riffet))
        .refreshable { plugins.server?.plugins.refresh() }
        .task { plugins.server?.plugins.ensureLoaded() }
    }

    private static func title(_ group: PluginGroup) -> String {
        switch group {
        case .agents: String(localized: "Agent", bundle: .riffet)
        case .models: String(localized: "模型提供商", bundle: .riffet)
        case .pages: String(localized: "页面", bundle: .riffet)
        case .panels: String(localized: "侧边面板", bundle: .riffet)
        case .sessions: String(localized: "会话", bundle: .riffet)
        case .share: String(localized: "分享", bundle: .riffet)
        case .bots: String(localized: "机器人", bundle: .riffet)
        case .appearance: String(localized: "外观", bundle: .riffet)
        case .background: String(localized: "后台", bundle: .riffet)
        }
    }

    @ViewBuilder private func row(_ plugin: PluginDescriptor) -> some View {
        let entry = plugins.server?.phoneEntry(plugin: plugin, allowManagement: settings, mail: false, web: true)
        let label = PluginRowLabel(plugin: plugin)
        Group {
            if let entry, entry.kind == .external, let raw = entry.url, let url = URL(string: raw) {
                Link(destination: url) {
                    HStack {
                        label
                        Image(systemName: "arrow.up.right").riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                }
                .accessibilityHint(String(localized: "在网页中打开", bundle: .riffet))
            } else if let entry, entry.kind == .avatars {
                NavigationLink { OwnerProfileView(workbench: workbench, avatarPluginID: plugin.id) } label: { label }
            } else if let entry, entry.kind == .web, let view = entry.view {
                NavigationLink { PluginWebScreen(workbench: workbench, plugin: plugin, view: view) } label: { label }
            } else if let entry, entry.kind == .page, let view = entry.view {
                NavigationLink { PluginPageScreen(workbench: workbench, plugin: plugin, root: view.renderer?.root, mainView: view) } label: { label }
            } else if entry?.kind == .settings {
                NavigationLink { PluginPageScreen(workbench: workbench, plugin: plugin) } label: { label }
            } else {
                label
            }
        }
        .accessibilityIdentifier("plugin.\(plugin.id)")
    }
}

/// A plugin's row: its mark, name and one line of what it is; the state only when it is not the usual one.
struct PluginRowLabel: View {
    let plugin: PluginDescriptor
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            // A plugin that is off fades its mark and name (plugins.md §13).
            SettingsGlyphTile { PluginGlyph(plugin: plugin, name: plugin.shownTitle, size: 18) }.opacity(plugin.enabled ? 1 : 0.5)
            VStack(alignment: .leading, spacing: 2) {
                Text(plugin.shownTitle).riffetFont(.body).foregroundStyle(plugin.enabled ? palette.fg : palette.fg3).lineLimit(1)
                if plugin.webMenuOnly {
                    Text(String(localized: "命令需在电脑上使用", bundle: .riffet))
                        .riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(2)
                } else if let description = plugin.shownDescription {
                    Text(description).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let state = PluginStateWord(plugin) {
                Text(state.text).riffetFont(.caption).foregroundStyle(state.color(palette)).lineLimit(1)
            }
        }
    }
}

/// The word a plugin's row ends with: only a state that needs a look.
struct PluginStateWord {
    enum Tone { case warning, danger, quiet }
    let text: String
    let tone: Tone
    init?(_ plugin: PluginDescriptor) {
        guard plugin.enabled else { return nil }
        switch plugin.status?.state {
        case "setup": text = String(localized: "待配置", bundle: .riffet); tone = .quiet
        case "attention": text = String(localized: "需要处理", bundle: .riffet); tone = .warning
        case "unavailable": text = String(localized: "不可用", bundle: .riffet); tone = .danger
        default: return nil
        }
    }
    func color(_ palette: Palette) -> Color {
        switch tone {
        case .warning: palette.warning
        case .danger: palette.danger
        case .quiet: palette.fg3
        }
    }
}

/// A plugin's mark, as the web's `PluginMark`: its package `icon.svg` (full-colour image, skipped when rejected),
/// else its Agent's logo when it is in the Agent group, else the icon of the view that places it, else its name's
/// first letter, so a group never repeats one glyph down its rows (foundations §12.5).
struct PluginGlyph: View {
    let plugin: PluginDescriptor?
    let name: String
    var size: CGFloat = 18
    var serverID: String = ""
    @Environment(\.pluginState) private var plugins
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale

    /// The view locations that put a plugin in each group, for the view whose icon stands for it.
    private static let groupLocations: [PluginGroup: Set<String>] = [
        .pages: ["main", "navigation"], .panels: ["sidebar", "panel", "file"], .sessions: ["session-view"],
    ]

    private var hasPackageIcon: Bool { plugin?.icon?.svg != nil && plugin?.rejected == false }
    private var packageImage: UIImage? {
        guard hasPackageIcon, let plugin else { return nil }
        return plugins?.pluginIcon(plugin, serverID: serverID)
    }
    private var group: PluginGroup? { plugin?.placement }
    private var agent: String? { group == .agents ? plugin?.agentIDs.first : nil }
    private var view: ViewDeclaration? {
        guard let group, let locations = Self.groupLocations[group] else { return nil }
        return plugin?.declared?.views?.first { $0.locations.contains(where: locations.contains) }
    }
    private var taskKey: String { "\(serverID)|\(plugin?.id ?? "")|\(plugin?.version ?? "")|\(view?.id ?? "")|\(hasPackageIcon)" }

    var body: some View {
        mark.task(id: taskKey) {
            if hasPackageIcon, let plugin {
                await plugins?.loadPluginIcon(plugin, serverID: serverID, scale: displayScale)
            }
            if packageImage == nil, let view, view.icon?.svg != nil {
                await plugins?.loadViewIcon(view.id)
            }
        }
    }

    @ViewBuilder private var mark: some View {
        if let packageImage {
            Image(uiImage: packageImage)
                .resizable()
                .aspectRatio(contentMode: .fit)
                .frame(width: size, height: size)
        } else if let agent {
            AgentGlyph(agent: agent, size: size, color: palette.fg2)
        } else if let view, let icon = plugins?.viewIcon(view.id) {
            IconPathsView(icon: icon, size: size, color: palette.fg2)
        } else if let view, let symbol = view.icon?.sfSymbol {
            Image(systemName: symbol)
                .font(.system(size: size * 0.8)) // design-rules: allow symbol sized to the tile like the drawn marks
                .foregroundStyle(palette.fg2)
                .frame(width: size, height: size)
        } else {
            Text(verbatim: name.trimmingCharacters(in: .whitespaces).first.map { String($0).localizedUppercase } ?? "?")
                .riffetFont(size > 18 ? .headline : .label, weight: .medium)
                .foregroundStyle(palette.fg2)
                .frame(width: size, height: size)
        }
    }
}

/// Renders full-colour plugin package SVGs into cached transparent `UIImage`s via one shared off-screen `WKWebView`.
/// The SVG loads inside an `<img>` data URL (isolated image mode, so nothing inside the SVG executes) while the CSP
/// blocks all external network loads and only allows the inline host bridge script that reports load completion.
@MainActor
final class PluginIconImages: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private static let shared = PluginIconImages()
    private static let handlerName = "riffetPluginIcon"
    private static let renderPoints: CGFloat = 32
    private static let timeout: Duration = .seconds(10)
    private static let idleDelay: Duration = .seconds(60)
    private static let cache: NSCache<NSString, UIImage> = CacheRegistry.cache("plugins.packageIcons", count: Int(BudgetsKt.PLUGIN_VIEW_ICON_BUDGET_ENTRIES))

    private struct Job {
        let key: String
        let data: Data
        let scale: CGFloat
        let points: CGFloat
    }

    private var waiting: [String: [UUID: CheckedContinuation<UIImage?, Never>]] = [:]
    private var queue: [Job] = []
    private var current: Job?
    private var generation = 0
    private var web: WKWebView?
    private var deadline: Task<Void, Never>?
    private var idleRelease: Task<Void, Never>?

    static func clearCache() { cache.removeAllObjects() }

    static func image(key: String, data: Data, scale: CGFloat, points: CGFloat = renderPoints) async -> UIImage? {
        guard !data.isEmpty, data.count <= Int(BudgetsKt.PLUGIN_PACKAGE_BUDGET_ICON_BYTES) else { return nil }
        let cacheKey = "\(key)|\(Int(points.rounded(.up)))|\(Int(scale.rounded(.up)))"
        if let cached = cache.object(forKey: cacheKey as NSString) { return cached }
        return await shared.render(key: cacheKey, data: data, scale: max(1, min(scale, 4)), points: max(16, min(points, 320)))
    }

    private func render(key: String, data: Data, scale: CGFloat, points: CGFloat) async -> UIImage? {
        guard !Task.isCancelled else { return nil }
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let exists = waiting[key] != nil
                waiting[key, default: [:]][id] = continuation
                if !exists { queue.append(Job(key: key, data: data, scale: scale, points: points)) }
                pump()
            }
        } onCancel: {
            Task { @MainActor in self.cancel(key: key, id: id) }
        }
    }

    private func cancel(key: String, id: UUID) {
        guard let continuation = waiting[key]?.removeValue(forKey: id) else { return }
        continuation.resume(returning: nil)
        guard waiting[key]?.isEmpty == true else { return }
        waiting.removeValue(forKey: key)
        if current?.key == key { finish(nil) } else { queue.removeAll { $0.key == key } }
    }

    private func pump() {
        guard current == nil, !queue.isEmpty else { return }
        let job = queue.removeFirst()
        idleRelease?.cancel(); idleRelease = nil
        current = job
        generation += 1
        let token = generation
        deadline = Task { [weak self] in
            try? await Task.sleep(for: Self.timeout)
            guard !Task.isCancelled, let self, self.generation == token, self.current != nil else { return }
            self.finish(nil)
        }
        let view = ensureWebView()
        let box = job.points
        view.frame = CGRect(x: 0, y: 0, width: box, height: box)
        let b64 = job.data.base64EncodedString()
        let html = """
        <!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:\(Int(box))px;height:\(Int(box))px}img{display:block;width:\(Int(box))px;height:\(Int(box))px;object-fit:contain}</style></head><body><img id="i" src="data:image/svg+xml;base64,\(b64)"><script>var i=document.getElementById('i'),send=function(ok){webkit.messageHandlers.\(Self.handlerName).postMessage([\(token),ok?1:0]);};if(i.complete){send(i.naturalWidth>0);}else{i.onload=function(){send(true);};i.onerror=function(){send(false);};}</script></body></html>
        """
        view.loadHTMLString(html, baseURL: nil)
    }

    private func ensureWebView() -> WKWebView {
        if let web { return web }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(WeakHandler(self), name: Self.handlerName)
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false; view.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.navigationDelegate = self
        web = view
        return view
    }

    private final class WeakHandler: NSObject, WKScriptMessageHandler {
        weak var target: PluginIconImages?
        init(_ target: PluginIconImages) { self.target = target }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            target?.userContentController(controller, didReceive: message)
        }
    }

    nonisolated func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let values = message.body as? [Double], values.count == 2 else { return }
        Task { @MainActor in self.received(values) }
    }

    private func received(_ values: [Double]) {
        guard let job = current, Int(values[0]) == generation, let view = web else { return }
        guard values[1] == 1 else { finish(nil); return }
        let token = generation
        let box = Self.renderPoints
        let configuration = WKPDFConfiguration()
        configuration.rect = CGRect(x: 0, y: 0, width: box, height: box)
        configuration.allowTransparentBackground = true
        Task { [weak self, weak view] in
            guard let view else { return }
            let pdf = try? await view.pdf(configuration: configuration)
            guard let self, self.generation == token, self.current != nil else { return }
            guard let pdf else { self.finish(nil); return }
            let image = await Task.detached(priority: .userInitiated) { Self.rasterize(pdf, size: CGSize(width: box, height: box), scale: job.scale) }.value
            guard self.generation == token, self.current != nil else { return }
            if let image { Self.cache.setObject(image, forKey: job.key as NSString) }
            self.finish(image)
        }
    }

    nonisolated private static func rasterize(_ data: Data, size: CGSize, scale: CGFloat) -> UIImage? {
        guard let provider = CGDataProvider(data: data as CFData), let document = CGPDFDocument(provider), let page = document.page(at: 1) else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.opaque = false
        format.scale = scale
        return UIGraphicsImageRenderer(size: size, format: format).image { renderer in
            let context = renderer.cgContext
            context.translateBy(x: 0, y: size.height); context.scaleBy(x: 1, y: -1)
            context.concatenate(page.getDrawingTransform(.mediaBox, rect: CGRect(origin: .zero, size: size), rotate: 0, preserveAspectRatio: true))
            context.drawPDFPage(page)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.scheme == "about" ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { navigationFailed(error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { navigationFailed(error) }
    private func navigationFailed(_ error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled, current != nil else { return }
        finish(nil)
    }

    private func finish(_ image: UIImage?) {
        guard let job = current else { return }
        deadline?.cancel(); deadline = nil
        current = nil
        generation += 1
        web?.stopLoading()
        let callbacks = waiting.removeValue(forKey: job.key) ?? [:]
        for callback in callbacks.values { callback.resume(returning: image) }
        pump()
        if current == nil { scheduleRelease() }
    }

    private func scheduleRelease() {
        idleRelease?.cancel()
        idleRelease = Task { [weak self] in
            try? await Task.sleep(for: Self.idleDelay)
            guard !Task.isCancelled, let self, self.current == nil, self.queue.isEmpty, let view = self.web else { return }
            view.navigationDelegate = nil
            view.stopLoading()
            view.configuration.userContentController.removeScriptMessageHandler(forName: Self.handlerName)
            self.web = nil
            self.idleRelease = nil
        }
    }
}
