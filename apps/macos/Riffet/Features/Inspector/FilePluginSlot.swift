import SwiftUI
import RiffetKit

// Encapsulates the plugin `file` view location slot for file previews (Web counterpart:
// `useFileViews` + `PluginView` in `apps/web/src/app/panels/FilesPanel.tsx`). Kept as an
// independent helper so `FilesPanel.swift` only needs two minimal hookup lines.

@MainActor
enum FilePluginSlot {
    /// Plugin `file` views matching [path] inside [project]. Files outside the project root are
    /// excluded, mirroring `useFileViews` on the web (`apps/web/src/app/panels/useSidebarViews.ts`).
    static func availableViews(for path: String, in workbench: Workbench, project: Project) -> [FileViewEntry] {
        guard !isFilePanelAbsolute(path) else { return [] }
        var facts = InspectorFacts(hasProject: true, hasSession: false)
        facts.projectTypes = workbench.projectTypes[project.id] ?? []
        facts.projectSystem = project.system
        if !project.isTaskWorkspace { facts.capabilities.insert("git") }
        return InspectorViewRegistry.fileViews(workbench.plugins, forPath: path, facts: facts)
    }

    /// Menu entries appended to a file preview's overflow menu to switch between the native preview
    /// and any matching plugin `file` views.
    static func menuEntries(
        views: [FileViewEntry],
        selectedViewId: String?,
        onSelect: @escaping (String?) -> Void
    ) -> [NativeMenuEntry] {
        var entries: [NativeMenuEntry] = []
        if selectedViewId != nil {
            entries.append(.item(String(localized: "返回预览"), symbol: "eye") {
                onSelect(nil)
            })
        }
        for view in views where view.id != selectedViewId {
            entries.append(.item(view.title, symbol: view.symbol) {
                onSelect(view.id)
            })
        }
        return entries
    }
}

/// Hosts an active plugin `file` view inside a file preview pane with a restrained bar to return
/// to the host's native preview.
struct FilePluginSlotHost: View {
    let entry: FileViewEntry
    let workbench: Workbench
    let project: Project
    let path: String
    let onReturnToPreview: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: Space.sm) {
                Image(icon: entry.symbol)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                Text(verbatim: entry.title)
                    .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Button("返回预览", action: onReturnToPreview)
                    .buttonStyle(ChipButtonStyle())
            }
            .padding(.horizontal, Space.md)
            .padding(.vertical, Space.xs)
            .background(palette.bg)
            PanelRule()
            entry.makeView(workbench, project, path)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}
