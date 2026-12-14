import Foundation
import Observation
import RiffetKit

/// An attempt owns its progress. A late callback cannot advance the next attempt's indicator.
@Observable
final class AttachmentProgress: NSObject, UploadProgress, @unchecked Sendable {
    @MainActor private(set) var sent: Int64 = 0

    func onProgress(sent: Int64) {
        Task { @MainActor [weak self] in
            guard let self, sent > self.sent else { return }
            self.sent = sent
        }
    }
}

/// A draft holds the location, not an open file or a copy of its contents.
struct AttachmentFile: Sendable, Equatable {
    let url: URL
    let size: Int64
    let modified: Date?

    /// The nonisolated async call opens and closes on the cooperative pool. Kotlin requests
    /// chunks sequentially on its IO dispatcher and stops requesting them before returning.
    func upload(to store: SessionStore, projectID: String?, name: String, mimeType: String, progress: AttachmentProgress) async throws -> Attachment {
        try Task.checkCancellation()
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard try handle.seekToEnd() == UInt64(size) else { throw CocoaError(.fileReadCorruptFile) }
        if let modified {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            guard attributes[.modificationDate] as? Date == modified else { throw CocoaError(.fileReadCorruptFile) }
        }
        let reader = Reader(handle: handle, name: name, mimeType: mimeType, size: size)
        try Task.checkCancellation()
        return try await store.uploadFile(file: reader, projectId: projectID, progress: progress)
    }

    private final class Reader: NSObject, UploadableFile {
        let handle: FileHandle
        let name: String
        let mimeType: String
        let size: Int64

        init(handle: FileHandle, name: String, mimeType: String, size: Int64) {
            self.handle = handle
            self.name = name
            self.mimeType = mimeType
            self.size = size
        }

        func readChunk(offset: Int64, count: Int32) -> KotlinByteArray? {
            let length = Int64(count)
            guard offset >= 0, length > 0, length <= BudgetsKt.FILE_BUDGET_ATTACHMENT_CHUNK_BYTES, offset <= size - length else { return nil }
            return autoreleasepool {
                do {
                    try handle.seek(toOffset: UInt64(offset))
                    guard let data = try handle.read(upToCount: Int(count)), data.count == Int(count) else { return nil }
                    return byteArrayFromData(data: data)
                } catch { return nil }
            }
        }
    }
}
