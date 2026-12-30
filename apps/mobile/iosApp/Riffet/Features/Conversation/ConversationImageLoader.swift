import Foundation
import RiffetKit
import UIKit

/// One installation owns the work. The HTTP address includes the routed peer and snapshot.
@MainActor
final class ConversationImageLoader {
    struct Request {
        let key: String
        let shapeKey: String
        let inline: String?
        let original: URL?
        let preview: URL?
        let immutable: Bool

        @MainActor
        init(_ resources: ResourceClient, source: String, attachment: String?, project: String) {
            let url: URL?
            if let attachment { url = resources.attachmentURL(attachment) }
            else if source.hasPrefix("data:") { url = nil }
            else if let absolute = URL(string: source), absolute.scheme != nil { url = absolute }
            else if let server = ConversationServerPath.url(source, resources: resources) { url = server }
            else { url = resources.fileURL(projectID: project, path: source, image: true) }
            let route = url.flatMap { ResourceClient.imageRoute($0, baseURL: resources.baseURL) }
            let inlineData = url == nil && source.hasPrefix("data:") ? source : nil
            inline = inlineData
            original = route?.original ?? url
            preview = route?.preview ?? url
            immutable = route?.immutable == true || inlineData != nil
            let identity = original?.absoluteString ?? ConversationLayoutMemo.imageKey(source: source, attachmentID: attachment, projectID: project)
            key = resources.transcriptImages.scope + "|" + identity
            shapeKey = immutable ? identity : key
        }
    }

    private final class Load {
        let request: Request
        let viewer: Bool
        let key: String
        let generation: UUID
        var readers: [UUID: CheckedContinuation<UIImage, Error>] = [:]
        var admitted: [UUID: @MainActor () -> Void] = [:]
        var task: Task<Void, Never>?

        init(_ request: Request, viewer: Bool, key: String, generation: UUID) {
            self.request = request
            self.viewer = viewer
            self.key = key
            self.generation = generation
        }
    }

    private final class Encoded {
        let data: Data
        let expires: Date
        init(_ data: Data, expires: Date) { self.data = data; self.expires = expires }
    }

    private static let encodedLimit = Int(BudgetsKt.IMAGE_CACHE_PHONE_ENCODED_BYTES)
    private static let encoded: NSCache<NSString, Encoded> = CacheRegistry.cache("conversation.encodedImages", bytes: encodedLimit)
    private let scope = UUID().uuidString
    private(set) var retired = false
    private(set) var generation = UUID()
    private var pending: [String: Load] = [:]
    private var queue: [Load] = []
    private var running = 0

    func attachmentKey(_ address: String) -> String { scope + "|" + address }

    /// Seeds metadata, aspect shape, and decoded display bitmap right after a local upload succeeds so
    /// the optimistic transcript row renders the real image on frame 1 without a 44pt→240pt jump or reload.
    func seedUploadedAttachment(_ attachment: Attachment, image: UIImage?, resources: ResourceClient) {
        guard !retired else { return }
        let metadataKey = attachmentKey(resources.attachmentURL(attachment.id)?.absoluteString ?? attachment.id)
        ConversationLayoutMemo.shared.setMetadata(attachment, attachment: metadataKey)
        let request = Request(resources, source: "", attachment: attachment.id, project: "")
        let pixelSize = conversationPixelSize(attachment.width?.doubleValue, attachment.height?.doubleValue)
        if let pixelSize {
            _ = ConversationLayoutMemo.shared.imageShape(request.shapeKey, pixelSize: pixelSize)
        }
        if let image {
            ConversationLayoutMemo.shared.store(image, for: request.key, expires: .distantFuture, aspectKey: request.shapeKey)
            if pixelSize == nil {
                _ = ConversationLayoutMemo.shared.imageShape(request.shapeKey, pixelSize: image.size)
            }
        }
    }

    func invalidate(removed: [String]?) {
        if retired || removed?.isEmpty == true { return }
        retired = removed == nil
        generation = UUID()
        Self.encoded.removeAllObjects()
        ConversationLayoutMemo.shared.clearImages()
        // Attachments have no session ID. Keep other active readers but reject cache writes
        // from before the deletion, including decodes already running on a worker.
        let ids = Set(removed ?? [])
        for load in Array(pending.values) {
            if !retired {
                guard let url = load.request.original, url.lastPathComponent == "media",
                      ids.contains(url.deletingLastPathComponent().lastPathComponent) else { continue }
            }
            load.task?.cancel()
            finish(load, result: .failure(CancellationError()))
        }
    }

    func image(_ request: Request, viewer: Bool = false, resources: ResourceClient,
               admitted: @escaping @MainActor () -> Void = {}) async throws -> UIImage {
        try Task.checkCancellation()
        guard !retired else { throw CancellationError() }
        let key = viewer ? "viewer|" + request.key : request.key
        if let hit = ConversationLayoutMemo.shared.image(key) { return hit }
        let reader = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if let load = pending[key] {
                    load.readers[reader] = continuation
                    if load.task == nil { load.admitted[reader] = admitted } else { admitted() }
                    return
                }
                let load = Load(request, viewer: viewer, key: key, generation: generation)
                pending[key] = load
                load.readers[reader] = continuation
                load.admitted[reader] = admitted
                if viewer { queue.insert(load, at: 0) } else { queue.append(load) }
                start(resources)
            }
        } onCancel: {
            Task { @MainActor in
                guard let load = self.pending[key], let waiter = load.readers.removeValue(forKey: reader) else { return }
                load.admitted.removeValue(forKey: reader)
                waiter.resume(throwing: CancellationError())
                if load.readers.isEmpty {
                    load.task?.cancel()
                    self.finish(load, result: .failure(CancellationError()))
                }
            }
        }
    }

    private func finish(_ load: Load, result: Result<UIImage, Error>) {
        guard pending[load.key] === load else { return }
        pending.removeValue(forKey: load.key)
        if load.task == nil { queue.removeAll { $0 === load } }
        for reader in load.readers.values { reader.resume(with: result) }
        load.readers.removeAll()
    }

    private func start(_ resources: ResourceClient) {
        while running < IOSTempo.shared.recommendedLayoutConcurrency, !queue.isEmpty {
            let load = queue.removeFirst()
            running += 1
            for admitted in load.admitted.values { admitted() }
            load.admitted.removeAll()
            load.task = Task {
                defer {
                    running -= 1
                    start(resources)
                }
                do {
                    let image = try await decode(load, resources: resources)
                    finish(load, result: .success(image))
                } catch { finish(load, result: .failure(error)) }
            }
        }
    }

    private func decode(_ load: Load, resources: ResourceClient) async throws -> UIImage {
        try Task.checkCancellation()
        let request = load.request
        let edge = load.viewer ? ConversationImageDecoder.viewerEdge : ConversationImageDecoder.displayEdge
        let data: Data
        let expires: Date?
        if let inline = request.inline {
            data = try await Task.detached(priority: .userInitiated) {
                guard let comma = inline.firstIndex(of: ","),
                      let bytes = Data(base64Encoded: String(inline[inline.index(after: comma)...])) else { throw AttachmentImportError.unreadableImage }
                return bytes
            }.value
            expires = .distantFuture
        } else if let hit = Self.encoded.object(forKey: load.key as NSString), hit.expires > Date() {
            (data, expires) = (hit.data, hit.expires)
        } else {
            guard let url = load.viewer ? request.original : request.preview else { throw URLError(.badURL) }
            (data, expires) = try await resources.readTranscriptImage(url)
        }
        try Task.checkCancellation()
        let decoded = await Task.detached(priority: .userInitiated) {
            ConversationImageDecoder.decode(data, maximumPixelSize: edge)
        }.value
        try Task.checkCancellation()
        guard let decoded else { throw AttachmentImportError.unreadableImage }
        if request.immutable, let expires, expires > Date(), generation == load.generation {
            if request.inline == nil, data.count <= Self.encodedLimit {
                Self.encoded.setObject(Encoded(data, expires: expires), forKey: load.key as NSString, cost: data.count)
            }
            ConversationLayoutMemo.shared.store(decoded, for: load.key, expires: expires, aspectKey: load.viewer ? nil : request.shapeKey)
        }
        return decoded
    }
}
