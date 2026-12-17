import AppKit
import CryptoKit
import Foundation
import RiffetKit

/// A file picked, dropped or pasted into a composer, ready for upload.
final class PickedFile: NSObject, UploadableAttachment {
    let name: String
    let mimeType: String
    let bytes: KotlinByteArray
    /// The same bytes, for the image viewer to open before the upload finishes.
    let data: Data
    let width: KotlinInt?
    let height: KotlinInt?
    let preview: NSImage?
    let source: AttachmentFile?
    var progress = AttachmentProgress()

    /// The picked bytes' digest, kept after they are released so the same file dropped again
    /// still counts once.
    let digest: SHA256Digest?

    init(name: String, mimeType: String, data: Data, width: Int?, height: Int?, preview: NSImage?, source: AttachmentFile? = nil) {
        self.source = source
        self.name = name
        self.mimeType = mimeType
        self.data = data
        self.bytes = byteArrayFromData(data: data)
        self.width = width.map { KotlinInt(int: Int32($0)) }
        self.height = height.map { KotlinInt(int: Int32($0)) }
        self.preview = preview
        digest = data.isEmpty ? nil : SHA256.hash(data: data)
    }

    private init(releasing file: PickedFile) {
        source = file.source
        name = file.name
        mimeType = file.mimeType
        data = Data()
        bytes = byteArrayFromData(data: Data())
        width = file.width
        height = file.height
        preview = file.preview
        digest = file.digest
    }

    /// The same file without its bytes, once the server has them.
    func withoutBytes() -> PickedFile { PickedFile(releasing: self) }

    func sameContent(as other: PickedFile) -> Bool {
        if let source { return source == other.source }
        guard let digest, let otherDigest = other.digest else { return false }
        return digest == otherDigest
    }
}
