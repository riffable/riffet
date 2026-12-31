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

/// Constrains a trailing-aligned child (user message bubble, quote strip) to `min(proposedWidth * ratio, maxWidth)`
/// without `GeometryReader`, preserving exact single-pass `sizeThatFits` for UIKit/LazyVStack cells.
struct TrailingBubbleLayout: Layout {
    var ratio: CGFloat = 0.84
    var maxWidth: CGFloat = 600
    var minWidth: CGFloat = 44

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let subview = subviews.first else { return .zero }
        let available = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 340
        let limit = max(minWidth, min(available * ratio, maxWidth))
        let measured = subview.sizeThatFits(ProposedViewSize(width: limit, height: nil))
        return CGSize(width: available, height: measured.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let subview = subviews.first else { return }
        let limit = max(minWidth, min(bounds.width * ratio, maxWidth))
        let measured = subview.sizeThatFits(ProposedViewSize(width: limit, height: nil))
        let width = min(limit, max(minWidth, measured.width))
        subview.place(at: CGPoint(x: bounds.maxX - width, y: bounds.minY), anchor: .topLeading, proposal: ProposedViewSize(width: width, height: measured.height))
    }
}

/// Semantic SF Symbol for a non-image file attachment across the 8 design-spec categories (§5.2).
func conversationFileSymbol(name: String, mimeType: String?) -> String {
    let ext = (name as NSString).pathExtension.lowercased()
    let mime = mimeType?.lowercased() ?? ""
    if ext == "pdf" || mime == "application/pdf" { return "doc.richtext" }
    if ["csv", "tsv", "xls", "xlsx", "numbers", "ods"].contains(ext) || mime.contains("csv") || mime.contains("spreadsheet") || mime.contains("excel") {
        return "tablecells"
    }
    if [
        "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs", "kt", "kts", "java", "py", "rs", "go",
        "c", "h", "cpp", "hpp", "cc", "cs", "rb", "php", "sh", "bash", "zsh", "fish",
        "json", "yaml", "yml", "toml", "xml", "html", "htm", "css", "scss", "less", "sql",
        "gradle", "pbxproj", "dockerfile", "makefile", "lua", "r", "m", "mm", "vue", "svelte",
    ].contains(ext) || mime.contains("json") || mime.contains("javascript") || mime.contains("xml") {
        return "chevron.left.forwardslash.chevron.right"
    }
    if ["md", "markdown", "txt", "rtf", "doc", "docx", "pages", "odt", "log"].contains(ext) || mime.hasPrefix("text/") {
        return "doc.text"
    }
    if ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "dmg", "pkg", "jar", "war"].contains(ext) || mime.contains("zip") || mime.contains("compressed") || mime.contains("archive") {
        return "doc.zipper"
    }
    if ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aiff", "wma"].contains(ext) || mime.hasPrefix("audio/") {
        return "waveform"
    }
    if ["mp4", "mov", "m4v", "mkv", "avi", "webm", "wmv", "flv"].contains(ext) || mime.hasPrefix("video/") {
        return "film"
    }
    return "doc"
}

/// Formatted `EXT · 体积` metadata line for a structured file card.
func conversationFileMeta(name: String, size: Int64?) -> String {
    let ext = (name as NSString).pathExtension.uppercased()
    let sizeText = size.flatMap { $0 > 0 ? ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) : nil }
    return [ext.isEmpty ? nil : ext, sizeText].compactMap { $0 }.joined(separator: " · ")
}

/// Extracts leading `> ` quote blocks from a user message. When no non-blank body remains, keeps
/// the original text untouched so quote-only prompts still render inside a bubble.
func conversationSplitLeadingQuotes(_ text: String) -> (quotes: [String], body: String) {
    let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    var quotes: [String] = []
    var index = 0
    func isQuoteLine(_ line: String) -> Bool {
        line == ">" || line.hasPrefix("> ")
    }
    while index < lines.count && isQuoteLine(lines[index]) {
        var quote: [String] = []
        while index < lines.count && isQuoteLine(lines[index]) {
            let line = lines[index]
            quote.append(line.hasPrefix("> ") ? String(line.dropFirst(2)) : "")
            index += 1
        }
        quotes.append(quote.joined(separator: "\n"))
        while index < lines.count && lines[index].trimmingCharacters(in: .whitespaces).isEmpty {
            index += 1
        }
    }
    guard !quotes.isEmpty else { return ([], text) }
    let body = index < lines.count ? lines[index...].joined(separator: "\n") : ""
    guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return ([], text) }
    return (quotes, body)
}

/// Shared 44pt two-line structured file card for both sent user messages and composer drafts (§5.2).
struct ConversationFileCardSurface<Trailing: View>: View {
    let name: String
    var mimeType: String? = nil
    let subtitle: String
    var subtitleDanger = false
    @ViewBuilder let trailing: () -> Trailing
    @Environment(\.palette) private var palette

    init(
        name: String,
        mimeType: String? = nil,
        subtitle: String,
        subtitleDanger: Bool = false,
        @ViewBuilder trailing: @escaping () -> Trailing
    ) {
        self.name = name
        self.mimeType = mimeType
        self.subtitle = subtitle
        self.subtitleDanger = subtitleDanger
        self.trailing = trailing
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
        HStack(spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius, style: .continuous)
                    .fill(palette.press)
                Image(systemName: conversationFileSymbol(name: name, mimeType: mimeType))
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg2)
            }
            .frame(width: 28, height: 28)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 1) {
                Text(name)
                    .riffetFont(.caption, weight: .medium)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if !subtitle.isEmpty {
                    Text(subtitle)
                        .riffetFont(.meta)
                        .monospacedDigit()
                        .foregroundStyle(subtitleDanger ? palette.danger : palette.fg3)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            trailing()
        }
        .padding(.horizontal, RiffetMetrics.floatingGap)
        .frame(minWidth: 160, maxWidth: 220, minHeight: 44, maxHeight: 44, alignment: .leading)
        .background(palette.bgSubtle, in: shape)
        .overlay {
            shape.strokeBorder(palette.line, lineWidth: 1)
                .allowsHitTesting(false)
        }
    }
}

extension ConversationFileCardSurface where Trailing == EmptyView {
    init(name: String, mimeType: String? = nil, subtitle: String, subtitleDanger: Bool = false) {
        self.init(name: name, mimeType: mimeType, subtitle: subtitle, subtitleDanger: subtitleDanger, trailing: { EmptyView() })
    }
}

/// Right-aligned layered user attachments (§5.1 & §5.2): image gallery row(s) separated from
/// non-image file cards by 8pt. Images tier as 1 (240pt), 2–3 (96×96), 4–6 (80/72×80/72, 3 cols),
/// and >6 with a `+N` overlay on the 6th tile.
struct ConversationUserAttachments: View {
    let workbench: Workbench
    let projectID: String
    let attachments: [UserAttachment]
    @Environment(\.palette) private var palette
    @Environment(\.padLayout) private var padLayout
    @State private var showAllImages = false
    @State private var showAllFiles = false
    private static let singleLongEdge: CGFloat = 240

    private func knownMetadata(for id: String) -> Attachment? {
        let key = workbench.resources.transcriptImages.attachmentKey(workbench.resources.attachmentURL(id)?.absoluteString ?? id)
        return ConversationLayoutMemo.shared.metadata(attachment: key)
    }

    private func isImageOrUnresolved(_ attachment: UserAttachment) -> Bool {
        if let id = attachment.id {
            if let known = knownMetadata(for: id) {
                let mime = known.mimeType.lowercased()
                return mime.hasPrefix("image/") && mime != "image/svg+xml"
            }
            if !conversationAttachmentIsImage(attachment), attachment.name == id || (attachment.mimeType == nil && attachment.type == nil) {
                return true
            }
        }
        return conversationAttachmentIsImage(attachment)
    }

    private func attachmentIdentity(_ attachment: UserAttachment, index: Int) -> String {
        if let id = attachment.id { return "id:" + id }
        if let path = attachment.path { return "path:" + path }
        return "idx:\(index):\(attachment.name)"
    }

    var body: some View {
        let imageAttachments = attachments.filter(isImageOrUnresolved)
        let fileAttachments = attachments.filter { !isImageOrUnresolved($0) }
        VStack(alignment: .trailing, spacing: 8) {
            if !imageAttachments.isEmpty {
                imageGallery(imageAttachments)
            }
            if !fileAttachments.isEmpty {
                fileCards(fileAttachments)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    @ViewBuilder
    private func imageGallery(_ images: [UserAttachment]) -> some View {
        let count = images.count
        let visibleImages = (count > 6 && !showAllImages) ? Array(images.prefix(6)) : images
        let overflow = count > 6 && !showAllImages ? count - 6 : 0
        let compactTile: CGFloat = (padLayout.width > 0 && padLayout.width < 360) ? 72 : 80
        let tileSize: CGFloat? = count == 1 ? nil : (count <= 3 ? 96 : compactTile)
        let spacing: CGFloat = count >= 4 ? 4 : 8
        let gridMaxWidth: CGFloat? = count >= 4 ? compactTile * 3 + spacing * 2 : nil

        VStack(alignment: .trailing, spacing: 4) {
            TrailingWrapLayout(spacing: spacing) {
                ForEach(Array(visibleImages.enumerated()), id: \.offset) { index, attachment in
                    let isOverflowTile = overflow > 0 && index == 5
                    imageItem(attachment, tileSize: tileSize)
                        .id(attachmentIdentity(attachment, index: index))
                        .overlay {
                            if let tileSize {
                                let tileShape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
                                ZStack {
                                    tileShape.strokeBorder(palette.line, lineWidth: 0.5)
                                        .allowsHitTesting(false)
                                    if isOverflowTile {
                                        Button { showAllImages = true } label: {
                                            ZStack {
                                                tileShape.fill(Color.black.opacity(0.55))
                                                Text("+\(overflow)")
                                                    .riffetFont(.headline, weight: .semibold)
                                                    .monospacedDigit()
                                                    .foregroundStyle(.white)
                                            }
                                            .frame(width: tileSize, height: tileSize)
                                            .contentShape(tileShape)
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel(String(localized: "查看其余 \(overflow) 张图片", bundle: .riffet))
                                    }
                                }
                            }
                        }
                }
            }
            .frame(maxWidth: gridMaxWidth ?? .infinity, alignment: .trailing)

            if count > 6 && showAllImages {
                Button { showAllImages = false } label: {
                    Text(String(localized: "收起图片", bundle: .riffet))
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
            }
        }
    }

    @ViewBuilder
    private func imageItem(_ attachment: UserAttachment, tileSize: CGFloat?) -> some View {
        if let id = attachment.id {
            let known = knownMetadata(for: id)
            let knownIsImage = known.map {
                let mime = $0.mimeType.lowercased()
                return mime.hasPrefix("image/") && mime != "image/svg+xml"
            } ?? false
            if !conversationAttachmentIsImage(attachment), !knownIsImage, attachment.name == id || (attachment.mimeType == nil && attachment.type == nil) {
                ConversationUnresolvedAttachment(workbench: workbench, projectID: projectID, id: id, name: attachment.name, tileSize: tileSize, singleLongEdge: Self.singleLongEdge)
            } else {
                let label = (attachment.name == id ? known?.name : nil) ?? attachment.name
                let size = conversationPixelSize(attachment.width?.doubleValue, attachment.height?.doubleValue)
                    ?? conversationPixelSize(known?.width?.doubleValue, known?.height?.doubleValue)
                ConversationImage(workbench: workbench, projectID: projectID, source: "", label: label, attachmentID: id, pixelSize: size, trailing: true, maxHeight: Self.singleLongEdge, maxWidth: Self.singleLongEdge, tileSize: tileSize, outlined: tileSize == nil)
            }
        } else if let path = attachment.path {
            ConversationImage(workbench: workbench, projectID: projectID, source: path, label: attachment.name, pixelSize: conversationPixelSize(attachment.width?.doubleValue, attachment.height?.doubleValue), trailing: true, maxHeight: Self.singleLongEdge, maxWidth: Self.singleLongEdge, tileSize: tileSize, outlined: tileSize == nil)
        }
    }

    @ViewBuilder
    private func fileCards(_ files: [UserAttachment]) -> some View {
        let visibleFiles = (files.count > 4 && !showAllFiles) ? Array(files.prefix(4)) : files
        VStack(alignment: .trailing, spacing: 8) {
            ForEach(Array(visibleFiles.enumerated()), id: \.offset) { _, attachment in
                if let id = attachment.id {
                    let known = knownMetadata(for: id)
                    let name = (attachment.name == id ? known?.name : nil) ?? attachment.name
                    ConversationAttachmentLink(workbench: workbench, id: id, name: name, mimeType: attachment.mimeType ?? known?.mimeType, size: known?.size)
                } else {
                    ConversationFileCardSurface(
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        subtitle: conversationFileMeta(name: attachment.name, size: nil)
                    )
                }
            }
            if files.count > 4 {
                Button { showAllFiles.toggle() } label: {
                    Text(showAllFiles ? String(localized: "收起文件", bundle: .riffet) : String(localized: "还有 \(files.count - 4) 个文件", bundle: .riffet))
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// Responsive user message bubble (84% up to 600pt, min 44pt) with 8-line default folding (§3.1 & §3.2).
struct ConversationUserBubble: View {
    let itemKey: String
    let rawText: String
    let attributed: AttributedString
    let isOtherSender: Bool
    let forceExpand: Bool
    let padLayout: PadLayout
    @Environment(\.palette) private var palette
    @Environment(\.conversationDisclosureState) private var disclosureState
    @Environment(\.conversationReadAction) private var readAction
    @ScaledMetric(relativeTo: .body) private var fontSize = RiffetTranscript.proseSize
    @State private var localExpanded = false

    private var expandKey: String { "user-expand." + itemKey }
    private var isExpanded: Bool {
        get { forceExpand || (disclosureState?[expandKey] ?? localExpanded) }
        nonmutating set {
            if let disclosureState { disclosureState[expandKey] = newValue }
            else { localExpanded = newValue }
        }
    }

    private var estimatedInnerWidth: CGFloat {
        let sceneWidth = padLayout.width > 0 ? padLayout.width : 390
        let chrome = padLayout.sidebarInset + (padLayout.inspectorDocked ? RiffetMetrics.detailsWidth : 0)
        let columnWidth = min(max(240, sceneWidth - chrome), RiffetMetrics.readingWidth) - 2 * RiffetMetrics.pageInset
        return max(44, min(columnWidth * 0.84, 600) - 28)
    }

    private var isCollapsible: Bool {
        let newlineCount = rawText.reduce(into: 0) { if $1 == "\n" { $0 += 1 } }
        guard rawText.count >= 120 || newlineCount >= 9 else { return false }
        let font = RiffetSans.uiFont(size: fontSize)
        let layout = TextLayout(NSAttributedString(string: rawText, attributes: [.font: font]), width: estimatedInnerWidth)
        let glyphs = layout.manager.glyphRange(for: layout.container)
        var lines = 0
        layout.manager.enumerateLineFragments(forGlyphRange: glyphs) { _, _, _, _, _ in lines += 1 }
        return lines >= 10
    }

    var body: some View {
        let bubbleFill = isOtherSender ? palette.accentSoft : palette.bgBubble
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius + RiffetSidePanes.subtitleGap / 2, style: .continuous)
        let collapsible = isCollapsible
        let collapsed = collapsible && !isExpanded

        TrailingBubbleLayout(ratio: 0.84, maxWidth: 600, minWidth: 44) {
            VStack(alignment: .trailing, spacing: 0) {
                Text(attributed)
                    .modifier(ConversationReadingFont())
                    .foregroundStyle(palette.fg)
                    .tint(palette.accent)
                    .lineLimit(collapsed ? 8 : nil)
                    .textSelection(.enabled)
                    .frame(alignment: .leading)
                    .mask {
                        if collapsed {
                            VStack(spacing: 0) {
                                Color.black
                                LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                                    .frame(height: 36)
                            }
                        } else {
                            Color.black
                        }
                    }
                if collapsible {
                    Button {
                        readAction()
                        isExpanded.toggle()
                    } label: {
                        Text(collapsed ? String(localized: "展开全部", bundle: .riffet) : String(localized: "收起", bundle: .riffet))
                            .riffetFont(.caption, weight: .medium)
                            .foregroundStyle(palette.fg2)
                            .frame(minHeight: RiffetMetrics.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(RiffetDimPressStyle())
                    .padding(.top, RiffetSidePanes.subtitleGap / 2)
                }
            }
            .padding(.horizontal, RiffetMetrics.chipInset)
            .padding(.top, RiffetSidePanes.barGap)
            .padding(.bottom, collapsible ? RiffetSidePanes.subtitleGap / 2 : RiffetSidePanes.barGap)
            .background(bubbleFill, in: shape)
            .overlay {
                if isOtherSender {
                    shape.strokeBorder(palette.accent.opacity(0.15), lineWidth: 1)
                        .allowsHitTesting(false)
                }
            }
        }
    }
}

/// Extracted leading `> ` quote strip shown right-aligned above the user message bubble (§5.4).
struct ConversationUserQuoteStrip: View {
    let text: String
    @Environment(\.palette) private var palette
    @State private var showFull = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
        TrailingBubbleLayout(ratio: 0.84, maxWidth: 600, minWidth: 44) {
            Button { showFull = true } label: {
                HStack(alignment: .top, spacing: 6) {
                    Capsule()
                        .fill(palette.lineStrong)
                        .frame(width: 2)
                    Image(systemName: "text.quote")
                        .riffetFont(.meta)
                        .foregroundStyle(palette.fg3)
                        .padding(.top, RiffetSidePanes.subtitleGap / 2)
                        .accessibilityHidden(true)
                    Text(text)
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, RiffetSidePanes.barGap)
                .padding(.vertical, RiffetTranscript.listItemGap)
                .background(palette.bgSubtle.opacity(0.6), in: shape)
                .overlay {
                    shape.strokeBorder(palette.line, lineWidth: 1)
                        .allowsHitTesting(false)
                }
            }
            .buttonStyle(RiffetDimPressStyle())
            .sheet(isPresented: $showFull) {
                NavigationStack {
                    ScrollView {
                        Text(text)
                            .modifier(ConversationReadingFont())
                            .foregroundStyle(palette.fg)
                            .textSelection(.enabled)
                            .padding(RiffetMetrics.pageInset)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .navigationTitle(String(localized: "引用内容", bundle: .riffet))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(String(localized: "完成", bundle: .riffet)) { showFull = false }
                        }
                        ToolbarItem(placement: .primaryAction) {
                            Button(String(localized: "复制", bundle: .riffet), systemImage: "doc.on.doc") {
                                UIPasteboard.general.string = text
                                showFull = false
                            }
                        }
                    }
                }
                .presentationDetents([.medium, .large])
            }
        }
    }
}
