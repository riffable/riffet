import AppKit
import Foundation
import ImageIO
import RiffetKit
import UniformTypeIdentifiers

// Live channel client for `riffet.mobile-virtual-screen/live` (Web counterpart:
// `plugins/riffet/mobile-virtual-screen/web/VirtualScreenPanel.tsx`). Streams binary JPEG frames off
// the main thread with single-slot coalescing and sends mode/gesture/key/text/app commands back.

@MainActor
@Observable
final class PhoneScreenLive {
    let sessionId: String

    private(set) var status: PhoneScreenStatus?
    private(set) var target: PhoneScreenTarget = .virtual
    private(set) var mainTransport: PhoneMainTransport = .none
    private(set) var frame: CGImage?
    private(set) var frameSize: CGSize = .zero
    private(set) var frameSecure = false
    private(set) var latency: PhoneLatencySample?
    private(set) var apps: [PhoneAppInfo] = []
    private(set) var appsLoading = false
    private(set) var errorMessage: String?
    private(set) var linkDown = false
    private(set) var revoked = false

    @ObservationIgnored private var task: URLSessionWebSocketTask?
    @ObservationIgnored private var everOpened = false
    @ObservationIgnored private var appsRequested = false
    @ObservationIgnored private var lastViewportEdge: Int?
    @ObservationIgnored private var viewportDebounce: Task<Void, Never>?
    @ObservationIgnored private var pendingFrame: PendingFrame?
    @ObservationIgnored private var isDecoding = false
    /// Incremented whenever the canvas resets so an in-flight decode from the prior mode is discarded.
    @ObservationIgnored private var frameEpoch = 0

    private struct PendingFrame {
        let jpegData: Data
        let width: Int
        let height: Int
        let secure: Bool
        let epoch: Int
    }

    init(sessionId: String) {
        self.sessionId = sessionId
    }

    var virtualRunning: Bool { status?.running == true }
    var mainReady: Bool { mainTransport != .none }
    var isLive: Bool { target == .virtual ? virtualRunning : mainReady }
    var frameReady: Bool { frame != nil }

    /// Connects and reads until cancelled, reconnecting with backoff; runs only while the panel is visible.
    func run() async {
        var delay: Double = 1
        while !Task.isCancelled {
            guard let request = Self.request(sessionId: sessionId) else { return }
            let socket = URLSession.shared.webSocketTask(with: request)
            socket.maximumMessageSize = Int(BudgetsKt.VIRTUAL_SCREEN_BUDGET_WS_MAX_MESSAGE_BYTES)
            clearFrame()
            latency = nil
            task = socket
            socket.resume()
            sendInitialHandshake(on: socket)

            let pingTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(2))
                    guard !Task.isCancelled, let self, self.isLive, !self.linkDown else { continue }
                    self.sendPing()
                }
            }

            let outcome = await receive(socket) { delay = 1 }
            pingTask.cancel()
            socket.cancel(with: .goingAway, reason: nil)
            if task === socket { task = nil }
            if Task.isCancelled { return }

            switch outcome {
            case .stop:
                return
            case .revoked:
                revoked = true
                linkDown = true
                latency = nil
                return
            case .pluginOff:
                linkDown = true
                latency = nil
                try? await Task.sleep(for: .seconds(10))
            case .retry:
                linkDown = true
                latency = nil
                try? await Task.sleep(for: .seconds(delay))
                delay = min(delay * 2, 10)
            }
        }
    }

    /// Forces the active socket to close so the `run()` loop dials again immediately.
    func reconnect() {
        revoked = false
        errorMessage = nil
        task?.cancel(with: .goingAway, reason: nil)
    }

    private enum CloseOutcome {
        case stop
        case revoked
        case pluginOff
        case retry
    }

    private func sendInitialHandshake(on socket: URLSessionWebSocketTask) {
        if let edge = lastViewportEdge {
            send(["type": "viewport", "maxEdge": edge], on: socket)
        }
        // A reconnect starts a fresh channel; restore the mode the user had already selected.
        if everOpened {
            send(["type": "mode", "target": target.rawValue], on: socket)
        }
        everOpened = true
        // Native v1 streams binary JPEG frames directly into a CALayer without H.264 complexity.
        send(["type": "watch", "codec": "jpeg"], on: socket)
        if appsRequested {
            send(["type": "list_apps"], on: socket)
        }
        send(["type": "ping", "sentAt": Self.nowMs()], on: socket)
    }

    private func receive(_ socket: URLSessionWebSocketTask, connected: () -> Void) async -> CloseOutcome {
        var first = true
        while !Task.isCancelled {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await socket.receive()
            } catch {
                let code = socket.closeCode.rawValue
                if code == 4404 { return .stop }
                if code == 4403 { return .revoked }
                if code == 4503 { return .pluginOff }
                return .retry
            }
            if first {
                first = false
                linkDown = false
                revoked = false
                connected()
            }
            switch message {
            case .data(let data):
                if let decoded = PhoneBinaryFrame.decode(data) {
                    queueFrame(jpegData: decoded.jpegData, width: decoded.width, height: decoded.height, secure: decoded.secure)
                }
            case .string(let text):
                handleJsonMessage(text)
            @unknown default:
                continue
            }
        }
        return .stop
    }

    private func handleJsonMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let envelope = try? JSONDecoder().decode(Envelope.self, from: data) else { return }
        switch envelope.type {
        case "status":
            guard let next = try? JSONDecoder().decode(PhoneScreenStatus.self, from: data) else { return }
            status = next
            if let echoed = next.target { target = echoed }
            if let transport = next.mainTransport { mainTransport = transport }
            if (next.target ?? target) == .virtual, !next.running {
                clearFrame()
                latency = nil
            }
        case "frame":
            guard let legacy = try? JSONDecoder().decode(LegacyFrameMessage.self, from: data),
                  let bytes = Data(base64Encoded: legacy.jpegBase64) else { return }
            queueFrame(jpegData: bytes, width: legacy.width, height: legacy.height, secure: legacy.secure)
        case "apps":
            guard let payload = try? JSONDecoder().decode(AppsMessage.self, from: data) else { return }
            apps = payload.apps
            appsLoading = false
            // Cache only non-empty results so a transient empty list retries next time the launcher opens.
            appsRequested = !payload.apps.isEmpty
        case "pong":
            guard let pong = try? JSONDecoder().decode(PongMessage.self, from: data) else { return }
            let linkMs = max(0, Int((Self.nowMs() - pong.sentAt).rounded()))
            let captureMs = pong.captureMs.map { max(0, Int($0.rounded())) }
            let totalMs = (captureMs ?? 0) + Int((Double(linkMs) / 2.0).rounded())
            latency = PhoneLatencySample(totalMs: totalMs, captureMs: captureMs, linkMs: linkMs, fps: pong.fps)
        case "error":
            if let err = try? JSONDecoder().decode(ErrorMessage.self, from: data) {
                let text = err.message.isEmpty ? err.code : err.message
                if !text.isEmpty { errorMessage = text }
            }
        default:
            break
        }
    }

    private struct Envelope: Decodable { let type: String }
    private struct LegacyFrameMessage: Decodable {
        let width: Int
        let height: Int
        let jpegBase64: String
        let secure: Bool
    }
    private struct AppsMessage: Decodable { let apps: [PhoneAppInfo] }
    private struct PongMessage: Decodable {
        let sentAt: Double
        let captureMs: Double?
        let fps: Double?
    }
    private struct ErrorMessage: Decodable {
        let code: String
        let message: String
    }

    // MARK: Frame decoding

    /// Single-slot coalescing: any frame arriving while one decodes replaces the queued slot.
    private func queueFrame(jpegData: Data, width: Int, height: Int, secure: Bool) {
        pendingFrame = PendingFrame(jpegData: jpegData, width: width, height: height, secure: secure, epoch: frameEpoch)
        guard !isDecoding else { return }
        isDecoding = true
        Task { await decodePendingFrames() }
    }

    private func decodePendingFrames() async {
        while let job = pendingFrame {
            pendingFrame = nil
            let decoded = await Task.detached(priority: .userInitiated) { () -> CGImage? in
                guard let source = CGImageSourceCreateWithData(job.jpegData as CFData, nil) else { return nil }
                return CGImageSourceCreateImageAtIndex(
                    source,
                    0,
                    [kCGImageSourceShouldCacheImmediately: true] as CFDictionary
                )
            }.value
            guard job.epoch == frameEpoch else { continue }
            if let decoded {
                errorMessage = nil
                let width = job.width > 0 ? job.width : decoded.width
                let height = job.height > 0 ? job.height : decoded.height
                frameSize = CGSize(width: width, height: height)
                frameSecure = job.secure
                frame = decoded
            }
        }
        isDecoding = false
    }

    private func clearFrame() {
        frameEpoch += 1
        pendingFrame = nil
        frame = nil
        frameSecure = false
    }

    // MARK: Outbound commands

    func switchMode(_ next: PhoneScreenTarget) {
        guard next != target else { return }
        target = next
        errorMessage = nil
        clearFrame()
        latency = nil
        send(["type": "mode", "target": next.rawValue])
    }

    func tap(at point: PhoneNormPoint) {
        send(["type": "tap", "x": point.x, "y": point.y])
    }

    func drag(points: [PhoneNormPoint], durationMs: Int) {
        guard !points.isEmpty else { return }
        let sampled = PhoneScreenProtocol.downsampleDrag(points)
        let clampedDuration = min(PhoneScreenProtocol.maxDragDurationMs, max(1, durationMs))
        let wirePoints = sampled.map { ["x": $0.x, "y": $0.y] }
        send(["type": "drag", "points": wirePoints, "durationMs": clampedDuration])
    }

    func key(_ keyCode: Int) {
        send(["type": "key", "keyCode": keyCode])
    }

    func action(_ name: PhoneQuickAction) {
        send(["type": "action", "name": name.rawValue])
    }

    func sendText(_ value: String) {
        guard !value.isEmpty else { return }
        let clipped = String(value.prefix(PhoneScreenProtocol.maxTextLength))
        send(["type": "text", "text": clipped])
    }

    func rotate() {
        send(["type": "rotate"])
    }

    func launch(packageName: String) {
        let trimmed = packageName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        errorMessage = nil
        send(["type": "launch", "packageName": trimmed])
    }

    func stopDisplay() {
        errorMessage = nil
        send(["type": "stop"])
    }

    func requestApps(force: Bool = false) {
        if !force, appsRequested { return }
        appsRequested = true
        if apps.isEmpty { appsLoading = true }
        send(["type": "list_apps"])
    }

    func reportViewport(size: CGSize, scale: CGFloat) {
        guard let edge = PhoneScreenProtocol.quantizeViewportEdge(size: size, scale: scale),
              edge != lastViewportEdge else { return }
        viewportDebounce?.cancel()
        viewportDebounce = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(120))
            guard !Task.isCancelled, let self, self.lastViewportEdge != edge else { return }
            self.lastViewportEdge = edge
            self.send(["type": "viewport", "maxEdge": edge])
        }
    }

    func dismissError() {
        errorMessage = nil
    }

    /// Saves the currently displayed CGImage as a PNG via the standard macOS save panel.
    func saveCurrentFrame() {
        guard let image = frame else { return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = "riffet-phone-\(Int(Date().timeIntervalSince1970)).png"
        panel.begin { response in
            guard response == .OK, let url = panel.url else { return }
            guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else { return }
            CGImageDestinationAddImage(destination, image, nil)
            CGImageDestinationFinalize(destination)
        }
    }

    private func sendPing() {
        send(["type": "ping", "sentAt": Self.nowMs()])
    }

    private func send(_ fields: [String: Any], on targetSocket: URLSessionWebSocketTask? = nil) {
        guard let socket = targetSocket ?? task,
              let data = try? JSONSerialization.data(withJSONObject: fields),
              let text = String(data: data, encoding: .utf8) else { return }
        socket.send(.string(text)) { _ in }
    }

    private static func nowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private static func request(sessionId: String) -> URLRequest? {
        guard let base = AppModel.shared.host.api?.baseUrl,
              var components = URLComponents(string: base.hasSuffix("/") ? String(base.dropLast()) : base) else { return nil }
        components.path += "/api/integrations/\(PhoneScreenProtocol.pluginId)/channels/\(PhoneScreenProtocol.channelName)"
        components.queryItems = [URLQueryItem(name: "sessionId", value: sessionId)]
        guard let http = components.url else { return nil }
        var request = ProjectDownloads.authorized(http)
        guard var socketURL = request.url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }) else { return nil }
        socketURL.scheme = socketURL.scheme == "https" ? "wss" : "ws"
        request.url = socketURL.url
        return request
    }
}
