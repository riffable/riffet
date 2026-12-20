import SwiftUI
import RiffetKit

struct ProjectFileHistory: View {
    private struct Target: Identifiable {
        let id = UUID()
        let api: RiffetApi
        let projectId: String
        let revisionId: String
        let path: String
        let currentId: String
    }

    let api: RiffetApi?
    let projectId: String
    let visible: Bool
    let revision: Int
    let onUndo: (Bool) -> Void
    @Environment(\.palette) private var palette
    @State private var history: FileHistoryPage?
    @State private var files: RevisionFilePage?
    @State private var diff: RevisionFileDiff?
    @State private var selected: FileHistoryRevision?
    @State private var base: FileHistoryRevision?
    @State private var path: String?
    @State private var pageCursor: String?
    @State private var fileCursor: String?
    @State private var latestId: String?
    @State private var error: String?
    @State private var undoTarget: Target?

    private var owner: String? { api?.targetServerId ?? api?.serverOf(objectId: projectId) }

    private var canUndo: Bool {
        guard let diff, let mode = diff.afterRef?.mode else { return false }
        return base == nil && history?.interruptedUndo == nil && diff.parentId != nil && !diff.gap &&
            diff.complete && !diff.binary && diff.status == "modified" && diff.beforeRef?.mode == mode &&
            (mode == "100644" || mode == "100755")
    }

    private var requestKey: String {
        let connection = api.map { ObjectIdentifier($0).hashValue } ?? 0
        return "\(connection)|\(owner ?? "")|\(projectId)|\(visible)|\(revision)|\(selected?.id ?? "")|\(base?.id ?? "")|\(path ?? "")|\(pageCursor ?? "")|\(fileCursor ?? "")"
    }

    var body: some View {
        VStack(spacing: 0) {
            if let selected {
                if let path {
                    DetailHeader(title: (path as NSString).lastPathComponent, subtitle: path, back: { self.path = nil }) {
                        if let api, let latestId, canUndo {
                            Button("Preview Undo") {
                                undoTarget = Target(api: api.forServer(serverId: owner), projectId: projectId,
                                                    revisionId: selected.id, path: path, currentId: latestId)
                            }
                                .buttonStyle(ChipButtonStyle())
                        }
                    }
                } else {
                    DetailHeader(title: "Version \(selected.sequence)", subtitle: base.map { "From version \($0.sequence)" }, back: { self.selected = nil; fileCursor = nil }) { EmptyView() }
                }
            }
            if let error {
                GitInlineError(message: error)
            } else if path != nil {
                if let diff {
                    if !diff.complete { ContentUnavailableView("Difference unavailable", icon: "doc") }
                    else if diff.binary { ContentUnavailableView(GitCopy.binaryFile, icon: "doc") }
                    else {
                        if diff.gap { GitFootnote(text: "Versions may be missing between captures") }
                        FullDiffView(before: diff.before ?? "", after: diff.after ?? "")
                    }
                } else { loading }
            } else if selected != nil {
                if let files { fileList(files) } else { loading }
            } else if let history {
                historyList(history)
            } else { loading }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: requestKey) { if visible { await load() } }
        .onChange(of: requestKey) { _, _ in undoTarget = nil }
        .onDisappear { undoTarget = nil }
        .onChange(of: api.map { ObjectIdentifier($0) }) { _, _ in
            history = nil
            files = nil
            diff = nil
            latestId = nil
        }
        .sheet(item: $undoTarget) { target in
            FileRevisionUndoSheet(api: target.api, projectId: target.projectId, revisionId: target.revisionId,
                                  path: target.path, currentId: target.currentId, requestId: target.id.uuidString,
                                  isCurrent: { undoTarget?.id == target.id }) { recorded in
                undoTarget = nil
                history = nil
                latestId = nil
                selected = nil
                path = nil
                pageCursor = nil
                fileCursor = nil
                onUndo(recorded)
            }
            .id(target.id)
        }
    }

    private var loading: some View {
        Spinner(size: .regular).frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func historyList(_ page: FileHistoryPage) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.xs) {
                if page.interruptedUndo != nil { GitFootnote(text: "Review the interrupted undo in Riffet Web") }
                if let base {
                    Button("Compare with version \(base.sequence) · Clear") { self.base = nil }
                        .buttonStyle(ChipButtonStyle())
                }
                ForEach(page.revisions, id: \.id) { version in
                    Button {
                        selected = version
                        files = nil
                    } label: {
                        HStack(spacing: Space.sm) {
                            Text(verbatim: "Version \(version.sequence)").font(RiffetFont.caption)
                            if !version.complete { GitMetaBadge(text: "Partial", tint: palette.warning) }
                            Spacer()
                            Text(verbatim: gitRelativeDate(version.createdAt)).font(RiffetFont.caption)
                        }
                        .padding(Space.sm)
                    }
                    .buttonStyle(HoverRowStyle())
                    .contextMenu {
                        Button("Set as Comparison Base") { base = version }
                    }
                }
                if page.revisions.isEmpty { ContentUnavailableView("No saved versions", icon: "clock") }
                if let cursor = page.nextCursor {
                    Button("Older Versions") { history = nil; pageCursor = cursor }.buttonStyle(ChipButtonStyle())
                }
                if pageCursor != nil {
                    Button("Newest Versions") { history = nil; pageCursor = nil }.buttonStyle(ChipButtonStyle())
                }
            }
            .padding(Space.sm)
        }
        .scrollTopFade()
    }

    private func fileList(_ page: RevisionFilePage) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if !page.complete { GitFootnote(text: "Incomplete version") }
                ForEach(page.files, id: \.path) { file in
                    Button {
                        diff = nil
                        path = file.path
                    } label: {
                        GitFileRow(path: file.path, letter: file.status == "created" ? "A" : file.status == "deleted" ? "D" : "M",
                                   added: file.added?.int64Value, removed: file.removed?.int64Value)
                    }
                    .buttonStyle(HoverRowStyle())
                }
                if page.files.isEmpty { ContentUnavailableView("No differences", icon: "doc") }
                if let cursor = page.nextCursor {
                    Button("More Files") { files = nil; fileCursor = cursor }.buttonStyle(ChipButtonStyle())
                }
                if fileCursor != nil {
                    Button("First Page") { files = nil; fileCursor = nil }.buttonStyle(ChipButtonStyle())
                }
            }
            .padding(Space.sm)
        }
        .scrollTopFade()
    }

    private func load() async {
        guard let api else { error = "Not connected"; return }
        error = nil
        do {
            if let selected, let path {
                let loaded = try await api.revisionFileDiff(projectId: projectId, revisionId: selected.id, baseId: base?.id, path: path)
                if !Task.isCancelled { diff = loaded }
            } else if let selected {
                let loaded = try await api.revisionFiles(projectId: projectId, revisionId: selected.id, baseId: base?.id, cursor: fileCursor)
                if !Task.isCancelled { files = loaded }
            } else {
                let page = try await api.fileHistory(projectId: projectId, cursor: pageCursor)
                if !Task.isCancelled {
                    history = page
                    if pageCursor == nil { latestId = page.revisions.first?.id }
                }
            }
        } catch {
            if !Task.isCancelled { self.error = gitMessage(error) }
        }
    }
}

private struct FileRevisionUndoSheet: View {
    let api: RiffetApi
    let projectId: String
    let revisionId: String
    let path: String
    let currentId: String
    let requestId: String
    let isCurrent: () -> Bool
    let onApplied: (Bool) -> Void
    @State private var preview: RevisionUndoPreview?
    @State private var previewReady = false
    @State private var error: String?
    @State private var applying = false

    private var canApply: Bool { preview != nil && previewReady && !applying }

    var body: some View {
        SheetScaffold(
            Text(verbatim: "Undo \(path)"),
            width: .content,
            surface: .flush,
            primary: SheetAction(verbatim: GitCopy.undo, kind: .danger, isEnabled: canApply) {
                Task { await apply() }
            },
            cancelTitle: "Cancel",
            busy: applying,
            content: {
                VStack {
                    if let error { GitInlineError(message: error) }
                    if let preview {
                        FullDiffView(before: preview.before, after: preview.after, onReady: { previewReady = true })
                    } else if error == nil { Spinner(size: .regular) }
                }
                .frame(maxWidth: .infinity, minHeight: 300, idealHeight: 560, maxHeight: .infinity)
            }
        )
        .interactiveDismissDisabled(applying)
        .task {
            guard preview == nil else { return }
            do {
                let loaded = try await api.previewRevisionUndo(projectId: projectId, revisionId: revisionId, path: path, currentId: currentId)
                if !Task.isCancelled && isCurrent() { preview = loaded }
            } catch {
                if !Task.isCancelled && isCurrent() { self.error = gitMessage(error) }
            }
        }
    }

    private func apply() async {
        guard let preview, canApply, isCurrent() else { return }
        applying = true
        defer { applying = false }
        do {
            let result = try await api.applyRevisionUndo(projectId: projectId, revisionId: revisionId, path: path,
                                                         currentId: currentId, preview: preview, requestId: requestId)
            if isCurrent() { onApplied(result.recorded?.boolValue == true) }
        } catch {
            if isCurrent() { self.error = gitMessage(error) }
        }
    }
}
