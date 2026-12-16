import AVFoundation
import AVKit
import SwiftUI
import UniformTypeIdentifiers

/// Native audio/video player streaming `/api/projects/:id/file/raw` through an authenticated,
/// TLS-pinned `URLSession` with HTTP `Range` support off the main thread (matching Android's `AndroidPreviewMedia.kt`).
struct ProjectMediaPreview: UIViewControllerRepresentable {
    let workbench: Workbench
    let projectID: String
    let path: String
    let onError: (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(workbench: workbench, projectID: projectID, path: path, onError: onError)
    }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.showsPlaybackControls = true
        controller.allowsPictureInPicturePlayback = true
        context.coordinator.start(in: controller)
        return controller
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {
        context.coordinator.onError = onError
    }

    static func dismantleUIViewController(_ uiViewController: AVPlayerViewController, coordinator: Coordinator) {
        uiViewController.player?.pause()
        uiViewController.player = nil
        coordinator.stop()
    }

    @MainActor
    final class Coordinator {
        private static let proxyScheme = "riffet-media"

        private let workbench: Workbench
        private let projectID: String
        private let path: String
        var onError: (String) -> Void

        private var asset: AVURLAsset?
        private var loader: AuthenticatedMediaLoader?
        private var player: AVPlayer?
        private var statusObserver: NSKeyValueObservation?
        private var closed = false

        init(workbench: Workbench, projectID: String, path: String, onError: @escaping (String) -> Void) {
            self.workbench = workbench
            self.projectID = projectID
            self.path = path
            self.onError = onError
        }

        func start(in controller: AVPlayerViewController) {
            guard let source = workbench.resources.fileURL(projectID: projectID, path: path),
                  var components = URLComponents(url: source, resolvingAgainstBaseURL: false) else {
                reportError(String(localized: "不支持这个资源地址", bundle: .riffet))
                return
            }
            components.scheme = Self.proxyScheme
            guard let proxyURL = components.url else {
                reportError(String(localized: "不支持这个资源地址", bundle: .riffet))
                return
            }

            let resources = workbench.resources
            let mediaLoader = AuthenticatedMediaLoader(sourceURL: source, requestBuilder: {
                try await resources.request(for: source)
            })
            let asset = AVURLAsset(url: proxyURL)
            asset.resourceLoader.setDelegate(mediaLoader, queue: mediaLoader.queue)
            self.asset = asset
            self.loader = mediaLoader

            let item = AVPlayerItem(asset: asset)
            statusObserver = item.observe(\.status, options: [.new]) { [weak self] item, _ in
                Task { @MainActor [weak self] in
                    guard let self, !self.closed, item.status == .failed else { return }
                    self.reportError(item.error?.localizedDescription ?? String(localized: "无法预览", bundle: .riffet))
                }
            }
            let player = AVPlayer(playerItem: item)
            self.player = player
            controller.player = player
        }

        func stop() {
            closed = true
            statusObserver = nil
            player?.pause()
            player?.replaceCurrentItem(with: nil)
            player = nil
            asset?.cancelLoading()
            asset?.resourceLoader.setDelegate(nil, queue: nil)
            asset = nil
            loader?.invalidate()
            loader = nil
        }

        private func reportError(_ message: String) {
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.closed else { return }
                self.onError(message)
            }
        }
    }
}

/// Queue-confined (`loaderQueue`) `AVAssetResourceLoaderDelegate` + `URLSessionDataDelegate`.
/// All streaming bytes stay off `@MainActor`; task registration and cancellation happen synchronously on `queue`.
private final class AuthenticatedMediaLoader: NSObject, AVAssetResourceLoaderDelegate, URLSessionDataDelegate, @unchecked Sendable {
    private final class ActiveLoad {
        let request: AVAssetResourceLoadingRequest
        let requestedStart: Int64
        let requestedLength: Int64?
        let wantsData: Bool
        var authTask: Task<Void, Never>?
        var dataTask: URLSessionDataTask?
        var bytesToSkip: Int64 = 0
        var bytesDelivered: Int64 = 0
        var cancelled = false

        init(request: AVAssetResourceLoadingRequest, requestedStart: Int64, requestedLength: Int64?, wantsData: Bool) {
            self.request = request
            self.requestedStart = requestedStart
            self.requestedLength = requestedLength
            self.wantsData = wantsData
        }
    }

    let queue = DispatchQueue(label: "io.github.riffable.media-loader")
    private let sourceURL: URL
    private let requestBuilder: @MainActor () async throws -> URLRequest
    private var session: URLSession?
    private var activeByRequest: [ObjectIdentifier: ActiveLoad] = [:]
    private var activeByTask: [Int: ActiveLoad] = [:]
    private var invalidated = false

    init(sourceURL: URL, requestBuilder: @escaping @MainActor () async throws -> URLRequest) {
        self.sourceURL = sourceURL
        self.requestBuilder = requestBuilder
        super.init()
        let delegateQueue = OperationQueue()
        delegateQueue.underlyingQueue = queue
        delegateQueue.maxConcurrentOperationCount = 1
        session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: delegateQueue)
    }

    func invalidate() {
        queue.async { [self] in
            guard !invalidated else { return }
            invalidated = true
            for load in activeByRequest.values {
                load.cancelled = true
                load.authTask?.cancel()
                load.dataTask?.cancel()
                if !load.request.isFinished && !load.request.isCancelled {
                    load.request.finishLoading(with: URLError(.cancelled))
                }
            }
            activeByRequest.removeAll()
            activeByTask.removeAll()
            session?.invalidateAndCancel()
            session = nil
        }
    }

    // MARK: - AVAssetResourceLoaderDelegate (called on `queue`)

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
        guard !invalidated else { return false }
        let key = ObjectIdentifier(loadingRequest)
        let dataReq = loadingRequest.dataRequest
        let wantsInfo = loadingRequest.contentInformationRequest != nil

        let start = dataReq?.currentOffset ?? 0
        let wantsData: Bool
        let requestedLength: Int64?
        if let dataReq {
            if dataReq.requestsAllDataToEndOfResource {
                wantsData = true
                requestedLength = nil
            } else if dataReq.requestedLength > 0 {
                wantsData = true
                requestedLength = Int64(dataReq.requestedLength)
            } else {
                wantsData = false
                requestedLength = 0
            }
        } else {
            wantsData = false
            requestedLength = nil
        }

        if !wantsInfo && !wantsData {
            loadingRequest.finishLoading()
            return true
        }

        let load = ActiveLoad(request: loadingRequest, requestedStart: start, requestedLength: requestedLength, wantsData: wantsData)
        activeByRequest[key] = load

        let build = requestBuilder
        load.authTask = Task { [weak self] in
            do {
                var req = try await build()
                req.timeoutInterval = 300
                if wantsData {
                    if let len = requestedLength {
                        req.setValue("bytes=\(start)-\(start + len - 1)", forHTTPHeaderField: "Range")
                    } else {
                        req.setValue("bytes=\(start)-", forHTTPHeaderField: "Range")
                    }
                } else {
                    req.setValue("bytes=0-1", forHTTPHeaderField: "Range")
                }
                self?.queue.async { [weak self] in
                    guard let self, !self.invalidated, !load.cancelled, !load.request.isCancelled, let session = self.session else { return }
                    let task = session.dataTask(with: req)
                    load.dataTask = task
                    self.activeByTask[task.taskIdentifier] = load
                    task.resume()
                }
            } catch {
                self?.queue.async { [weak self] in
                    guard let self else { return }
                    self.finish(load, error: error)
                }
            }
        }
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel loadingRequest: AVAssetResourceLoadingRequest) {
        let key = ObjectIdentifier(loadingRequest)
        guard let load = activeByRequest.removeValue(forKey: key) else { return }
        load.cancelled = true
        load.authTask?.cancel()
        if let task = load.dataTask {
            activeByTask.removeValue(forKey: task.taskIdentifier)
            task.cancel()
        }
    }

    // MARK: - URLSessionDataDelegate (called on `queue`)

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let original = task.originalRequest?.url, let next = request.url,
              ["http", "https"].contains(next.scheme?.lowercased() ?? ""),
              ServerAddress.sameOrigin(original, next) else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        let expectedHost = sourceURL.host?.lowercased()
        let expectedPort = sourceURL.port ?? (sourceURL.scheme?.lowercased() == "https" ? 443 : 80)
        let spacePort = space.port > 0 ? space.port : (space.`protocol`?.lowercased() == "https" ? 443 : 80)
        guard let expectedHost, space.host.lowercased() == expectedHost, spacePort == expectedPort else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        let (disposition, credential) = pairedServerTrust(challenge)
        completionHandler(disposition, credential)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let load = activeByTask[dataTask.taskIdentifier], !load.cancelled, !load.request.isCancelled else {
            completionHandler(.cancel)
            return
        }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            completionHandler(.cancel)
            finish(load, error: URLError(.badServerResponse, userInfo: [NSLocalizedDescriptionKey: "HTTP \(status)"]))
            return
        }
        let mime = (http.mimeType ?? "").lowercased()
        guard mime.hasPrefix("video/") || mime.hasPrefix("audio/") else {
            completionHandler(.cancel)
            finish(load, error: URLError(.cannotDecodeContentData))
            return
        }

        if let info = load.request.contentInformationRequest {
            info.contentType = UTType(mimeType: mime)?.identifier ?? mime
            info.isByteRangeAccessSupported = http.statusCode == 206
                || (http.value(forHTTPHeaderField: "Accept-Ranges")?.lowercased().contains("bytes") == true)
            if let total = Self.totalLength(from: http) { info.contentLength = total }
        }

        if !load.wantsData {
            completionHandler(.cancel)
            finish(load, error: nil)
            return
        }

        if http.statusCode == 206 {
            if let rangeStart = Self.rangeStart(from: http), rangeStart != load.requestedStart {
                completionHandler(.cancel)
                finish(load, error: URLError(.cannotParseResponse))
                return
            }
            load.bytesToSkip = 0
        } else {
            // Server ignored `Range` and returned HTTP 200 from byte 0.
            load.bytesToSkip = load.requestedStart
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let load = activeByTask[dataTask.taskIdentifier], !load.cancelled, !load.request.isCancelled,
              let dataReq = load.request.dataRequest else { return }
        var slice = data
        if load.bytesToSkip > 0 {
            let skip = min(Int64(slice.count), load.bytesToSkip)
            load.bytesToSkip -= skip
            slice = slice.dropFirst(Int(skip))
            if slice.isEmpty { return }
        }
        if let limit = load.requestedLength {
            let remaining = limit - load.bytesDelivered
            if remaining <= 0 {
                dataTask.cancel()
                finish(load, error: nil)
                return
            }
            if Int64(slice.count) > remaining {
                slice = slice.prefix(Int(remaining))
            }
        }
        dataReq.respond(with: slice)
        load.bytesDelivered += Int64(slice.count)
        if let limit = load.requestedLength, load.bytesDelivered >= limit {
            dataTask.cancel()
            finish(load, error: nil)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let load = activeByTask.removeValue(forKey: task.taskIdentifier) else { return }
        if load.cancelled || load.request.isCancelled { return }
        finish(load, error: error)
    }

    private func finish(_ load: ActiveLoad, error: Error?) {
        let key = ObjectIdentifier(load.request)
        activeByRequest.removeValue(forKey: key)
        if let task = load.dataTask { activeByTask.removeValue(forKey: task.taskIdentifier) }
        guard !load.cancelled, !load.request.isCancelled, !load.request.isFinished else { return }
        load.cancelled = true
        if let error { load.request.finishLoading(with: error) }
        else { load.request.finishLoading() }
    }

    private static func totalLength(from response: HTTPURLResponse) -> Int64? {
        if let range = response.value(forHTTPHeaderField: "Content-Range"),
           let slash = range.lastIndex(of: "/"),
           let total = Int64(range[range.index(after: slash)...].trimmingCharacters(in: .whitespaces)) {
            return total
        }
        return response.expectedContentLength >= 0 ? response.expectedContentLength : nil
    }

    private static func rangeStart(from response: HTTPURLResponse) -> Int64? {
        guard let range = response.value(forHTTPHeaderField: "Content-Range"),
              let prefix = range.range(of: "bytes ") else { return nil }
        let rest = range[prefix.upperBound...]
        guard let dash = rest.firstIndex(of: "-") else { return nil }
        return Int64(rest[..<dash].trimmingCharacters(in: .whitespaces))
    }
}
