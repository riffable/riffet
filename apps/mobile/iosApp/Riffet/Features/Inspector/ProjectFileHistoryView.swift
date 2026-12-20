import SwiftUI
import RiffetKit

struct ProjectFileHistoryView: View {
    let model: GitPanelModel
    @State private var page: FileHistoryPage?
    @State private var cursor: String?
    @State private var base: FileHistoryRevision?
    @State private var error: String?
    @State private var retry = 0
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if let error {
                VStack {
                    ContentUnavailableView(gitText("File history unavailable"), systemImage: "clock", description: Text(verbatim: error))
                    Button(gitText("Refresh")) { retry += 1 }
                }
            } else if let page {
                if page.revisions.isEmpty && cursor == nil { ContentUnavailableView(gitText("No saved versions"), systemImage: "clock") }
                else { historyList(page) }
            } else { ProgressView() }
        }
        .task(id: "\(model.project.id)|\(cursor ?? "")|\(retry)") { await load() }
    }

    private func historyList(_ page: FileHistoryPage) -> some View {
        RiffetList {
            if let base {
                Section {
                    Button(gitText("Compare with version \(base.sequence) · Clear")) { self.base = nil }
                }
            }
            Section {
                ForEach(page.revisions, id: \.id) { version in
                    NavigationLink {
                        ProjectRevisionFilesView(model: model, revision: version, base: base)
                    } label: {
                        VStack(alignment: .leading) {
                            Text(verbatim: "Version \(version.sequence)").riffetFont(.body)
                            Text(verbatim: gitRelative(version.createdAt)).riffetFont(.caption).foregroundStyle(palette.fg3)
                            if !version.complete { Text(gitText("Partial")).riffetFont(.caption).foregroundStyle(palette.warning) }
                        }
                    }
                    .contextMenu {
                        Button(gitText("Set as Comparison Base")) { base = version }
                    }
                }
            }
            if page.nextCursor != nil || cursor != nil {
                Section {
                    if let next = page.nextCursor { Button(gitText("Older Versions")) { cursor = next } }
                    if cursor != nil { Button(gitText("Newest Versions")) { cursor = nil } }
                }
            }
        }
    }

    private func load() async {
        error = nil
        do {
            let loaded = try await model.api().fileHistory(projectId: model.project.id, cursor: cursor)
            if !Task.isCancelled { page = loaded }
        } catch {
            if !Task.isCancelled { self.error = gitMessage(error) }
        }
    }
}

private struct ProjectRevisionFilesView: View {
    let model: GitPanelModel
    let revision: FileHistoryRevision
    let base: FileHistoryRevision?
    @State private var page: RevisionFilePage?
    @State private var cursor: String?
    @State private var error: String?
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if let error {
                ContentUnavailableView(gitText("Version unavailable"), systemImage: "doc", description: Text(verbatim: error))
            } else if let page {
                if page.files.isEmpty && cursor == nil { ContentUnavailableView(gitText(page.complete ? "No differences" : "Incomplete version"), systemImage: "doc") }
                else { fileList(page) }
            } else { ProgressView() }
        }
        .navigationTitle(gitText("Version \(revision.sequence)"))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: cursor) {
            do {
                let loaded = try await model.api().revisionFiles(projectId: model.project.id, revisionId: revision.id, baseId: base?.id, cursor: cursor)
                if !Task.isCancelled { page = loaded; error = nil }
            } catch {
                if !Task.isCancelled { self.error = gitMessage(error) }
            }
        }
    }

    private func fileList(_ page: RevisionFilePage) -> some View {
        RiffetList {
            if let base {
                Section { Text(verbatim: "From version \(base.sequence)").riffetFont(.caption).foregroundStyle(palette.fg3) }
            }
            Section {
                ForEach(page.files, id: \.path) { file in
                    NavigationLink {
                        ProjectRevisionDiffView(model: model, revisionId: revision.id, baseId: base?.id, path: file.path)
                    } label: {
                        Text(verbatim: file.path).riffetFont(.body).lineLimit(1).truncationMode(.head)
                    }
                }
            } footer: {
                if !page.complete { Text(gitText("Incomplete version")) }
            }
            if page.nextCursor != nil || cursor != nil {
                Section {
                    if let next = page.nextCursor { Button(gitText("More Files")) { cursor = next } }
                    if cursor != nil { Button(gitText("First Page")) { cursor = nil } }
                }
            }
        }
    }
}

private struct ProjectRevisionDiffView: View {
    let model: GitPanelModel
    let revisionId: String
    let baseId: String?
    let path: String
    @State private var inspection: RevisionFileInspection?
    @State private var error: String?
    @State private var showingUndo = false
    @State private var undoFinished = false
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if let error {
                ContentUnavailableView(gitText("Difference unavailable"), systemImage: "doc", description: Text(verbatim: error))
            } else if let diff = inspection?.diff {
                if !diff.complete { ContentUnavailableView(gitText("Difference unavailable"), systemImage: "doc") }
                else if diff.binary { ContentUnavailableView(gitText("Binary file"), systemImage: "doc") }
                else {
                    VStack(spacing: 0) {
                        if diff.gap {
                            Text(gitText("Versions may be missing between captures"))
                                .riffetFont(.caption).foregroundStyle(palette.fg3).padding()
                        }
                        UnifiedDiffView(before: diff.before ?? "", after: diff.after ?? "")
                    }
                }
            } else { ProgressView() }
        }
        .navigationTitle((path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if inspection?.canPreviewUndo == true && !undoFinished {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(gitText("Preview Undo")) { showingUndo = true }
                }
            }
        }
        .riffetPanelSheet(isPresented: $showingUndo) {
            if let inspection {
                ProjectRevisionUndoView(inspection: inspection) { undoFinished = true }
                    .riffetTypeBoundary()
            }
        }
        .task(id: [model.project.id, revisionId, baseId ?? "", path]) {
            do {
                let loaded = try await model.api().inspectRevisionFile(projectId: model.project.id, revisionId: revisionId, baseId: baseId, path: path)
                if !Task.isCancelled { inspection = loaded }
            } catch {
                if !Task.isCancelled { self.error = gitMessage(error) }
            }
        }
    }
}
