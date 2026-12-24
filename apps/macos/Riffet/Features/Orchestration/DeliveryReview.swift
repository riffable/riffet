import SwiftUI
import RiffetKit

/// Only the server can decide whether this worktree still matches its delivery.
struct DeliveryReview: View {
    let workbench: Workbench
    let run: WorkflowRun
    @State private var open = false

    var body: some View {
        Button("审阅交付") { open = true }
            .buttonStyle(ChipButtonStyle())
            .sheet(isPresented: $open) {
                if let api = workbench.host.api {
                    DeliverySheet(api: api.forServer(serverId: api.serverOf(objectId: run.projectId)), run: run)
                }
            }
    }
}

private struct DeliverySheet: View {
    let api: RiffetApi
    let run: WorkflowRun
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var versions: [Version] = []
    @State private var selection: String?
    @State private var base: String?
    @State private var file: String?
    @State private var offset: Int32 = 0
    @State private var listing: WorkflowDeliveryList?
    @State private var change: WorkflowDeliveryDiff?
    @State private var preview: GitDeliveryPreview?
    @State private var strategy: String?
    @State private var error: String?
    @State private var retry = 0
    @State private var loading = true

    private struct Version: Identifiable {
        let entry: WorkflowWorktreeEntry
        let value: WorkflowDelivery
        var id: String { value.versionId }
        var title: String {
            [entry.branch ?? value.branch, String(id.prefix(8)), ServerTime.relative(value.createdAt)]
                .compactMap { $0 }.joined(separator: " · ")
        }
        var canPreview: Bool {
            entry.active?.boolValue == true && entry.archived?.boolValue != true &&
            entry.status == .completed && entry.delivery?.versionId == id
        }
    }

    private var version: Version? { versions.first { $0.id == selection } ?? versions.first }
    private var bases: [Version] {
        guard let version else { return [] }
        return versions.filter { $0.id != version.id && $0.entry.stepId == version.entry.stepId && $0.value.base == version.value.base }
    }

    var body: some View {
        SheetScaffold(Text("审阅交付"), detail: Text(run.plan.name), width: .content, surface: .flush,
                      primary: SheetAction("关闭") { dismiss() }, cancelTitle: nil) {
            VStack(alignment: .leading, spacing: Space.sm) {
                if let version {
                    HStack(spacing: Space.sm) {
                        Menu {
                            ForEach(versions) { item in
                                Button(item.title) { selection = item.id; reset() }
                            }
                        } label: { Text(version.title).lineLimit(1).truncationMode(.middle) }
                        if !bases.isEmpty {
                            Menu {
                                Button("初始版本") { reset() }
                                ForEach(bases) { item in
                                    Button(item.title) { reset(); base = item.id }
                                }
                            } label: { Text(bases.first { $0.id == base }?.title ?? String(localized: "初始版本")).lineLimit(1) }
                        }
                        if version.canPreview {
                            Menu("合并预览") {
                                ForEach(["merge", "squash"], id: \.self) { value in
                                    Button(value) { reset(); strategy = value }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, Space.md)
                }
                if let file {
                    Button { self.file = nil } label: { Label(file, icon: "chevron.left") }
                        .buttonStyle(ChipButtonStyle())
                } else if let strategy {
                    Button { reset() } label: { Label(strategy, icon: "chevron.left") }.buttonStyle(ChipButtonStyle())
                }
                if let error {
                    SettingsErrorText(message: error, retry: { retry += 1 })
                } else if loading {
                    Spinner(size: .regular).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let change {
                    if change.binary || change.complete == false {
                        ContentUnavailableView("无法预览", icon: "doc")
                    } else {
                        FullDiffView(before: change.before ?? "", after: change.after ?? "")
                    }
                } else if let preview {
                    if let detail = preview.fileDiff {
                        if detail.before != nil || detail.after != nil {
                            FullDiffView(before: detail.before ?? "", after: detail.after ?? "")
                        } else { ContentUnavailableView("无法预览", icon: "doc") }
                    } else {
                        Text(preview.targetBranch).font(RiffetFont.barTitle)
                        if preview.filesTotal > Int64(preview.files.count) {
                            Text("共 \(preview.filesTotal) 个文件，仅显示前 \(preview.files.count) 个")
                                .font(RiffetFont.caption).foregroundStyle(palette.warning)
                        }
                        ForEach(preview.conflicts, id: \.self) { path in
                            Text(path).font(RiffetFont.caption).foregroundStyle(palette.danger)
                        }
                        ScrollView {
                            LazyVStack(spacing: 0) {
                                ForEach(preview.files, id: \.path) { item in
                                    fileRow(item.path, item.status, item.added, item.removed)
                                        .disabled(preview.resultTree == nil)
                                }
                            }
                        }
                    }
                } else if let listing {
                    let incomplete = listing.complete == false || !listing.delivery.complete ||
                        bases.first(where: { $0.id == base })?.value.complete == false
                    if incomplete {
                        Text("版本记录不完整，部分改动可能缺失")
                            .font(RiffetFont.caption).foregroundStyle(palette.warning)
                    }
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(listing.files, id: \.path) { item in
                                fileRow(item.path, item.status, item.added, item.removed)
                            }
                            if !incomplete && listing.files.isEmpty { Text("没有文件改动").foregroundStyle(palette.fg3) }
                        }
                    }
                    HStack {
                        if offset > 0 { Button("第一页") { offset = 0 } }
                        if !listing.files.isEmpty, Int64(offset) + Int64(listing.files.count) < listing.total {
                            Button("下一页") { offset += Int32(listing.files.count) }
                        }
                    }.buttonStyle(ChipButtonStyle())
                } else { ContentUnavailableView("暂无交付版本", icon: "doc") }
            }
            .padding(Space.sm)
            .frame(maxWidth: .infinity, minHeight: 300, idealHeight: 560, maxHeight: .infinity, alignment: .topLeading)
        }
        .task(id: "\(selection ?? "")|\(base ?? "")|\(offset)|\(file ?? "")|\(strategy ?? "")|\(retry)") { await load() }
    }

    private func fileRow(_ path: String, _ status: String, _ added: KotlinLong?, _ removed: KotlinLong?) -> some View {
        Button { file = path } label: {
            GitFileRow(path: path, letter: status == "created" ? "A" : String(status.prefix(1)).uppercased(), added: added?.int64Value, removed: removed?.int64Value)
        }.buttonStyle(HoverRowStyle())
    }

    private func reset() {
        base = nil
        file = nil
        strategy = nil
        offset = 0
    }

    private func load() async {
        loading = true
        error = nil
        change = nil
        defer { if !Task.isCancelled { loading = false } }
        do {
            if versions.isEmpty {
                let entries = try await api.workflowWorktrees(projectId: run.projectId, runId: run.id)
                guard !Task.isCancelled else { return }
                var seen = Set<String>()
                versions = entries.flatMap { entry in
                    ([entry.delivery].compactMap { $0 } + (entry.deliveries ?? []))
                        .filter { seen.insert($0.versionId).inserted }
                        .map { Version(entry: entry, value: $0) }
                }
                if versions.isEmpty { error = entries.compactMap(\.deliveryError).first }
            }
            guard let version else { return }
            let attempt = version.entry.attemptId
            if let strategy, version.canPreview {
                var request: GitDeliveryPreviewFileRequest?
                if let file, let preview, let tree = preview.resultTree {
                    request = GitDeliveryPreviewFileRequest(path: file, targetBranch: preview.targetBranch,
                        targetHead: preview.targetHead, resultTree: tree)
                }
                let result = try await api.workflowMergePreview(projectId: run.projectId, runId: run.id, attemptId: attempt,
                    versionId: version.id, strategy: strategy, commitPending: version.value.pending, file: request)
                if !Task.isCancelled { preview = result }
            } else if let file {
                let result = try await api.workflowDeliveryDiff(projectId: run.projectId, runId: run.id, attemptId: attempt,
                    versionId: version.id, path: file, baseVersionId: base)
                if !Task.isCancelled { change = result }
            } else {
                preview = nil
                let result = try await api.workflowDelivery(projectId: run.projectId, runId: run.id, attemptId: attempt,
                    versionId: version.id, offset: offset, baseVersionId: base)
                if !Task.isCancelled { listing = result }
            }
        } catch { if !Task.isCancelled { self.error = error.riffetMessage } }
    }
}
