import SwiftUI
import UIKit
import RiffetKit

/// Sizes that transcript content only learns after it loads or renders — images, formulas,
/// scrollable tool output. A row that scrolls back in (its cell, and so its view state, was
/// reused meanwhile) starts at the size it settled to, so heights do not change mid-scroll.
@MainActor
final class ConversationLayoutMemo {
    static let shared = ConversationLayoutMemo()

    /// How an image reserves its space. Decided once per image for this launch.
    enum ImageShape: Equatable {
        /// Width over height, known before loading: the frame is exact from the first frame.
        case aspect(CGFloat)
        /// Unknown until loaded: a fixed box the picture is fitted into once it arrives.
        case box
    }

    private static let aspectsKey = "riffet.ios.conversation.imageAspects"
    private static let aspectLimit = 2_000
    private var heights: [String: CGFloat] = [:]
    private var shapes: [String: ImageShape] = [:]
    private var attachmentMetadata: [String: Attachment] = [:]
    /// Aspects persisted by earlier launches. Aspects learned in this launch are saved for the
    /// next one but not used now: an image already shown boxed stays boxed until relaunch.
    private let savedAspects: [String: Double]
    private var learnedAspects: [String: Double]
    private var saveScheduled = false
    private final class Picture {
        let image: UIImage
        let expires: Date
        init(_ image: UIImage, expires: Date) { self.image = image; self.expires = expires }
    }
    private let images: NSCache<NSString, Picture> = CacheRegistry.cache("conversation.images", bytes: CacheRegistry.Budget.images)

    private init() {
        let stored = AppStateDefaults.object(forKey: Self.aspectsKey) as? [String: Double] ?? [:]
        savedAspects = stored
        learnedAspects = stored
    }

    /// Server metadata of an attachment the timeline knows only by id, kept for this launch.
    func metadata(attachment id: String) -> Attachment? { attachmentMetadata[id] }
    func setMetadata(_ metadata: Attachment, attachment id: String) {
        if attachmentMetadata.count > 1_024 { attachmentMetadata.removeAll(keepingCapacity: true) }
        attachmentMetadata[id] = metadata
    }

    func height(_ key: String) -> CGFloat? { heights[key] }
    func setHeight(_ height: CGFloat, for key: String) {
        guard height > 0 else { return }
        if heights.count > 4_096 { heights.removeAll(keepingCapacity: true) }
        heights[key] = height
    }

    func imageShape(_ key: String, pixelSize: CGSize?) -> ImageShape {
        if let decided = shapes[key] { return decided }
        let shape: ImageShape
        if let pixelSize, pixelSize.width > 0, pixelSize.height > 0 { shape = .aspect(pixelSize.width / pixelSize.height) }
        else if let aspect = savedAspects[key], aspect > 0 { shape = .aspect(aspect) }
        else { shape = .box }
        if shapes.count > 4_096 { shapes.removeAll(keepingCapacity: true) }
        shapes[key] = shape
        return shape
    }

    func clearImages() {
        images.removeAllObjects()
        attachmentMetadata.removeAll()
    }

    func image(_ key: String) -> UIImage? {
        guard let value = images.object(forKey: key as NSString), value.expires > Date() else { return nil }
        return value.image
    }

    func store(_ image: UIImage, for key: String, expires: Date = .distantFuture, aspectKey: String? = nil) {
        let pixels = image.size.width * image.size.height * image.scale * image.scale
        let cost = Int(pixels * 4)
        if cost <= CacheRegistry.Budget.images {
            images.setObject(Picture(image, expires: expires), forKey: key as NSString, cost: cost)
        }
        guard let key = aspectKey, image.size.width > 0, image.size.height > 0 else { return }
        let aspect = Double(image.size.width / image.size.height)
        guard learnedAspects[key].map({ abs($0 - aspect) > 0.001 }) ?? true else { return }
        if learnedAspects.count >= Self.aspectLimit { learnedAspects.removeAll(keepingCapacity: true) }
        learnedAspects[key] = aspect
        scheduleSave()
    }

    private func scheduleSave() {
        guard !saveScheduled else { return }
        saveScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self else { return }
            self.saveScheduled = false
            AppStateDefaults.store.set(self.learnedAspects, forKey: Self.aspectsKey)
        }
    }

    /// A stable key for an image source; inline `data:` sources are hashed rather than stored.
    static func imageKey(source: String, attachmentID: String?, projectID: String) -> String {
        if let attachmentID { return "attachment:" + attachmentID }
        guard source.hasPrefix("data:") || source.utf8.count > 256 else { return projectID + "|" + source }
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in source.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
        return "data:\(source.utf8.count):" + String(hash, radix: 16)
    }
}

/// A recorded pixel size, when both dimensions are present.
func conversationPixelSize(_ width: Double?, _ height: Double?) -> CGSize? {
    guard let width, let height, width > 0, height > 0 else { return nil }
    return CGSize(width: width, height: height)
}

/// Lays an image out at a height known before it loads: the exact aspect when known, else a
/// fixed box. Respects both its configured bounds and any parent height proposal so a folded
/// tool preview can never overflow onto the row above it.
struct ConversationImageFrame: Layout {
    let shape: ConversationLayoutMemo.ImageShape
    var alignment: HorizontalAlignment = .center
    var maxHeight: CGFloat = ConversationImageFrame.maximumHeight
    var maxWidth: CGFloat? = nil
    static let maximumHeight: CGFloat = 300
    static let boxHeight: CGFloat = 220

    init(
        shape: ConversationLayoutMemo.ImageShape,
        trailing: Bool = false,
        alignment: HorizontalAlignment? = nil,
        maxHeight: CGFloat = ConversationImageFrame.maximumHeight,
        maxWidth: CGFloat? = nil
    ) {
        self.shape = shape
        self.alignment = alignment ?? (trailing ? .trailing : .center)
        self.maxHeight = maxHeight
        self.maxWidth = maxWidth
    }

    private func size(width: CGFloat, heightCap: CGFloat) -> CGSize {
        let cap = max(1, min(maxHeight, heightCap))
        let w = maxWidth.map { min(width, $0) } ?? width
        switch shape {
        case let .aspect(aspect):
            let height = min(cap, w / max(aspect, 0.01))
            return CGSize(width: min(w, height * aspect), height: height)
        case .box:
            return CGSize(width: w, height: min(min(Self.boxHeight, cap), w * 0.75))
        }
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.map { $0.isFinite ? $0 : 320 } ?? 320
        let heightCap = proposal.height.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? maxHeight
        return CGSize(width: width, height: size(width: width, heightCap: heightCap).height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let heightCap = bounds.height.isFinite && bounds.height > 0 ? bounds.height : maxHeight
        let fitted = size(width: bounds.width, heightCap: heightCap)
        for subview in subviews {
            let offered = ProposedViewSize(fitted)
            let measured = subview.sizeThatFits(offered)
            let width = min(fitted.width, measured.width)
            let height = min(fitted.height, measured.height)
            let x: CGFloat
            switch alignment {
            case .leading: x = bounds.minX
            case .trailing: x = bounds.maxX - width
            default: x = bounds.midX - width / 2
            }
            subview.place(at: CGPoint(x: x, y: bounds.minY), anchor: .topLeading, proposal: ProposedViewSize(width: width, height: height))
        }
    }
}

/// Wraps items into right-aligned rows (used for user attachment tiles and file chips).
struct TrailingWrapLayout: Layout {
    var spacing: CGFloat = 6

    private struct Row {
        var indices: [Int] = []
        var sizes: [CGSize] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func rows(for subviews: Subviews, maxWidth: CGFloat) -> [Row] {
        var result: [Row] = []
        var current = Row()
        let offered = ProposedViewSize(width: maxWidth, height: nil)
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(offered)
            let extra = current.indices.isEmpty ? size.width : spacing + size.width
            if !current.indices.isEmpty && current.width + extra > maxWidth {
                result.append(current)
                current = Row()
            }
            current.indices.append(index)
            current.sizes.append(size)
            current.width += current.indices.count == 1 ? size.width : spacing + size.width
            current.height = max(current.height, size.height)
        }
        if !current.indices.isEmpty { result.append(current) }
        return result
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width.map { $0.isFinite ? $0 : 320 } ?? 320
        let built = rows(for: subviews, maxWidth: maxWidth)
        let height = built.reduce(0) { $0 + $1.height } + CGFloat(max(0, built.count - 1)) * spacing
        let width = built.map(\.width).max() ?? 0
        return CGSize(width: min(maxWidth, width), height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let built = rows(for: subviews, maxWidth: bounds.width)
        var y = bounds.minY
        for row in built {
            var x = bounds.maxX - row.width
            for (offset, index) in row.indices.enumerated() {
                let size = row.sizes[offset]
                let itemY = y + (row.height - size.height) / 2
                subviews[index].place(at: CGPoint(x: x, y: itemY), anchor: .topLeading, proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }
}

/// Right-aligned user attachments: single image capped at 240pt long edge; multiple images pack into 76pt tiles.
struct ConversationUserAttachments: View {
    let workbench: Workbench
    let projectID: String
    let attachments: [UserAttachment]
    @Environment(\.palette) private var palette
    private static let singleLongEdge: CGFloat = 240
    private static let multiTileSize: CGFloat = 76

    private func knownMetadata(for id: String) -> Attachment? {
        let key = workbench.resources.transcriptImages.attachmentKey(workbench.resources.attachmentURL(id)?.absoluteString ?? id)
        return ConversationLayoutMemo.shared.metadata(attachment: key)
    }

    private func isImageOrUnresolved(_ attachment: UserAttachment) -> Bool {
        if let id = attachment.id, let known = knownMetadata(for: id) {
            let mime = known.mimeType.lowercased()
            return mime.hasPrefix("image/") && mime != "image/svg+xml"
        }
        return conversationAttachmentIsImage(attachment) || (attachment.id != nil && (attachment.name == attachment.id || (attachment.mimeType == nil && attachment.type == nil)))
    }

    private func attachmentIdentity(_ attachment: UserAttachment, index: Int) -> String {
        if let id = attachment.id { return "id:" + id }
        if let path = attachment.path { return "path:" + path }
        return "idx:\(index):\(attachment.name)"
    }

    var body: some View {
        let tileSize: CGFloat? = attachments.filter(isImageOrUnresolved).count > 1 ? Self.multiTileSize : nil
        TrailingWrapLayout(spacing: 6) {
            ForEach(Array(attachments.enumerated()), id: \.offset) { index, attachment in
                Group {
                    if let id = attachment.id {
                        let known = knownMetadata(for: id)
                        let knownIsImage = known.map {
                            let mime = $0.mimeType.lowercased()
                            return mime.hasPrefix("image/") && mime != "image/svg+xml"
                        } ?? false
                        if !conversationAttachmentIsImage(attachment), known == nil, attachment.name == id || (attachment.mimeType == nil && attachment.type == nil) {
                            ConversationUnresolvedAttachment(workbench: workbench, projectID: projectID, id: id, name: attachment.name, tileSize: tileSize, singleLongEdge: Self.singleLongEdge)
                        } else if conversationAttachmentIsImage(attachment) || knownIsImage {
                            let label = (attachment.name == id ? known?.name : nil) ?? attachment.name
                            let size = conversationPixelSize(attachment.width?.doubleValue, attachment.height?.doubleValue)
                                ?? conversationPixelSize(known?.width?.doubleValue, known?.height?.doubleValue)
                            ConversationImage(workbench: workbench, projectID: projectID, source: "", label: label, attachmentID: id, pixelSize: size, trailing: true, maxHeight: Self.singleLongEdge, maxWidth: Self.singleLongEdge, tileSize: tileSize)
                        } else {
                            let label = (attachment.name == id ? known?.name : nil) ?? attachment.name
                            ConversationAttachmentLink(workbench: workbench, id: id, name: label, mimeType: attachment.mimeType ?? known?.mimeType)
                        }
                    } else if let path = attachment.path, conversationAttachmentIsImage(attachment) {
                        ConversationImage(workbench: workbench, projectID: projectID, source: path, label: attachment.name, pixelSize: conversationPixelSize(attachment.width?.doubleValue, attachment.height?.doubleValue), trailing: true, maxHeight: Self.singleLongEdge, maxWidth: Self.singleLongEdge, tileSize: tileSize)
                    } else { Label(attachment.name, systemImage: "paperclip").riffetFont(.caption).foregroundStyle(palette.fg3) }
                }
                .id(attachmentIdentity(attachment, index: index))
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}
