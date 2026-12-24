import AppKit
import RiffetKit

/// Files and folders of a project, saved to this Mac: `GET /api/projects/:id/file/raw?download=1`
/// for one file, `GET /api/projects/:id/archive?path=` for a folder as ZIP (`apps/web/src/lib/files.ts`).
@MainActor
enum ProjectDownloads {
    static func rawURL(projectId: String, path: String, download: Bool = false) -> URL? {
        var query = ["path": path]
        if download { query["download"] = "1" }
        return projectURL(projectId: projectId, resource: "file/raw", query: query)
    }

    /// Authorization is added to the native request below and kept out of the page URL.
    static func visualizationURL(projectId: String, path: String, scheme: String) -> URL? {
        guard let query = visualizationQuery(path: path, scheme: scheme) else { return nil }
        return projectURL(projectId: projectId, resource: "file/raw", query: query)
    }

    static func visualizationURL(baseURL: String, projectId: String, path: String, scheme: String) -> URL? {
        guard let query = visualizationQuery(path: path, scheme: scheme) else { return nil }
        let base = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
        return withQuery(query, url: base + projectPath(projectId, "file/raw"))
    }

    private static func visualizationQuery(path: String, scheme: String) -> [String: String]? {
        guard scheme == "light" || scheme == "dark" else { return nil }
        return ["path": path, "render": "visualize", "scheme": scheme]
    }

    static func archiveURL(projectId: String, path: String) -> URL? {
        projectURL(projectId: projectId, resource: "archive", query: ["path": path])
    }

    static func projectURL(projectId: String, resource: String, query: [String: String]) -> URL? {
        guard let api = AppModel.shared.host.api else { return nil }
        return withQuery(query, url: api.resolveUrl(path: projectPath(projectId, resource), query: []))
    }

    private static func projectPath(_ projectId: String, _ resource: String) -> String {
        "/api/projects/\(ServerJSON.segment(projectId))/\(resource)"
    }

    private static func withQuery(_ query: [String: String], url: String) -> URL? {
        var components = URLComponents(string: url)
        components?.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        let encoded = components?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        components?.percentEncodedQuery = encoded
        return components?.url
    }

    /// A request to the server with this device's token.
    static func authorized(_ url: URL) -> URLRequest {
        guard let api = AppModel.shared.host.api, allowsAuthorization(url, baseURL: api.baseUrl) else {
            return URLRequest(url: url)
        }
        let features = api.negotiatedFeatures
        let capabilities = api.pluginCapabilitiesQuery
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        var query = components?.queryItems ?? []
        query.removeAll { $0.name == "features" || $0.name == "pluginCapabilities" }
        query.append(URLQueryItem(name: "features", value: features))
        if let capabilities { query.append(URLQueryItem(name: "pluginCapabilities", value: capabilities)) }
        components?.queryItems = query
        let encoded = components?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        components?.percentEncodedQuery = encoded
        var request = URLRequest(url: components?.url ?? url)
        request.setValue(features, forHTTPHeaderField: "X-Riffet-Features")
        if let capabilities { request.setValue(capabilities, forHTTPHeaderField: "X-Riffet-Plugin-Capabilities") }
        if let token = AppSecrets.shared.read(account: tokenAccount(baseUrl: api.baseUrl)) {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    /// A textual URL prefix is not an authority boundary (host.attacker and /base-other).
    /// Compare the origin and normalized path before reading any device credential.
    static func allowsAuthorization(_ url: URL, baseURL: String) -> Bool {
        guard let target = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let base = URLComponents(string: baseURL),
              let scheme = base.scheme?.lowercased(), ["http", "https"].contains(scheme),
              target.scheme?.lowercased() == scheme,
              let host = base.host?.lowercased(), !host.isEmpty,
              target.host?.lowercased() == host,
              target.user == nil, target.password == nil, base.user == nil, base.password == nil else { return false }
        let basePort = base.port ?? (scheme == "https" ? 443 : 80)
        let targetPort = target.port ?? (scheme == "https" ? 443 : 80)
        guard (1...65535).contains(basePort), targetPort == basePort,
              let basePath = base.percentEncodedPath.removingPercentEncoding,
              let targetPath = target.percentEncodedPath.removingPercentEncoding,
              !basePath.contains("\\"), !targetPath.contains("\\") else { return false }
        let root = (basePath.isEmpty ? "/" : basePath as NSString).standardizingPath
        let path = (targetPath.isEmpty ? "/" : targetPath as NSString).standardizingPath
        return root == "/" || path == root || path.hasPrefix(root + "/")
    }

    /// The whole file as text, for "copy contents" on a preview the server cut short.
    static func text(projectId: String, path: String) async throws -> String {
        guard let url = rawURL(projectId: projectId, path: path) else { throw LocalPairing.Failure(message: String(localized: "未连接")) }
        let (data, response) = try await URLSession.shared.data(for: authorized(url))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            throw ServerJSON.failure(status: status, data: data, fallback: String(localized: "无法读取完整的文件内容"))
        }
        return String(decoding: data, as: UTF8.self)
    }

    static func saveFile(projectId: String, path: String) async -> String? {
        guard let url = rawURL(projectId: projectId, path: path, download: true) else { return String(localized: "未连接") }
        return await save(url, suggestedName: (path as NSString).lastPathComponent)
    }

    static func saveAttachment(id: String, name: String, projectId: String?) async -> String? {
        guard let (api, url) = attachment(id: id, projectId: projectId) else { return String(localized: "未连接") }
        // Older message receipts carry only an id; resolve the original name before opening Save.
        let metadata = try? await api.attachmentMetadata(attachmentId: id)
        return await save(url, suggestedName: metadata?.name ?? name)
    }

    /// Uploads register their attachment id. After reopening a conversation only its project may be known.
    static func attachment(id: String, projectId: String?, sessionId: String? = nil) -> (api: RiffetApi, url: URL)? {
        guard let api = AppModel.shared.host.api,
              let escaped = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) else { return nil }
        let owner = api.targetServerId ?? api.serverOf(objectId: id) ?? api.serverOf(objectId: sessionId) ?? api.serverOf(objectId: projectId)
        let target = api.forServer(serverId: owner)
        guard let url = URL(string: target.resolveUrl(path: "/api/attachments/\(escaped)", query: [])) else { return nil }
        return (target, url)
    }

    /// A download failure is a temporary file too. Read only bounded JSON off the main thread.
    nonisolated static func failure(_ temporary: URL, response: URLResponse, fallback: String) async -> ServerJSON.Failure {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        var body: Data?
        if response.mimeType == "application/json", let file = try? FileHandle(forReadingFrom: temporary) {
            defer { try? file.close() }
            body = try? file.read(upToCount: Int(BudgetsKt.LINK_BUDGET_CONTROL_BYTES))
        }
        return ServerJSON.failure(status: status, data: body, fallback: fallback)
    }

    /// A private, correctly named local copy for Quick Look, including files on remote hosts.
    static func previewFile(_ url: URL, name: String) async throws -> URL {
        let (temporary, response) = try await URLSession.shared.download(for: authorized(url))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw await failure(temporary, response: response, fallback: String(localized: "无法读取文件（\((response as? HTTPURLResponse)?.statusCode ?? 0)）"))
        }
        try Task.checkCancellation()
        let files = FileManager.default
        let directory = files.temporaryDirectory.appendingPathComponent("riffet-preview-\(UUID().uuidString)", isDirectory: true)
        do {
            try files.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            var safe = (name as NSString).lastPathComponent
            if safe.isEmpty || safe == "." || safe == ".." { safe = "file" }
            let local = directory.appendingPathComponent(safe)
            try files.moveItem(at: temporary, to: local)
            try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: local.path)
            return local
        } catch {
            try? files.removeItem(at: directory)
            throw error
        }
    }

    /// Checked first: a folder over the server's limits would otherwise save an error page.
    static func saveFolder(projectId: String, path: String, projectName: String) async -> String? {
        guard let api = AppModel.shared.host.api, let url = archiveURL(projectId: projectId, path: path) else { return String(localized: "未连接") }
        do {
            let info = try await api.archiveInfo(projectId: projectId, path: path)
            let name = info.name.hasSuffix(".zip") ? info.name : info.name + ".zip"
            return await save(url, suggestedName: name.isEmpty ? "\((path.isEmpty ? projectName : (path as NSString).lastPathComponent)).zip" : name)
        } catch {
            return error.riffetCode == "ARCHIVE_TOO_LARGE" ? String(localized: "文件夹太大，无法打包下载（上限 2 万个文件或 2 GiB）") : error.riffetMessage
        }
    }

    private static func save(_ url: URL, suggestedName: String) async -> String? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedName
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let destination = panel.url else { return nil }
        do {
            let (temporary, response) = try await URLSession.shared.download(for: authorized(url))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                return await failure(temporary, response: response, fallback: String(localized: "下载失败（\((response as? HTTPURLResponse)?.statusCode ?? 0)）")).message
            }
            try? FileManager.default.removeItem(at: destination)
            try FileManager.default.moveItem(at: temporary, to: destination)
            NSWorkspace.shared.activateFileViewerSelecting([destination])
            return nil
        } catch {
            return error.riffetMessage
        }
    }
}
