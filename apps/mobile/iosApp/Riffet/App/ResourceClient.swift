import Foundation
import RiffetKit

/// Native previews use the same origin boundary as Ktor. A redirect never carries a device token to another host.
@MainActor
final class ResourceClient {
    let baseURL: URL
    private let host: IOSHost
    private let redirects = ResourceRedirectPolicy()
    private lazy var session = URLSession(configuration: .ephemeral, delegate: redirects, delegateQueue: nil)
    /// General attachment downloads. Transcript images have their own loading policy below.
    private lazy var attachmentSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = Self.attachmentCache
        configuration.requestCachePolicy = .returnCacheDataElseLoad
        return URLSession(configuration: configuration, delegate: redirects, delegateQueue: nil)
    }()
    private static let attachmentCache = URLCache(memoryCapacity: 0, diskCapacity: Int(BudgetsKt.IMAGE_CACHE_PHONE_DISK_BYTES),
        directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent("riffet-attachments", isDirectory: true))
    private lazy var mintSession = URLSession(configuration: .ephemeral, delegate: ResourceNoRedirect(), delegateQueue: nil)
    init(baseURL: URL, host: IOSHost) { self.baseURL = baseURL; self.host = host }

    func request(for url: URL) async throws -> URLRequest {
        guard ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.user == nil, url.password == nil else {
            throw ClientFailure(String(localized: "不支持这个资源地址", bundle: .riffet))
        }
        // A server whose certificate is pinned is reached over TLS, as the shared client reaches it.
        let sent = URL(string: TransportPinsKt.transportUrl(url: url.absoluteString)) ?? url
        var request = URLRequest(url: sent)
        request.timeoutInterval = 30
        if ServerAddress.sameOrigin(url, baseURL), let authorization = try await host.authorizationFor(url: url.absoluteString) {
            request.setValue(authorization, forHTTPHeaderField: "Authorization")
        }
        return request
    }
    func data(for url: URL) async throws -> Data {
        if url.scheme == "data", let comma = url.absoluteString.firstIndex(of: ","),
           let data = Data(base64Encoded: String(url.absoluteString[url.absoluteString.index(after: comma)...])) { return data }
        let immutable = Self.isImmutableResource(url, baseURL: baseURL)
        var request = try await request(for: url)
        if immutable { request.cachePolicy = .returnCacheDataElseLoad }
        let (body, response) = try await (immutable ? attachmentSession : session).data(for: request)
        do { try validate(response) } catch {
            // A failure is never replayed from disk: the next attempt asks the server again.
            if immutable { Self.attachmentCache.removeCachedResponse(for: request) }
            throw error
        }
        try validateSize(body)
        return body
    }

    /// Attachments, session blobs (`/api/sessions/:id/blobs/:hash`), and immutable snapshot media are content-addressed.
    private static func isImmutableResource(_ url: URL, baseURL: URL) -> Bool {
        guard ServerAddress.sameOrigin(url, baseURL) else { return false }
        let segments = url.path.split(separator: "/", omittingEmptySubsequences: true)
        guard segments.first == "api" else { return false }
        var tail = segments.dropFirst()
        if tail.first == "servers" {
            guard tail.count >= 3 else { return false }
            tail = tail.dropFirst(2)
        }
        let route = Array(tail)
        if url.query == nil {
            // /api/[servers/<id>/]attachments/<id>
            if route.count == 2 && route[0] == "attachments" && route[1] != "metadata" { return true }
            // /api/[servers/<id>/]sessions/<id>/blobs/<hash>
            if route.count == 4 && route[0] == "sessions" && route[2] == "blobs" && !route[3].isEmpty { return true }
            return false
        }
        // /api/[servers/<id>/]sessions/<id>/media?snapshot=<id>
        if route.count == 3 && route[0] == "sessions" && route[2] == "media",
           let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
           items.contains(where: { $0.name == "snapshot" && !($0.value ?? "").isEmpty }) {
            return true
        }
        return false
    }
    /// Transcript previews and viewer originals share a bounded, installation-scoped loader.
    /// They never consult the general download cache, which can survive a pairing change.
    let transcriptImages = ConversationImageLoader()
    private var transcriptSession: URLSession?
    private func transcriptTransport() -> URLSession {
        if let transcriptSession { return transcriptSession }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        let transport = URLSession(configuration: configuration, delegate: redirects, delegateQueue: nil)
        transcriptSession = transport
        return transport
    }

    func invalidateTranscriptImages(removed: [String]? = nil) {
        transcriptImages.invalidate(removed: removed)
        if removed == nil { transcriptSession?.invalidateAndCancel() }
    }

    func readTranscriptImage(_ url: URL) async throws -> (data: Data, expires: Date?) {
        let request = try await request(for: url)
        try Task.checkCancellation()
        let (body, response) = try await transcriptTransport().data(for: request)
        try validate(response)
        try validateSize(body)
        guard request.value(forHTTPHeaderField: "Authorization") != nil,
              let http = response as? HTTPURLResponse, http.url == request.url,
              http.statusCode == 200, http.value(forHTTPHeaderField: "Content-Range") == nil else { return (body, nil) }
        guard let control = http.value(forHTTPHeaderField: "Cache-Control") else {
            // Older servers omit Cache-Control on immutable UUID-addressed attachments.
            // Keep explicit no-store/no-cache authoritative and bound fallback reuse to this loader.
            return Self.imageRoute(url, baseURL: baseURL)?.immutable == true
                ? (body, Date().addingTimeInterval(3_600))
                : (body, nil)
        }
        // Only explicit freshness can grant reuse, for encoded and decoded bytes alike.
        var lifetime: Int?
        for field in control.lowercased().split(separator: ",") {
            let parts = field.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
            switch parts.first {
            case "no-store", "no-cache": return (body, nil)
            case "max-age":
                guard parts.count == 2, lifetime == nil, let seconds = Int(parts[1]), seconds > 0 else { return (body, nil) }
                lifetime = seconds
            default: break
            }
        }
        let age = max(0, Int(http.value(forHTTPHeaderField: "Age") ?? "") ?? 0)
        guard let lifetime, lifetime > age else { return (body, nil) }
        return (body, Date().addingTimeInterval(TimeInterval(lifetime - age)))
    }

    /// Only these first-party endpoints accept maxEdge. Preserve the routed peer and snapshot.
    static func imageRoute(_ url: URL, baseURL: URL) -> (original: URL, preview: URL, immutable: Bool)? {
        guard ServerAddress.sameOrigin(url, baseURL), url.user == nil, url.password == nil, url.fragment == nil,
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        let segments = url.path.split(separator: "/")
        guard segments.first == "api" else { return nil }
        var tail = segments.dropFirst()
        if tail.first == "servers" { tail = tail.dropFirst(2) }
        let route = Array(tail)
        var items = parts.queryItems ?? []
        items.removeAll { $0.name == "maxEdge" }
        let immutable: Bool
        if route.count == 2, route[0] == "attachments", UUID(uuidString: String(route[1])) != nil, items.isEmpty {
            immutable = true
        } else if route.count == 3, route[0] == "sessions", route[2] == "media",
                  items.count == 1, let source = items.first, let value = source.value, !value.isEmpty,
                  source.name == "snapshot" || source.name == "path" {
            // Driver references and file paths can be resized but are not content-addressed.
            immutable = source.name == "snapshot" && value.hasPrefix("blob:") &&
                value.utf8.count == 69 && value.dropFirst(5).allSatisfy(\.isHexDigit)
        } else if route.count == 4, route[0] == "projects", route[2] == "file", route[3] == "image",
                  items.count == 1, items[0].name == "path" {
            immutable = false
        } else { return nil }
        // URLComponents leaves literal plus signs intact, but the server decodes them as spaces.
        parts.queryItems = items.isEmpty ? nil : items
        let encoded = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        parts.percentEncodedQuery = encoded
        guard let original = parts.url else { return nil }
        parts.percentEncodedQuery = (encoded.map { $0 + "&" } ?? "") + "maxEdge=\(ConversationImageDecoder.displayEdge)"
        guard let preview = parts.url else { return nil }
        return (original, preview, immutable)
    }
    func file(for url: URL, name: String) async throws -> URL {
        let (temporary, response) = try await session.download(for: request(for: url))
        try validate(response)
        // A server path such as `/api/attachments/<id>` has no extension; the response's type supplies one.
        let name = (name as NSString).pathExtension.isEmpty ? response.suggestedFilename ?? name : name
        return try await Task.detached(priority: .userInitiated) {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("riffet-downloads/\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let leaf = (name as NSString).lastPathComponent
            let output = directory.appendingPathComponent(leaf.isEmpty || leaf == "." || leaf == ".." ? "download" : leaf)
            try FileManager.default.moveItem(at: temporary, to: output)
            return output
        }.value
    }
    /// The credential-free address of a project HTML page served as a site. The server answers the
    /// authorized request with a redirect whose path carries the only credential the page needs, so
    /// the device token never reaches the web view.
    /// `page`, relative to the folder of `path`, reopens another page of the same site rooted there.
    func siteURL(projectID: String, path: String, page: String? = nil) async throws -> URL {
        let query = [URLQueryItem(name: "path", value: path), URLQueryItem(name: "render", value: "site")] + (page.map { [URLQueryItem(name: "page", value: $0)] } ?? [])
        guard let raw = endpoint("/api/projects/\(projectID)/file/raw", query: query) else {
            throw ClientFailure(String(localized: "不支持这个资源地址", bundle: .riffet))
        }
        let (_, response) = try await mintSession.data(for: request(for: raw))
        guard let http = response as? HTTPURLResponse else { throw ClientFailure(String(localized: "无法加载资源（HTTP 0）", bundle: .riffet)) }
        guard (300..<400).contains(http.statusCode), let location = http.value(forHTTPHeaderField: "Location"),
              // Resolved against the address asked for, not the TLS one it went out as, so it keeps the paired origin.
              let url = URL(string: location, relativeTo: raw)?.absoluteURL,
              ServerAddress.sameOrigin(url, baseURL), url.path.contains("/api/file-sites/") else {
            try validate(response)
            throw ClientFailure(String(localized: "无法加载资源（HTTP \(http.statusCode)）", bundle: .riffet))
        }
        return url
    }
    func attachmentURL(_ id: String) -> URL? { endpoint("/api/attachments/\(id)") }
    func fileURL(projectID: String, path: String, image: Bool = false) -> URL? {
        endpoint("/api/projects/\(projectID)/file/\(image ? "image" : "raw")", query: [URLQueryItem(name: "path", value: path)])
    }
    func serverURL(for path: String) -> URL? {
        guard path.hasPrefix("/api/") else { return nil }
        let resolved = host.api?.resolvePath(path: path, query: []) ?? path
        return URL(string: resolved, relativeTo: baseURL)?.absoluteURL
    }
    func endpoint(_ path: String, query: [URLQueryItem] = []) -> URL? {
        let resolved = host.api?.resolvePath(path: path, query: []) ?? path
        var value = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        value?.path = resolved
        value?.queryItems = query.isEmpty ? nil : query
        return value?.url
    }
    private func validateSize(_ body: Data) throws {
        guard body.count <= Int(BudgetsKt.FILE_BUDGET_PREVIEW_READ_BYTES) else { throw ClientFailure(String(localized: "资源过大，请下载后预览", bundle: .riffet)) }
    }
    private func validate(_ response: URLResponse) throws {
        guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw ClientFailure(status == 401 ? String(localized: "连接授权已失效，请重新配对", bundle: .riffet) : String(localized: "无法加载资源（HTTP \(status)）", bundle: .riffet))
        }
    }
}

private final class ResourceNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        pairedServerTrust(challenge)
    }
}

/// A paired server's own certificate is accepted by its pin (docs/TRANSPORT-SECURITY.md §3); anything else as the system decides.
func pairedServerTrust(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    // The server asks every TLS client for a certificate; this device's is what its token is bound to.
    if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodClientCertificate, let device = DeviceIdentity.shared.credential() {
        return (.useCredential, device)
    }
    guard TransportTrustKt.trustsPairedServer(space: challenge.protectionSpace), let trust = challenge.protectionSpace.serverTrust else {
        return (.performDefaultHandling, nil)
    }
    return (.useCredential, URLCredential(trust: trust))
}

private final class ResourceRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let original = task.originalRequest?.url, let next = request.url,
              ["http", "https"].contains(next.scheme?.lowercased() ?? ""),
              ServerAddress.sameOrigin(original, next) else { completionHandler(nil); return }
        completionHandler(request)
    }
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        pairedServerTrust(challenge)
    }
}

enum ServerAddress {
    static func normalized(_ raw: String) throws -> URL {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let value = text.contains("://") ? text : "http://" + text
        guard var components = URLComponents(string: value),
              let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/",
              components.port.map({ (1...65535).contains($0) }) ?? true else {
            throw ClientFailure(String(localized: "请输入服务器地址，例如 http://Mac.local:4337；不要包含路径、账号或配对码", bundle: .riffet))
        }
        components.scheme = scheme; components.path = ""
        // A bare plain-HTTP host is the `riffet` launcher's port; `https://host` keeps 443 (a TLS front door).
        if scheme == "http", components.port == nil { components.port = 4337 }
        guard let url = components.url else { throw ClientFailure(String(localized: "服务器地址无效", bundle: .riffet)) }
        return url
    }
    static func sameOrigin(_ left: URL, _ right: URL) -> Bool {
        func port(_ url: URL) -> Int { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80) }
        return left.scheme?.lowercased() == right.scheme?.lowercased() &&
            left.host?.lowercased() == right.host?.lowercased() && port(left) == port(right)
    }
}
