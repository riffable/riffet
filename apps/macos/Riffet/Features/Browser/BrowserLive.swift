import AppKit
import Foundation
import ImageIO
import RiffetKit

// The live channel of the browser plugin (docs/BROWSER.md §5, `plugins/riffet/browser/protocol.ts`): the state of
// the conversation's browser and JPEG frames of its active tab come in; the user's input and answers go out.

struct BrowserLiveTab: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let url: String
    let active: Bool
    /// Session-isolated ephemeral context rather than the shared default profile; absent from older servers.
    let isolated: Bool?
    let canSave: Bool?
}

struct BrowserSite: Decodable, Identifiable, Sendable {
    let url: String
    let title: String
    var icon: String?
    var id: String { url }
}

struct BrowserVisit: Decodable, Identifiable, Sendable {
    let url: String
    let title: String
    var icon: String?
    let at: Double
    let sessionId: String?
    let sessionTitle: String?
    var id: String { url }
    var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

struct BrowserLibrary: Decodable, Sendable {
    var bookmarks: [BrowserSite]
    var history: [BrowserVisit]
    var closed: [BrowserVisit]

    func icon(for url: String) -> String? {
        history.first { $0.url == url }?.icon ?? bookmarks.first { $0.url == url }?.icon
            ?? closed.first { $0.url == url }?.icon
    }

    // A delayed icon can update existing entries only. Never recreate a forgotten page or move it to the top.
    mutating func updateIcons(_ icons: [String: String]) {
        for index in bookmarks.indices {
            if let icon = icons[bookmarks[index].url] { bookmarks[index].icon = icon }
        }
        for index in history.indices {
            if let icon = icons[history[index].url] { history[index].icon = icon }
        }
        for index in closed.indices {
            if let icon = icons[closed[index].url] { closed[index].icon = icon }
        }
    }

    mutating func record(_ visit: BrowserVisit, limit: Int) {
        history.removeAll { $0.url == visit.url }
        history.insert(visit, at: 0)
        if history.count > limit { history.removeLast(history.count - limit) }
    }
}

struct BrowserViewport: Decodable, Equatable {
    let width: Double
    let height: Double
}

/// What the agent waits on the user for: a risky step to allow, or the browser handed over.
struct BrowserPending: Decodable, Equatable {
    let id: String
    let kind: String
    let category: String?
    let target: String?
    let reason: String?
    let url: String
}

struct BrowserTargets: Decodable {
    struct Machine: Identifiable, Decodable {
        let id: String
        let name: String
    }
    let selected: String
    let options: [Machine]
}

struct BrowserLiveState: Decodable, Equatable {
    let installed: Bool
    let running: Bool
    let tabs: [BrowserLiveTab]
    let viewport: BrowserViewport
    let pending: BrowserPending?
}

struct BrowserModifiers: Encodable, Equatable {
    var alt = false, ctrl = false, meta = false, shift = false

    init(_ flags: NSEvent.ModifierFlags) {
        alt = flags.contains(.option); ctrl = flags.contains(.control); meta = flags.contains(.command); shift = flags.contains(.shift)
    }

    var isEmpty: Bool { !alt && !ctrl && !meta && !shift }
}

/// One conversation's connection; built again for another conversation.
@MainActor
@Observable
final class BrowserLive {
    let sessionId: String
    private(set) var targets: BrowserTargets?
    private(set) var state: BrowserLiveState?
    private(set) var library: BrowserLibrary?
    private(set) var frame: CGImage?
    private(set) var errorMessage: String?

    @ObservationIgnored private var task: URLSessionWebSocketTask?
    @ObservationIgnored private var lastMove = Date.distantPast
    /// Newest binary frame waiting for a decode; while one decode runs, arriving frames overwrite it.
    @ObservationIgnored private var pendingFrameData: Data?
    @ObservationIgnored private var isDecoding = false

    init(sessionId: String) { self.sessionId = sessionId }

    /// Connects and reads until cancelled, reconnecting with backoff; the caller runs it while the panel is visible.
    func run() async {
        var delay: Double = 1
        while !Task.isCancelled {
            guard let request = Self.request(sessionId: sessionId) else { return }
            let socket = URLSession.shared.webSocketTask(with: request)
            socket.maximumMessageSize = 8 * 1024 * 1024
            library = nil
            task = socket
            socket.resume()
            let closedForGood = await receive(socket) { delay = 1 }
            socket.cancel(with: .goingAway, reason: nil)
            if task === socket { task = nil; library = nil }
            if closedForGood || Task.isCancelled { return }
            try? await Task.sleep(for: .seconds(delay))
            delay = min(delay * 2, 10)
        }
    }

    /// Reads messages until the socket fails; true when the server said the conversation does not exist.
    private func receive(_ socket: URLSessionWebSocketTask, connected: () -> Void) async -> Bool {
        var first = true
        while !Task.isCancelled {
            let message: URLSessionWebSocketTask.Message
            do { message = try await socket.receive() } catch { return socket.closeCode.rawValue == 4404 }
            guard task === socket, !Task.isCancelled else { return true }
            if first { first = false; connected() }
            switch message {
            case .data(let data): queueFrame(data)
            case .string(let text):
                guard let data = text.data(using: .utf8), let envelope = try? JSONDecoder().decode(Envelope.self, from: data) else { continue }
                switch envelope.type {
                case "targets":
                    let next = try? JSONDecoder().decode(BrowserTargets.self, from: data)
                    if next?.selected != targets?.selected {
                        state = nil
                        frame = nil
                        pendingFrameData = nil
                        library = nil
                    }
                    targets = next
                case "state":
                    guard let state = try? JSONDecoder().decode(BrowserLiveState.self, from: data) else { continue }
                    if state != self.state { self.state = state }
                    errorMessage = nil
                case "library":
                    // A full history may include many site icons. Keep decoding off the main actor.
                    let snapshot = await Task.detached(priority: .userInitiated) {
                        try? JSONDecoder().decode(BrowserLibrary.self, from: data)
                    }.value
                    guard task === socket, !Task.isCancelled else { return true }
                    library = snapshot
                    if snapshot != nil { errorMessage = nil }
                case "visit":
                    if let update = try? JSONDecoder().decode(VisitUpdate.self, from: data), update.limit > 0 {
                        library?.record(update.visit, limit: update.limit)
                    }
                case "icons":
                    guard library != nil else { continue }
                    let icons = await Task.detached(priority: .userInitiated) {
                        try? JSONDecoder().decode(IconUpdate.self, from: data).icons.reduce(into: [String: String]()) {
                            $0[$1.url] = $1.icon
                        }
                    }.value
                    guard task === socket, !Task.isCancelled else { return true }
                    if let icons, !icons.isEmpty { library?.updateIcons(icons) }
                case "error":
                    if let error = try? JSONDecoder().decode(BrowserLiveError.self, from: data), !error.message.isEmpty {
                        errorMessage = error.localizedMessage
                    }
                default: continue
                }
            @unknown default: continue
            }
        }
        return false
    }

    private struct VisitUpdate: Decodable { let visit: BrowserVisit; let limit: Int }
    private struct IconUpdate: Decodable, Sendable {
        struct Entry: Decodable, Sendable { let url: String; let icon: String }
        let icons: [Entry]
    }
    private struct Envelope: Decodable { let type: String }

    private struct BrowserLiveError: Decodable {
        let code: String?
        let message: String
        var localizedMessage: String {
            switch code {
            case "LINK_FAILED": String(localized: "无法连接所选浏览器，请检查会话授权和对端的浏览器设置。")
            case "BROWSER_BUSY": String(localized: "浏览器任务进行中")
            case "BROWSER_INVALID_BOOKMARK": String(localized: "请填写不含登录凭据的 HTTP 或 HTTPS 网址")
            case "BROWSER_BOOKMARK_LIMIT": String(localized: "收藏已满，请先移除一个网站")
            default: message
            }
        }
    }

    /// Keeps only the newest frame: a frame that arrives while one decodes overwrites the pending one.
    private func queueFrame(_ data: Data) {
        pendingFrameData = data
        guard !isDecoding else { return }
        isDecoding = true
        Task { await decodePendingFrames() }
    }

    private func decodePendingFrames() async {
        while let data = pendingFrameData {
            pendingFrameData = nil
            let image = await Task.detached(priority: .userInitiated) { () -> CGImage? in
                guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
                return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
            }.value
            if let image { frame = image }
        }
        isDecoding = false
    }

    /// The channel URL with this Mac's token, as every other request to the server carries it.
    private static func request(sessionId: String) -> URLRequest? {
        guard let api = AppModel.shared.host.api else { return nil }
        let target = api.forServer(serverId: api.targetServerId ?? api.serverOf(objectId: sessionId))
        let url = target.resolveUrl(path: "/api/integrations/riffet.browser/channels/live", query: [])
        guard var components = URLComponents(string: url) else { return nil }
        components.queryItems = [URLQueryItem(name: "sessionId", value: sessionId)]
        guard let http = components.url else { return nil }
        var request = ProjectDownloads.authorized(http)
        guard var socketURL = request.url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }) else { return nil }
        socketURL.scheme = socketURL.scheme == "https" ? "wss" : "ws"
        request.url = socketURL.url
        return request
    }

    // MARK: Sending

    private func send(_ fields: [String: Any]) {
        guard let task, let data = try? JSONSerialization.data(withJSONObject: fields), let text = String(data: data, encoding: .utf8) else { return }
        task.send(.string(text)) { _ in }
    }

    private func modifiers(_ value: BrowserModifiers) -> [String: Any] {
        guard !value.isEmpty else { return [:] }
        return ["modifiers": ["alt": value.alt, "ctrl": value.ctrl, "meta": value.meta, "shift": value.shift]]
    }

    func mouse(_ action: String, at point: CGPoint, button: String = "left", clickCount: Int = 1, modifiers flags: BrowserModifiers) {
        if action == "move" {
            // About 60 moves a second is all a page needs.
            guard Date().timeIntervalSince(lastMove) > 0.016 else { return }
            lastMove = Date()
        }
        send(["type": "mouse", "action": action, "x": point.x, "y": point.y, "button": button, "clickCount": min(max(clickCount, 1), 3)].merging(modifiers(flags)) { $1 })
    }

    func wheel(at point: CGPoint, deltaX: Double, deltaY: Double) { send(["type": "wheel", "x": point.x, "y": point.y, "deltaX": deltaX, "deltaY": deltaY]) }
    func key(_ action: String, key: String, code: String?, modifiers flags: BrowserModifiers) {
        send(["type": "key", "action": action, "key": key].merging(code.map { ["code": $0] } ?? [:]) { $1 }.merging(modifiers(flags)) { $1 })
    }
    func text(_ text: String) { if !text.isEmpty { send(["type": "text", "text": text]) } }
    func navigate(_ url: String) { errorMessage = nil; send(["type": "navigate", "url": url]) }
    func bookmark(_ url: String, title: String) { send(["type": "bookmark", "url": url, "title": title]) }
    func unbookmark(_ url: String) { send(["type": "unbookmark", "url": url]) }
    func moveBookmark(_ url: String, before: String?) {
        var message = ["type": "moveBookmark", "url": url]
        message["before"] = before
        send(message)
    }
    func forget(_ url: String) { send(["type": "forget", "url": url]) }
    func restore(_ url: String) { send(["type": "restore", "url": url]) }
    func newTab() { errorMessage = nil; send(["type": "newTab"]) }
    func selectTarget(_ id: String) { send(["type": "target", "id": id]) }
    func done(_ id: String) { send(["type": "done", "id": id]) }
    func command(_ type: String) { errorMessage = nil; send(["type": type]) }
    func select(_ tab: String) { errorMessage = nil; send(["type": "select", "tab": tab]) }
    func close(_ tab: String) { errorMessage = nil; send(["type": "close", "tab": tab]) }
    func answer(_ id: String, allow: Bool) { errorMessage = nil; send(["type": "answer", "id": id, "allow": allow]) }
    func dismissError() { errorMessage = nil }
}
