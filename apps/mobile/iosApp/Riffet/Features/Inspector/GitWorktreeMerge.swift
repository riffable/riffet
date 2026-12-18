import SwiftUI
import RiffetKit

/// The merge strategy sent to the server; the raw value is the API's `strategy`.
private enum GitWorktreeMergeStrategy: String, CaseIterable {
    case squash
    case merge

    var label: String {
        switch self {
        case .squash: return String(localized: "压成一个提交", bundle: .riffet)
        case .merge: return String(localized: "保留全部提交", bundle: .riffet)
        }
    }
}

/// Merges a registered worktree project back into its origin, the iOS counterpart of the web
/// `MergeDialog`. The server owns every safety check and aborts/rolls back a conflict or a dirty
/// target; this sheet collects the strategy, optional messages and the removal switch.
///
/// `api` must be the one selected for the server that owns `worktreeProjectId`; an arbitrary worktree
/// directory has no merge endpoint.
struct GitWorktreeMergeSheet: View {
    let api: RiffetApi
    let worktreeProjectId: String
    let originProjectId: String
    let branch: String
    let onMerged: (MergeResult) -> Void

    @Environment(\.palette) private var palette
    @State private var strategy: GitWorktreeMergeStrategy = .squash
    @State private var message = ""
    @State private var pending = ""
    @State private var removeWorktree = false
    @State private var into: String?
    @State private var dirty = false
    @State private var noticeTitle: String?
    @State private var noticeMessage: String?

    var body: some View {
        RiffetEditPage(
            title: titleText,
            saveTitle: String(localized: "合并", bundle: .riffet),
            dirty: false,
            canSave: into != nil,
            alwaysSavable: true,
            save: { await submit() }
        ) {
            RiffetNotice.section(.error, title: noticeTitle, noticeMessage)
            Section {
                Picker(String(localized: "合并方式", bundle: .riffet), selection: $strategy) {
                    ForEach(GitWorktreeMergeStrategy.allCases, id: \.self) { option in
                        Text(option.label).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }
            Section {
                RiffetField(
                    label: String(localized: "提交信息", bundle: .riffet),
                    prompt: messagePlaceholder,
                    text: $message
                )
            }
            if dirty {
                Section {
                    RiffetField(
                        label: String(localized: "未提交的变更", bundle: .riffet),
                        prompt: "WIP on \(branch)",
                        text: $pending
                    )
                    Text(String(localized: "会先用这条信息提交这些改动。", bundle: .riffet))
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                }
            }
            Section {
                Toggle(isOn: $removeWorktree) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(String(localized: "合并后移除工作树", bundle: .riffet))
                            .riffetFont(.body)
                            .foregroundStyle(palette.fg)
                        Text(String(localized: "分支会保留；该工作树对应的项目将被归档。", bundle: .riffet))
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg3)
                    }
                }
                .tint(palette.accent)
            }
        }
        .task { await loadContext() }
    }

    private var targetText: String {
        into ?? String(localized: "原项目分支", bundle: .riffet)
    }

    private var titleText: String {
        if let into {
            return String(localized: "合并到「\(into)」", bundle: .riffet)
        }
        return String(localized: "合并到原项目", bundle: .riffet)
    }

    private var messagePlaceholder: String {
        switch strategy {
        case .squash:
            return String(localized: "压缩 \(branch)", bundle: .riffet)
        case .merge:
            return String(localized: "合并 \(branch) 到 \(targetText)", bundle: .riffet)
        }
    }

    private func loadContext() async {
        into = nil
        noticeMessage = nil
        do {
            let target = try await api.gitBranch(projectId: originProjectId)
            let status = try await api.gitStatus(projectId: worktreeProjectId, fresh: true)
            dirty = !status.entries.isEmpty
            into = target.branch
        } catch {
            noticeMessage = gitMessage(error)
        }
    }

    private func submit() async -> Bool {
        noticeTitle = nil
        noticeMessage = nil
        let messageText = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let pendingText = pending.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let result = try await api.mergeWorktree(
                projectId: worktreeProjectId,
                body: MergeBody(
                    strategy: strategy.rawValue,
                    message: messageText.isEmpty ? nil : messageText,
                    commitPending: dirty ? (pendingText.isEmpty ? "WIP on \(branch)" : pendingText) : nil,
                    removeWorktree: removeWorktree
                )
            )
            let text: String
            if !result.merged {
                text = String(localized: "\(result.into) 已包含该分支的全部提交", bundle: .riffet)
            } else if result.strategy == GitWorktreeMergeStrategy.squash.rawValue {
                text = String(localized: "已压缩合并到 \(result.into)", bundle: .riffet)
            } else {
                text = String(localized: "已合并到 \(result.into)", bundle: .riffet)
            }
            RiffetToastCenter.shared.show(text, kind: .success)
            onMerged(result)
            return true
        } catch {
            if error.riffetCode == "MERGE_CONFLICT" {
                noticeTitle = String(localized: "存在冲突，合并已中止", bundle: .riffet)
                noticeMessage = error.riffetMessage + "\n" +
                    String(localized: "可让 Agent 把目标分支合并进工作树并解决冲突，然后再次合并。", bundle: .riffet)
            } else {
                noticeTitle = nil
                noticeMessage = gitMessage(error)
            }
            return false
        }
    }
}
