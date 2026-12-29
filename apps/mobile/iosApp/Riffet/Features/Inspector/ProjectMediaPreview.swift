import AVFoundation
import AVKit
import SwiftUI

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
