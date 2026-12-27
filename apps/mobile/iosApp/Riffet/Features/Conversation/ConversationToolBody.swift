import SwiftUI
import RiffetKit

/// The header already contains the non-diff blocks. Build aligned file hunks only for
/// visible details, never when UIKit fits a row or the plan summarizes a folded group.
struct ConversationToolBody: View {
    let item: TimelineItemTool
    let header: ToolPresentation
    let workbench: Workbench
    let projectID: String
    let active: Bool
    let hasToolHeader: Bool
    @Environment(\.transcriptLoadState) private var loads
    @State private var resolved: Entry?

    private final class Entry {
        let key: String
        let item: TimelineItemTool
        let value: ToolPresentation
        init(_ key: String, _ item: TimelineItemTool, _ value: ToolPresentation) {
            self.key = key
            self.item = item
            self.value = value
        }
    }

    private static let cache: NSCache<NSString, Entry> = CacheRegistry.cache("conversation.toolPresentations", bytes: CacheRegistry.Budget.toolPresentations, count: 96)

    var body: some View {
        if header.blocks.contains(where: { $0 is ToolBlockDiff }) {
            let root = workbench.projectRoot(projectID)
            let key = "\(ObjectIdentifier(item))|\(root ?? "")|\(active)|\(AppLocalization.shared.language)"
            let cached = resolved?.key == key ? resolved : Self.cache.object(forKey: key as NSString)
            if let entry = cached {
                details(entry.value)
            } else {
                let allowed = loads?.allowed ?? true
                Color.clear.frame(height: TranscriptRowMetrics.rowHeight)
                    .task(id: allowed ? key : nil) {
                        guard allowed, !Task.isCancelled,
                              let (value, cost) = await ToolDiffBuilder.shared.prepare(item, root: root, stale: !active),
                              !Task.isCancelled else { return }
                        let entry = Entry(key, item, value)
                        Self.cache.setObject(entry, forKey: key as NSString, cost: cost)
                        resolved = entry
                    }
            }
        } else {
            details(header)
        }
    }

    private func details(_ value: ToolPresentation) -> some View {
        ConversationToolDetails(item: item, tool: value, workbench: workbench, projectID: projectID, hasToolHeader: hasToolHeader)
    }
}

/// Serialize expensive diff construction; a cancelled queued cell does no work.
private actor ToolDiffBuilder {
    static let shared = ToolDiffBuilder()

    func prepare(_ item: TimelineItemTool, root: String?, stale: Bool) -> (ToolPresentation, Int)? {
        guard !Task.isCancelled else { return nil }
        let value = toolPresentation(item: item, root: root, stale: stale)
        var cost = (value.command?.utf16.count ?? 0) * 2 + 1_024
        for block in value.blocks {
            switch onEnum(of: block) {
            case let .text(text): cost += text.text.utf16.count * 4
            case let .diff(diff): cost += (diff.before.utf16.count + diff.after.utf16.count) * 8
            case let .image(image): cost += (image.image.dataUrl?.utf16.count ?? 0) * 2
            default: break
            }
        }
        return (value, cost)
    }
}
