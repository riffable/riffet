import SwiftUI
import RiffetKit

/// A read belongs to its navigation destination. A selection change replaces that destination.
struct DeliveryLoad<Value, Content: View>: View {
    let load: () async throws -> Value
    @ViewBuilder let content: (Value) -> Content
    @State private var value: Value?
    @State private var error: String?
    @State private var retry = 0

    var body: some View {
        Group {
            if let value {
                content(value)
            } else if let error {
                ContentUnavailableView {
                    Label(String(localized: "无法读取交付", bundle: .riffet), systemImage: "doc")
                } description: {
                    Text(verbatim: error)
                } actions: {
                    Button(String(localized: "重试", bundle: .riffet)) { retry += 1 }
                }
            } else {
                ProgressView()
            }
        }
        .task(id: retry) {
            guard value == nil else { return }
            error = nil
            do {
                let result = try await load()
                if !Task.isCancelled { value = result }
            } catch {
                if !Task.isCancelled { self.error = error.riffetMessage }
            }
        }
    }
}

struct WorkflowDeliveryView: View {
    let run: WorkflowRun
    let api: RiffetApi
    let openSession: (String) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let history = run.deliveryHistory()
        RiffetList(inSheet: true) {
            ForEach(run.attempts, id: \.id) { attempt in
                if let problem = attempt.deliveryError {
                    RiffetNotice(kind: .error, message: problem, boxed: true)
                }
            }
            ForEach(history, id: \.delivery.versionId) { item in
                NavigationLink {
                    WorkflowFiles(api: api, run: run, item: item, history: history, openSession: openSession)
                        .id([run.id, item.attempt.id, item.delivery.versionId])
                        .riffetTypeBoundary()
                } label: {
                    VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap) {
                        Text(verbatim: run.stepTitle(item.attempt)).riffetFont(.body)
                        Text(verbatim: "\(item.delivery.versionId.prefix(8)) · \(item.delivery.branch)")
                            .riffetFont(.caption).foregroundStyle(palette.fg3)
                        if !item.delivery.complete {
                            Text(String(localized: "快照不完整", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.warning)
                        } else if item.onlyEarlierRead {
                            Text(String(localized: "仅旧版有读取记录", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.warning)
                        } else if !item.readers.isEmpty {
                            Text(String(localized: "已读取", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg2)
                        }
                    }
                }
            }
        }
        .navigationTitle(String(localized: "交付版本", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
    }
}

private extension WorkflowRun {
    func stepTitle(_ attempt: WorkflowAttempt) -> String {
        guard let title = plan.steps.first(where: { $0.id == attempt.stepId })?.title, !title.isEmpty else { return attempt.stepId }
        return title
    }
}

private struct WorkflowFiles: View {
    let api: RiffetApi
    let run: WorkflowRun
    let item: WorkflowVersion
    let history: [WorkflowVersion]
    let openSession: (String) -> Void
    @State private var baseID = ""
    @Environment(\.palette) private var palette

    private var base: WorkflowVersion? {
        history.first { $0.delivery.versionId == baseID && $0.attempt.stepId == item.attempt.stepId && $0.delivery.base == item.delivery.base }
    }

    var body: some View {
        Group {
            if !baseID.isEmpty && base == nil {
                ContentUnavailableView(String(localized: "无法读取交付", bundle: .riffet), systemImage: "doc")
            } else {
                WorkflowFilePage(api: api, run: run, item: item, base: base) {
                    options
                    if let base { readers(base) }
                    readers(item)
                }
                .id(baseID)
                .riffetTypeBoundary()
            }
        }
        .navigationTitle([baseID, item.delivery.versionId].filter { !$0.isEmpty }.map { String($0.prefix(8)) }.joined(separator: " → "))
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private var options: some View {
        if item.onlyEarlierRead {
            Text(String(localized: "仅旧版有读取记录", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.warning)
        }
        if let previous = item.previous {
            Picker(String(localized: "比较范围", bundle: .riffet), selection: $baseID) {
                Text(String(localized: "从起点比较", bundle: .riffet)).tag("")
                if let last = item.lastRead {
                    Text(String(localized: "对比已读版本", bundle: .riffet)).tag(last.versionId)
                }
                if previous.versionId != item.lastRead?.versionId {
                    Text(String(localized: "对比上一版", bundle: .riffet)).tag(previous.versionId)
                }
            }
        }
        if baseID.isEmpty, item.delivery.complete, item.attempt.delivery?.versionId == item.delivery.versionId,
           item.attempt.reusedFrom == nil, item.attempt.supersededAt == nil, item.attempt.status == .completed,
           run.status != .cancelled {
            NavigationLink(String(localized: "合并预览", bundle: .riffet)) {
                WorkflowMergePreview(api: api, run: run, item: item).riffetTypeBoundary()
            }
        }
    }

    @ViewBuilder private func readers(_ version: WorkflowVersion) -> some View {
        if !version.readers.isEmpty {
            Section {
                ForEach(version.readers, id: \.id) { reader in
                    let session = reader.sessionId.isEmpty ? reader.sourceSessionId : reader.sessionId
                    Button {
                        if let session { openSession(session) }
                    } label: {
                        HStack {
                            VStack(alignment: .leading) {
                                Text(verbatim: run.stepTitle(reader)).riffetFont(.body)
                                Text(verbatim: [
                                    reader.agent, reader.model,
                                    reader.supersededAt != nil ? String(localized: "已替代", bundle: .riffet) : nil,
                                    reader.reusedFrom != nil ? String(localized: "已复用", bundle: .riffet) : nil
                                ].compactMap { $0 }.joined(separator: " · ")).riffetFont(.caption).foregroundStyle(palette.fg3)
                            }
                            Spacer()
                            Text(verbatim: reader.reviewLabel).riffetFont(.caption)
                        }
                    }
                    .disabled(session == nil)
                }
            } header: {
                Text(verbatim: String(localized: "已读取", bundle: .riffet) + " " + String(version.delivery.versionId.prefix(8)))
            }
        }
    }
}

private struct WorkflowFilePage<Header: View>: View {
    let api: RiffetApi
    let run: WorkflowRun
    let item: WorkflowVersion
    let base: WorkflowVersion?
    @ViewBuilder let header: () -> Header
    @State private var offset: Int32 = 0
    @Environment(\.palette) private var palette

    private func list(_ start: Int32) async throws -> WorkflowDeliveryList {
        try await api.workflowDelivery(projectId: run.projectId, runId: run.id, attemptId: item.attempt.id,
                                       versionId: item.delivery.versionId, offset: start, baseVersionId: base?.delivery.versionId)
    }

    var body: some View {
        DeliveryLoad(load: { try await list(0) }) { first in
            if first.delivery.versionId != item.delivery.versionId {
                ContentUnavailableView(String(localized: "无法读取交付", bundle: .riffet), systemImage: "doc")
            } else if offset == 0 {
                files(first, commands: first.commands ?? [])
            } else {
                DeliveryLoad(load: { try await list(offset) }) { page in
                    files(page, commands: first.commands ?? [])
                }.id(offset)
            }
        }
    }

    private func commandResult(_ command: WorkItemCommand) -> String {
        if let code = command.exitCode { return String(localized: "退出码 \(code.intValue)", bundle: .riffet) }
        switch command.result {
        case "ok": return String(localized: "成功", bundle: .riffet)
        case "failed": return String(localized: "失败", bundle: .riffet)
        default: return String(localized: "结果未知", bundle: .riffet)
        }
    }

    private func files(_ page: WorkflowDeliveryList, commands: [WorkItemCommand]) -> some View {
        RiffetList(inSheet: true) {
            header()
            if !commands.isEmpty {
                Section(String(localized: "交付回合执行的命令", bundle: .riffet)) {
                    ForEach(Array(commands.enumerated()), id: \.offset) { _, command in
                        LabeledContent {
                            Text(verbatim: commandResult(command))
                                .riffetFont(.caption).foregroundStyle(command.result == "failed" ? palette.danger : palette.fg2)
                        } label: {
                            Text(verbatim: command.command).riffetFont(.mono).textSelection(.enabled)
                        }
                    }
                }
            }
            Section(String(localized: "文件变更", bundle: .riffet)) {
                if page.delivery.versionId != item.delivery.versionId {
                    Text(String(localized: "无法读取交付", bundle: .riffet))
                } else {
                    if page.complete?.boolValue == false || !page.delivery.complete || base?.delivery.complete == false {
                        Text(String(localized: "快照不完整", bundle: .riffet)).foregroundStyle(palette.warning)
                    } else if page.total == 0 {
                        Text(String(localized: "没有文件改动", bundle: .riffet))
                    }
                    ForEach(page.files, id: \.path) { file in
                        NavigationLink {
                            DeliveryLoad(load: {
                                try await api.workflowDeliveryDiff(projectId: run.projectId, runId: run.id, attemptId: item.attempt.id,
                                    versionId: item.delivery.versionId, path: file.path, baseVersionId: base?.delivery.versionId)
                            }) { diff in
                                if diff.path != file.path || diff.complete?.boolValue == false {
                                    ContentUnavailableView(String(localized: "快照不完整", bundle: .riffet), systemImage: "doc")
                                } else if diff.binary {
                                    ContentUnavailableView(String(localized: "二进制文件", bundle: .riffet), systemImage: "doc")
                                } else {
                                    UnifiedDiffView(before: diff.before ?? "", after: diff.after ?? "")
                                }
                            }
                            .navigationTitle((file.path as NSString).lastPathComponent)
                            .riffetTypeBoundary()
                        } label: {
                            Text(verbatim: file.path).riffetFont(.body).lineLimit(1).truncationMode(.head)
                        }
                    }
                    if offset > 0 { Button(String(localized: "第一页", bundle: .riffet)) { offset = 0 } }
                    if !page.files.isEmpty, let next = Int32(exactly: Int(offset) + page.files.count), Int64(next) < page.total {
                        Button(String(localized: "下一页", bundle: .riffet)) { offset = next }
                    }
                }
            }
        }
    }
}

private struct WorkflowMergePreview: View {
    let api: RiffetApi
    let run: WorkflowRun
    let item: WorkflowVersion
    @Environment(\.palette) private var palette

    private func preview(_ file: GitDeliveryPreviewFileRequest?) async throws -> GitDeliveryPreview {
        try await api.workflowMergePreview(projectId: run.projectId, runId: run.id, attemptId: item.attempt.id,
            versionId: item.delivery.versionId, strategy: "merge", commitPending: item.delivery.pending, file: file)
    }

    var body: some View {
        DeliveryLoad(load: { try await preview(nil) }) { result in
            RiffetList(inSheet: true) {
                if result.versionId != item.delivery.versionId {
                    Text(String(localized: "无法读取交付", bundle: .riffet))
                } else {
                    Text(verbatim: "\(result.targetBranch) · \(result.targetHead.prefix(8))").riffetFont(.body)
                    if item.onlyEarlierRead {
                        Text(String(localized: "仅旧版有读取记录", bundle: .riffet)).foregroundStyle(palette.warning)
                    }
                    if !result.conflicts.isEmpty {
                        Section(String(localized: "冲突", bundle: .riffet)) {
                            ForEach(result.conflicts, id: \.self) { path in Text(verbatim: path).riffetFont(.mono) }
                        }
                    } else if let tree = result.resultTree {
                        if result.filesTotal > Int64(result.files.count) {
                            Text(String(localized: "仅显示前 \(result.files.count) 个文件", bundle: .riffet))
                        }
                        ForEach(result.files, id: \.path) { file in
                            NavigationLink {
                                mergedDiff(GitDeliveryPreviewFileRequest(path: file.path, targetBranch: result.targetBranch,
                                    targetHead: result.targetHead, resultTree: tree)).riffetTypeBoundary()
                            } label: {
                                Text(verbatim: file.path).riffetFont(.body).lineLimit(1).truncationMode(.head)
                            }
                        }
                    } else {
                        Text(String(localized: "无法读取交付", bundle: .riffet))
                    }
                }
            }
        }
        .navigationTitle(String(localized: "合并预览", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func mergedDiff(_ target: GitDeliveryPreviewFileRequest) -> some View {
        DeliveryLoad(load: { try await preview(target) }) { result in
            if result.versionId == item.delivery.versionId, result.targetBranch == target.targetBranch,
               result.targetHead == target.targetHead, result.resultTree == target.resultTree,
               let file = result.fileDiff, file.path == target.path {
                switch file.kind {
                case "binary": ContentUnavailableView(String(localized: "二进制文件", bundle: .riffet), systemImage: "doc")
                case "too-large": ContentUnavailableView(String(localized: "文件过大，无法预览", bundle: .riffet), systemImage: "doc")
                case "text": UnifiedDiffView(before: file.before ?? "", after: file.after ?? "")
                default: ContentUnavailableView(String(localized: "无法读取交付", bundle: .riffet), systemImage: "doc")
                }
            } else {
                ContentUnavailableView(String(localized: "无法读取交付", bundle: .riffet), systemImage: "doc")
            }
        }
        .navigationTitle((target.path as NSString).lastPathComponent)
    }
}
