import SwiftUI
import WebKit
import RiffetKit

/// A direct connection serves the file's folder as a site. The server redirects into `/api/file-sites/<token>/…`; the token in the path is the only credential, so
/// the bearer token never reaches the page. Mirrors `HtmlPagePreview.tsx`.
struct HtmlSitePreview: NSViewRepresentable {
    let projectId: String
    let file: FilePreview
    let serverId: String
    let reload: Int
    let failed: (String) -> Void
    let onPage: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        if !serverId.isEmpty {
            let report = LinkedReport(projectId: projectId, serverId: serverId, file: file)
            configuration.setURLSchemeHandler(report, forURLScheme: LinkedReport.scheme)
            context.coordinator.report = report
        }
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        context.coordinator.attach(view)
        context.coordinator.update(projectId: projectId, entry: file.path, version: file.hash_, reload: reload, failed: failed, onPage: onPage)
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        context.coordinator.update(projectId: projectId, entry: file.path, version: file.hash_, reload: reload, failed: failed, onPage: onPage)
    }

    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
        view.navigationDelegate = nil
        view.stopLoading()
        coordinator.report?.cancelAll()
    }

    /// `page` relative to the folder of `site`, as the mint's `page` parameter takes it.
    static func relative(_ page: String, site: String) -> String? {
        guard let cut = site.lastIndex(of: "/") else { return page }
        let folder = site[..<cut] + "/"
        return page.hasPrefix(folder) ? String(page.dropFirst(folder.count)) : nil
    }

    /// The project path of a page the web view reports, for a site minted from `entry`.
    static func pagePath(entry: String, url: URL) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let marker = components.percentEncodedPath.range(of: "/api/file-sites/") else { return nil }
        let rest = components.percentEncodedPath[marker.upperBound...]
        guard let slash = rest.firstIndex(of: "/") else { return nil }
        var segments: [String] = []
        for part in rest[rest.index(after: slash)...].split(separator: "/", omittingEmptySubsequences: false) {
            guard let decoded = part.removingPercentEncoding, !decoded.contains("/"), !decoded.contains("\\"),
                  decoded != "..", decoded != ".", !decoded.contains("\0") else { return nil }
            segments.append(decoded)
        }
        var relative = segments.joined(separator: "/")
        if relative.isEmpty || relative.hasSuffix("/") { relative += "index.html" }
        guard let cut = entry.lastIndex(of: "/") else { return relative }
        return "\(entry[..<cut])/\(relative)"
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        private weak var view: WKWebView?
        private var projectId = ""
        private var version = ""
        private var reload = 0
        private var requested: (projectId: String, entry: String)?
        private var onPage: (String) -> Void = { _ in }
        /// The file the current site was minted for; page paths resolve against its folder.
        private var minted = ""
        private var showing = ""
        /// The page last reopened because its token expired; a second expiry in a row stays on screen.
        private var renewed: String?
        private var mintURL: URL?
        fileprivate var report: LinkedReport?
        private var failed: (String) -> Void = { _ in }

        func attach(_ view: WKWebView) { self.view = view }

        func update(projectId: String, entry: String, version: String, reload: Int, failed: @escaping (String) -> Void, onPage: @escaping (String) -> Void) {
            self.failed = failed
            self.onPage = onPage
            let opened = requested.map { $0.projectId == projectId && $0.entry == entry } ?? false
            let edited = opened && self.version != version
            let refreshed = self.reload != reload
            self.version = version
            self.reload = reload
            if !opened || edited {
                requested = (projectId, entry)
                self.projectId = projectId
                minted = entry
                open(entry)
            } else if refreshed {
                open(showing)
            }
        }

        /// Opens `page` of the site rooted at the folder of `minted`, so a page reopened after a link keeps
        /// its `../` links and assets.
        private func open(_ page: String) {
            guard let view else { return }
            if let report {
                showing = page
                view.load(URLRequest(url: report.url))
                return
            }
            guard var components = ProjectDownloads.rawURL(projectId: projectId, path: minted).flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }) else { return failToOpen() }
            var items = components.queryItems ?? []
            items.append(URLQueryItem(name: "render", value: "site"))
            if page != minted, let relative = HtmlSitePreview.relative(page, site: minted) { items.append(URLQueryItem(name: "page", value: relative)) }
            components.queryItems = items
            components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            guard let url = components.url else { return failToOpen() }
            showing = page
            mintURL = url
            view.load(ProjectDownloads.authorized(url))
        }

        private static func isSitePath(_ url: URL) -> Bool { url.path.contains("/api/file-sites/") }

        private func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
            lhs.scheme?.lowercased() == rhs.scheme?.lowercased() && lhs.host?.lowercased() == rhs.host?.lowercased() && lhs.port == rhs.port
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let target = action.request.url else { decisionHandler(.cancel); return }
            if let report {
                if report.isDocument(target), action.targetFrame?.isMainFrame == true {
                    decisionHandler(.allow)
                } else {
                    decisionHandler(.cancel)
                    if action.navigationType == .linkActivated { report.showImage(target, in: webView) }
                }
                return
            }
            guard let frame = action.targetFrame else { decisionHandler(.cancel); return }
            if !frame.isMainFrame { decisionHandler(.allow); return }
            if let mintURL, target.path == mintURL.path, target.query?.contains("render=site") == true, sameOrigin(target, mintURL) {
                decisionHandler(.allow)
            } else if let mintURL, sameOrigin(target, mintURL), Self.isSitePath(target) {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            guard response.isForMainFrame, let http = response.response as? HTTPURLResponse, let url = http.url else {
                decisionHandler(.allow)
                return
            }
            let page = report?.isDocument(url) == true ? minted : HtmlSitePreview.pagePath(entry: minted, url: url)
            guard let page else {
                decisionHandler(.cancel)
                failed(String(localized: "预览加载失败（HTTP \(http.statusCode)）"))
                return
            }
            switch http.statusCode {
            case 401 where renewed != page && report == nil:
                renewed = page
                decisionHandler(.cancel)
                open(page)
            case 200:
                renewed = nil
                decisionHandler(.allow)
                if page != showing { showing = page }
                onPage(page)
            default:
                decisionHandler(.cancel)
                failed(String(localized: "预览加载失败（HTTP \(http.statusCode)）"))
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            handle(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            handle(error)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failToOpen() }

        private func handle(_ error: Error) {
            let error = error as NSError
            if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
            if error.domain == "WebKitErrorDomain" && error.code == 102 { return }
            failToOpen()
        }

        private func failToOpen() {
            Task { @MainActor [weak self] in self?.failed(String(localized: "预览加载失败，请重试")) }
        }
    }
}

/// Linked requests cannot forward the site redirect. Serve the selected document and its
/// relative images privately, without exposing either a file API or a device token to scripts.
@MainActor
final class LinkedReport: NSObject, WKURLSchemeHandler {
    static let scheme = "riffet-report"
    let url = URL(string: "\(LinkedReport.scheme)://preview/\(UUID().uuidString)/")!
    private let projectId: String
    private let serverId: String
    private let file: FilePreview
    private let api: RiffetApi?
    private var pending: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var openingImage: Task<Void, Never>?

    init(projectId: String, serverId: String, file: FilePreview) {
        self.projectId = projectId
        self.serverId = serverId
        self.file = file
        api = AppModel.shared.host.api
    }

    private var current: Bool {
        guard let api else { return false }
        return AppModel.shared.host.api === api && api.serverOf(objectId: projectId) == serverId
    }

    func isDocument(_ target: URL) -> Bool {
        target.absoluteString == url.absoluteString || target.absoluteString.hasPrefix(url.absoluteString + "#")
    }

    /// The random first path component makes a normalized ../ leave this document's scope.
    static func imagePath(_ target: URL, root: URL, entry: String) -> String? {
        guard !isFilePanelAbsolute(entry), target.absoluteString.hasPrefix(root.absoluteString),
              let components = URLComponents(url: target, resolvingAgainstBaseURL: false) else { return nil }
        let parts = components.percentEncodedPath.dropFirst(root.path(percentEncoded: true).count)
            .split(separator: "/", omittingEmptySubsequences: false)
        var path = (entry as NSString).deletingLastPathComponent
        for part in parts {
            guard let name = part.removingPercentEncoding, !name.isEmpty, !name.hasPrefix("."),
                  !name.contains("/"), !name.contains("\\"), !name.contains("\0"), !name.contains(":"),
                  !name.hasPrefix("~") else { return nil }
            path = path.isEmpty ? name : path + "/" + name
        }
        guard ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"].contains((path as NSString).pathExtension.lowercased()) else { return nil }
        return path
    }

    func showImage(_ target: URL, in view: WKWebView) {
        guard current, let path = Self.imagePath(target, root: url, entry: file.path) else { return }
        let source = TimelineImageSource.projectFile(projectId: projectId, path: path)
        openingImage?.cancel()
        openingImage = Task { [weak view] in
            guard let image = await ImageLoader.shared.image(for: source, projectId: projectId),
                  !Task.isCancelled, current, view?.window != nil else { return }
            ImageViewer.shared.show(image: image, source: source, projectId: projectId, label: path)
        }
    }

    func cancelAll() {
        openingImage?.cancel()
        for work in pending.values { work.cancel() }
        pending.removeAll()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        pending.removeValue(forKey: ObjectIdentifier(task))?.cancel()
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let target = task.request.url, task.request.httpMethod == "GET" else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        let id = ObjectIdentifier(task)
        pending[id] = Task {
            do {
                let (data, type) = try await resource(target)
                guard current else { throw URLError(.notConnectedToInternet) }
                let headers = [
                    "Content-Type": type, "Content-Length": String(data.count), "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; img-src riffet-report: data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
                ]
                guard let response = HTTPURLResponse(url: target, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
                    throw URLError(.cannotParseResponse)
                }
                guard pending.removeValue(forKey: id) != nil else { return }
                task.didReceive(response)
                task.didReceive(data)
                task.didFinish()
            } catch {
                guard pending.removeValue(forKey: id) != nil else { return }
                task.didFailWithError(error)
            }
        }
    }

    private func resource(_ target: URL) async throws -> (Data, String) {
        guard current else { throw URLError(.notConnectedToInternet) }
        if isDocument(target) {
            let html = file.truncated ? try await ProjectDownloads.text(projectId: projectId, path: file.path) : file.content
            return (Data(html.utf8), "text/html; charset=utf-8")
        }
        guard let path = Self.imagePath(target, root: url, entry: file.path),
              let address = ProjectDownloads.projectURL(projectId: projectId, resource: "file/image", query: ["path": path]) else {
            throw URLError(.fileDoesNotExist)
        }
        let (data, response) = try await URLSession.shared.data(for: ProjectDownloads.authorized(address))
        guard (response as? HTTPURLResponse)?.statusCode == 200, let type = response.mimeType,
              type.hasPrefix("image/"), type != "image/svg+xml" else { throw URLError(.badServerResponse) }
        return (data, type)
    }
}
