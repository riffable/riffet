import SwiftUI
import RiffetKit

struct TaskDeliveryView: View {
    let api: RiffetApi
    let taskID: String
    let workbench: Workbench

    var body: some View {
        DeliveryLoad(load: { try await api.taskSubmission(workItemId: taskID) }) { result in
            if let submission = result {
                RiffetList(inSheet: true) {
                    if !submission.summary.isEmpty {
                        Text(verbatim: submission.summary).riffetFont(.body).textSelection(.enabled)
                    }
                    ForEach(submission.evidence.fileGroups ?? [], id: \.projectId) { group in
                        let project = workbench.homeListPresentation.projectNameOf(projectId: group.projectId) ?? group.projectId
                        let canUndo = submission.canUndo(group: group)
                        NavigationLink {
                            DeliveryLoad(load: {
                                try await api.prepareSubmissionUndo(workItemId: taskID, submission: submission, group: group)
                            }) { prepared in
                                SubmissionUndoView(project: project, prepared: prepared)
                            }
                            .navigationTitle(String(localized: "撤销预览", bundle: .riffet))
                            .riffetTypeBoundary()
                        } label: {
                            LabeledContent {
                                Text(canUndo ? String(localized: "预览撤销", bundle: .riffet) : String(localized: "无法整组撤销", bundle: .riffet))
                            } label: {
                                Text(verbatim: project).lineLimit(1)
                            }
                        }
                        .disabled(!canUndo)
                    }
                }
            } else {
                ContentUnavailableView(String(localized: "任务还没有交付", bundle: .riffet), systemImage: "doc")
            }
        }
        .navigationTitle(String(localized: "任务交付", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct SubmissionUndoView: View {
    let project: String
    let prepared: PreparedGroupUndo
    @State private var confirming = false
    @State private var sent = false
    @State private var applying = false
    @State private var notice: (RiffetNoticeKind, String)?

    var body: some View {
        RiffetList(inSheet: true) {
            if let notice { RiffetNotice(kind: notice.0, message: notice.1, boxed: true) }
            Section {
                ForEach(prepared.preview.files, id: \.path) { file in
                    NavigationLink {
                        UnifiedDiffView(before: file.before, after: file.after)
                            .navigationTitle((file.path as NSString).lastPathComponent)
                            .riffetTypeBoundary()
                    } label: {
                        Text(verbatim: file.path).riffetFont(.body).lineLimit(1).truncationMode(.head)
                    }
                    .disabled(applying)
                }
            } header: {
                Text(verbatim: project)
            }
            if applying {
                ProgressView()
            } else if !sent {
                Button(String(localized: "撤销交付修改", bundle: .riffet), role: .destructive) { confirming = true }
                    .confirmationDialog(String(localized: "撤销交付修改", bundle: .riffet),
                                        isPresented: $confirming, titleVisibility: .visible) {
                        Button(String(localized: "撤销", bundle: .riffet), role: .destructive) {
                            guard !sent else { return }
                            sent = true
                            applying = true
                            Task { await apply() }
                        }
                    } message: {
                        Text(String(localized: "将撤销 \(project) 中的 \(prepared.preview.files.count) 个文件，保留检查点和命令产生的其他影响。", bundle: .riffet))
                    }
            }
        }
        .interactiveDismissDisabled(applying)
        .navigationBarBackButtonHidden(applying)
    }

    private func apply() async {
        defer { applying = false }
        do {
            guard let result = try await prepared.confirm() else {
                notice = (.warning, String(localized: "撤销结果未知，请先核对文件和历史记录。", bundle: .riffet))
                return
            }
            if result.recorded?.boolValue == true {
                notice = (.success, String(localized: "已撤销改动", bundle: .riffet))
            } else {
                notice = (.warning, String(localized: "已撤销改动，历史记录未更新。", bundle: .riffet))
            }
        } catch {
            notice = (.error, error.riffetMessage)
        }
    }
}
