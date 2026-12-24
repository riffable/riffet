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
        let hunk: Int32?
    }

    let workbench: Workbench
    private var api: RiffetApi? { workbench.host.api }
    let projectId: String
    let visible: Bool
    let revision: Int
    @Binding var filter: String?
    var standalone = false
    let onFilesChanged: (GitNotice?) -> Void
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
    @State private var checked: Set<String> = []
    @State private var reviewing = false
    @State private var undoTarget: Target?
    @State private var busy = false
    @State private var copyRequests: [[String]: String] = [:]
    @State private var actionError: String?
    @State private var generation = 0

    private var owner: String? { api?.targetServerId ?? api?.serverOf(objectId: projectId) }

    private var canSelectFiles: Bool {
        base == nil && latestId != nil && history?.interruptedUndo == nil &&
        selected?.parentId != nil && files?.complete == true
    }

    private var canUndo: Bool {
        guard let diff, let mode = diff.afterRef?.mode else { return false }
        return base == nil && history?.interruptedUndo == nil && diff.parentId != nil && !diff.gap &&
            diff.complete && !diff.binary && diff.status == "modified" && diff.beforeRef?.mode == mode &&
            (mode == "100644" || mode == "100755")
    }

    private var requestKey: String {
        let connection = api.map { ObjectIdentifier($0).hashValue } ?? 0
        return "\(connection)|\(owner ?? "")|\(projectId)|\(visible)|\(revision)|\(generation)|\(filter ?? "")|\(selected?.id ?? "")|\(base?.id ?? "")|\(path ?? "")|\(pageCursor ?? "")|\(fileCursor ?? "")"
    }

    var body: some View {
        VStack(spacing: 0) {
            if let selected {
                if let path {
                    DetailHeader(title: (path as NSString).lastPathComponent, subtitle: path, back: { self.path = nil; if filter != nil { self.selected = nil } }) {
                        if let api, let latestId, canUndo {
                            let preview: (Int32?) -> Void = { hunk in
                                undoTarget = Target(api: api.forServer(serverId: owner), projectId: projectId,
                                                    revisionId: selected.id, path: path, currentId: latestId, hunk: hunk)
                            }
                            if selected.id == latestId, let hunks = diff?.hunks, hunks.count > 1 {
                                NativeMenuButton(entries: {
                                    [.item("Entire File") { preview(nil) }, .separator] +
                                    hunks.enumerated().map { i, h in
                                        .item("#\(i + 1) · +\(h.afterEnd - h.afterStart) −\(h.beforeEnd - h.beforeStart)") { preview(Int32(i)) }
                                    }
                                }) { Text(verbatim: "Preview Undo") }.buttonStyle(ChipButtonStyle())
                            } else {
                                Button("Preview Undo") { preview(nil) }.buttonStyle(ChipButtonStyle())
                            }
                        }
                    }
                } else {
                    DetailHeader(title: "Version \(selected.sequence)", subtitle: base.map { "From version \($0.sequence)" }, back: { self.selected = nil; fileCursor = nil }) {
                        if canSelectFiles && !checked.isEmpty {
                            Button("Preview Undo (\(checked.count))") { reviewing = true }
                                .buttonStyle(ChipButtonStyle())
                        }
                    }
                }
            }
            if selected == nil, let filter, !standalone {
                HStack {
                    Text(verbatim: filter).font(RiffetFont.caption).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Button { self.filter = nil } label: { Image(icon: "xmark") }
                        .buttonStyle(IconButtonStyle()).tip("清除筛选")
                }.padding(.horizontal, Space.sm)
            }
            if let actionError { GitInlineError(message: actionError) }
            if let error {
                GitInlineError(message: error)
                Button(GitCopy.refresh) { generation += 1 }.buttonStyle(ChipButtonStyle())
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
        .disabled(busy)
        .onChange(of: filter) { _, _ in resetHistory() }
        .task(id: requestKey) { if visible { await load() } }
        .onChange(of: selected?.id) { _, _ in checked = [] }
        .onChange(of: requestKey) { _, _ in undoTarget = nil; reviewing = false }
        .onDisappear { undoTarget = nil; reviewing = false }
        .sheet(isPresented: $reviewing) {
            if let api, let version = selected?.id, let head = latestId {
                let paths = checked.sorted()
                GroupUndoSheet(title: Text("撤销所选文件的改动"), isCurrent: {
                    reviewing && workbench.host.api === api && canSelectFiles && selected?.id == version && latestId == head
                }, prepare: {
                    try await api.prepareSelectedUndo(projectId: projectId, revisionId: version, currentId: head, paths: paths)
                }) { result in
                    reviewing = false
                    resetHistory()
                    onUndo(result.recorded?.boolValue == true)
                }
            }
        }
        .onChange(of: api.map { ObjectIdentifier($0) }) { _, _ in
            copyRequests.removeAll()
            resetHistory()
        }
        .sheet(item: $undoTarget) { target in
            FileRevisionUndoSheet(api: target.api, projectId: target.projectId, revisionId: target.revisionId,
                                  path: target.path, currentId: target.currentId, requestId: target.id.uuidString, hunk: target.hunk,
                                  isCurrent: { undoTarget?.id == target.id }) { recorded in
                undoTarget = nil
                resetHistory()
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
                if let pending = page.interruptedUndo {
                    Button(plain("Recover Interrupted Undo…")) { recover(pending.checkpointId) }
                        .buttonStyle(ChipButtonStyle())
                }
                if let base {
                    Button("Compare with version \(base.sequence) · Clear") { self.base = nil }
                        .buttonStyle(ChipButtonStyle())
                }
                ForEach(page.revisions, id: \.id) { version in
                    Button {
                        selected = version
                        path = filter
                        diff = nil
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
                        if version.complete {
                            Button(plain("New Project from Version…")) { fork(version.id) }
                        }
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
                    HStack(spacing: Space.xs) {
                        if canSelectFiles {
                            Toggle(isOn: Binding(get: { checked.contains(file.path) }, set: { on in
                                if on { checked.insert(file.path) } else { checked.remove(file.path) }
                            })) { EmptyView() }
                                .toggleStyle(.riffetCheckbox)
                                .accessibilityLabel(Text(verbatim: file.path))
                                .disabled(file.binary || file.status != "modified")
                        }
                        Button {
                            diff = nil
                            path = file.path
                        } label: {
                            GitFileRow(path: file.path, letter: file.status == "created" ? "A" : file.status == "deleted" ? "D" : "M",
                                       added: file.added?.int64Value, removed: file.removed?.int64Value)
                        }
                        .buttonStyle(HoverRowStyle())
                        .contextMenu {
                            Button(GitSection.fileHistory.title) { filter = file.path }
                        }
                    }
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

    private func resetHistory() {
        history = nil; selected = nil; base = nil; path = nil; diff = nil; files = nil
        pageCursor = nil; fileCursor = nil; latestId = nil; actionError = nil
        generation += 1
    }

    private func onUndo(_ recorded: Bool) {
        onFilesChanged(GitNotice(text: recorded ? "Change undone" : "Undone. History could not be updated."))
    }

    private func recover(_ checkpointId: String) {
        let request = RequestContext { requestKey }
        guard !busy, let api, DrawnDialog.confirm("Recover interrupted undo?",
            message: "Restore only files written by that undo and unchanged since.", action: "Recover", kind: .danger), request.isCurrent else { return }
        let server = owner
        let target = api.forServer(serverId: server)
        busy = true
        Task {
            defer { busy = false }
            do {
                let result = try await target.recoverRevisionUndo(projectId: projectId, checkpointId: checkpointId)
                guard workbench.host.api === api, owner == server else { return }
                resetHistory()
                onFilesChanged(nil)
                if !result.skipped.isEmpty {
                    actionError = "Kept current contents. Originals are in the checkpoint.\n" + result.skipped.joined(separator: "\n")
                }
            } catch { if request.isCurrent { actionError = gitMessage(error) } }
        }
    }

    private func fork(_ version: String) {
        guard !busy, let api else { return }
        let server = owner
        let request = RequestContext { requestKey }
        busy = true
        actionError = nil
        Task {
            defer { busy = false }
            do {
                let location = try await api.forServer(serverId: server).taskWorkspaceLocation()
                guard request.isCurrent else { return }
                guard location.available else { actionError = "Task folder unavailable"; return }
                guard DrawnDialog.confirm("New project from this version?",
                    message: "Only recorded files will be copied to the project’s server.\n\(location.path)", action: "Create Project") else { return }
                guard request.isCurrent else { return }
                // Retrying after a lost reply must reuse the key even if another version was tried.
                let source = [server ?? "", projectId, version]
                let key = copyRequests[source] ?? UUID().uuidString
                copyRequests[source] = key
                let created = try await workbench.listStore.createHistoryProject(projectId: projectId, revisionId: version, requestId: key, serverId: server)
                copyRequests[source] = nil
                guard request.isCurrent, workbench.host.api === api else { return }
                if standalone { filter = nil }
                workbench.showHome(projectId: created.id)
            } catch { if request.isCurrent { actionError = gitMessage(error) } }
        }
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
                let page = try await api.fileHistory(projectId: projectId, cursor: pageCursor, path: filter)
                if !Task.isCancelled {
                    history = page
                    if let head = page.headId { latestId = head }
                    else if pageCursor == nil { latestId = filter == nil ? page.revisions.first?.id : nil }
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
    let hunk: Int32?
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
                let loaded: RevisionUndoPreview
                if let hunk {
                    loaded = try await api.previewRevisionUndo(projectId: projectId, revisionId: revisionId, path: path, currentId: currentId, hunk: hunk)
                } else {
                    loaded = try await api.previewRevisionUndo(projectId: projectId, revisionId: revisionId, path: path, currentId: currentId)
                }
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
            let result: RevisionUndoResult
            if let hunk {
                result = try await api.applyRevisionUndo(projectId: projectId, revisionId: revisionId, path: path,
                                                         currentId: currentId, preview: preview, requestId: requestId, hunk: hunk)
            } else {
                result = try await api.applyRevisionUndo(projectId: projectId, revisionId: revisionId, path: path,
                                                         currentId: currentId, preview: preview, requestId: requestId)
            }
            if isCurrent() { onApplied(result.recorded?.boolValue == true) }
        } catch {
            if isCurrent() { self.error = gitMessage(error) }
        }
    }
}
