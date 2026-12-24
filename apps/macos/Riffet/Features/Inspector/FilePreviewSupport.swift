import AppKit
import QuickLookUI
import WebKit
import SwiftUI

/// Shared preview pages are isolated server documents. Only their initial native request receives
/// credentials; appearance travels as ordinary query parameters and participates in reload identity.
struct FilePreviewTheme {
    let scheme: String
    let color: String
    let background: String
    let line: String
    let accent: String

    init(palette: Palette, dark: Bool) {
        let values = dark ? palette.values.dark : palette.values.light
        scheme = dark ? "dark" : "light"
        color = values.fg.hex
        background = values.bg.hex
        line = values.lineStrong.hex
        accent = values.accent.hex
    }

    func url(_ raw: URL) -> URL? {
        guard var components = URLComponents(url: raw, resolvingAgainstBaseURL: false) else { return nil }
        let existing = components.queryItems ?? []
        components.queryItems = existing + [
            URLQueryItem(name: "render", value: "preview"),
            URLQueryItem(name: "scheme", value: scheme),
            URLQueryItem(name: "color", value: color),
            URLQueryItem(name: "background", value: background),
            URLQueryItem(name: "line", value: line),
            URLQueryItem(name: "accent", value: accent),
        ]
        let encoded = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        components.percentEncodedQuery = encoded
        return components.url
    }
}

/// The system fallback stays inside the same panel and reads a private local copy; no external app
/// is launched. The local copy belongs to this view and is removed when the preview closes.
struct SystemFilePreview: View {
    let url: URL
    let name: String
    @State private var local: URL?
    @State private var failure: String?

    var body: some View {
        Group {
            if let local {
                QuickLookDocument(url: local)
            } else if let failure {
                ContentUnavailableView("无法预览", icon: "doc", description: Text(failure))
            } else {
                Spinner(size: .regular)
            }
        }
        .task(id: url) {
            if let local {
                try? FileManager.default.removeItem(at: local.deletingLastPathComponent())
                self.local = nil
            }
            failure = nil
            do {
                let file = try await ProjectDownloads.previewFile(url, name: name)
                if Task.isCancelled {
                    try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
                } else {
                    local = file
                }
            } catch {
                if !Task.isCancelled { failure = error.riffetMessage }
            }
        }
        .onDisappear {
            if let local {
                try? FileManager.default.removeItem(at: local.deletingLastPathComponent())
                self.local = nil
            }
        }
    }
}

private struct QuickLookDocument: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> QLPreviewView {
        let view = QLPreviewView(frame: .zero, style: .normal)!
        view.autostarts = false
        view.previewItem = url as NSURL
        return view
    }

    func updateNSView(_ view: QLPreviewView, context: Context) {
        if (view.previewItem as? NSURL) != url as NSURL { view.previewItem = url as NSURL }
    }

    static func dismantleNSView(_ view: QLPreviewView, coordinator: ()) { view.close() }
}

/// A shared rendered document, with Quick Look as the fallback if the server cannot render it.
struct RenderedFilePreview: View {
    let url: URL
    let rawURL: URL
    let name: String
    @State private var fallback = false

    var body: some View {
        Group {
            if fallback {
                SystemFilePreview(url: rawURL, name: name)
            } else {
                SandboxedPage(request: ProjectDownloads.authorized(url), navigation: .samePage,
                              onFailure: { _ in fallback = true }, onUnsupportedContent: { fallback = true })
            }
        }
        .onChange(of: url) { _, _ in fallback = false }
    }
}

@MainActor
enum AttachmentPreview {
    private static var sheet: NSWindow?

    static func present(id: String, name: String, projectId: String?) {
        guard sheet == nil, let parent = NSApp.keyWindow ?? NSApp.mainWindow,
              let url = ProjectDownloads.attachment(id: id, projectId: projectId)?.url else { return }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 650),
                              styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = name
        window.contentMinSize = NSSize(width: 480, height: 360)
        let close = { [weak parent, weak window] in if let window { parent?.endSheet(window) } }
        let root = AttachmentPreviewPage(id: id, name: name, projectId: projectId, url: url, close: close)
        window.contentViewController = NSHostingController(rootView: root)
        sheet = window
        parent.beginSheet(window) { _ in sheet = nil }
    }
}

private struct AttachmentPreviewPage: View {
    let id: String
    let name: String
    let projectId: String?
    let url: URL
    let close: () -> Void
    @State private var theme = ThemeStore.shared
    @Environment(\.colorScheme) private var colorScheme
    @State private var notice: String?
    private var palette: Palette { theme.palette }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button {
                    Task { notice = await ProjectDownloads.saveAttachment(id: id, name: name, projectId: projectId) }
                } label: { Image(icon: "arrow.down.circle") }
                    .tip("下载")
                Button(action: close) { Image(icon: "xmark") }
                    .tip("关闭")
            }
            .buttonStyle(IconButtonStyle())
            .padding(.horizontal, Space.sm)
            .frame(height: InspectorMetrics.headerHeight)
            if (name as NSString).pathExtension.lowercased() == "pdf" {
                SystemFilePreview(url: url, name: name)
            } else if let rendered = FilePreviewTheme(palette: palette, dark: colorScheme == .dark).url(url) {
                RenderedFilePreview(url: rendered, rawURL: url, name: name)
            }
            if let notice { Text(notice).font(.riffet(size: S(12))).foregroundStyle(palette.danger).padding(6) }
        }
        .background(palette.bg)
        .environment(\.palette, palette)
        .tint(palette.accent)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// An HTML file rendered as its own document: no shared storage, cookies or app bridge, so a
/// generated page's scripts cannot reach the workbench (the server also sends a sandbox CSP).
/// `samePage` is used by interactive visualizations to keep links and script navigation in the
/// document that was explicitly opened by the user.
struct SandboxedPage: NSViewRepresentable {
    let request: URLRequest
    var navigation: Navigation = .allow
    var onLoadingChange: ((Bool) -> Void)? = nil
    var onFailure: ((String) -> Void)? = nil
    var onUnsupportedContent: (() -> Void)? = nil

    enum Navigation: Equatable {
        case allow
        case samePage
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        _ = context.coordinator.configure(request: request, navigation: navigation, onLoadingChange: onLoadingChange, onFailure: onFailure, onUnsupportedContent: onUnsupportedContent)
        view.navigationDelegate = context.coordinator
        view.load(request)
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        if context.coordinator.configure(request: request, navigation: navigation, onLoadingChange: onLoadingChange, onFailure: onFailure, onUnsupportedContent: onUnsupportedContent) {
            view.load(request)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        private var initialURL: URL?
        private var navigation: Navigation = .allow
        private var initialRequestAllowed = false
        private var onLoadingChange: ((Bool) -> Void)?
        private var onFailure: ((String) -> Void)?
        private var onUnsupportedContent: (() -> Void)?

        @discardableResult
        func configure(request: URLRequest, navigation: Navigation, onLoadingChange: ((Bool) -> Void)?, onFailure: ((String) -> Void)?, onUnsupportedContent: (() -> Void)? = nil) -> Bool {
            let requestChanged = initialURL != request.url
            if requestChanged {
                initialURL = request.url
                initialRequestAllowed = false
            }
            self.navigation = navigation
            self.onLoadingChange = onLoadingChange
            self.onFailure = onFailure
            self.onUnsupportedContent = onUnsupportedContent
            return requestChanged
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard navigation == .samePage else { decisionHandler(.allow); return }
            if action.targetFrame?.isMainFrame == false,
               let target = action.request.url,
               ["about:blank", "about:srcdoc"].contains(target.absoluteString) {
                decisionHandler(.allow)
                return
            }
            guard action.targetFrame?.isMainFrame == true, let target = action.request.url, let initialURL else {
                decisionHandler(.cancel)
                return
            }
            if !initialRequestAllowed, Self.samePage(target, initialURL) {
                initialRequestAllowed = true
                decisionHandler(.allow)
            } else {
                decisionHandler(Self.samePage(target, initialURL) ? .allow : .cancel)
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if navigation == .samePage, response.isForMainFrame,
               let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
                onLoadingChange?(false)
                onFailure?(String(localized: "预览加载失败（HTTP \(http.statusCode)）"))
                decisionHandler(.cancel)
                return
            }
            if response.isForMainFrame, let onUnsupportedContent,
               !["text/html", "application/xhtml+xml"].contains(response.response.mimeType ?? "") {
                onUnsupportedContent()
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            onLoadingChange?(true)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            onLoadingChange?(false)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            // Never create a second web view, even for a link with target="_blank".
            nil
        }

        private func fail(_ error: Error) {
            if (error as NSError).code == NSURLErrorCancelled { return }
            onLoadingChange?(false)
            onFailure?(error.localizedDescription)
        }

        private static func samePage(_ lhs: URL, _ rhs: URL) -> Bool {
            func withoutFragment(_ url: URL) -> URL? {
                guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
                components.fragment = nil
                return components.url
            }
            return withoutFragment(lhs) == withoutFragment(rhs)
        }
    }
}
