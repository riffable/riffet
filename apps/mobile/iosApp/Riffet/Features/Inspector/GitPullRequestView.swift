import SwiftUI
import RiffetKit

func gitPRText(_ key: String) -> String {
    Bundle.riffet.localizedString(forKey: key, value: key, table: nil)
}

/// gh being absent or signed out is a setup state, not a generic failure.
func gitPRSetupMessage(_ error: Error) -> String? {
    switch error.riffetCode {
    case "GH_UNAVAILABLE":
        return gitPRText("需要安装 GitHub CLI（gh）才能创建 PR 并查看 CI")
    case "GH_OPERATION_FAILED":
        let message = error.riffetMessage
        if message.range(of: "auth|login|token|not a git|no git remotes|none of the git remotes",
                         options: [.regularExpression, .caseInsensitive]) != nil {
            return gitPRText("先运行 gh auth login，或添加 GitHub 远程仓库")
        }
        return nil
    default:
        return nil
    }
}

struct GitPullRequestView: View {
    let model: GitPanelModel

    @State private var status: PullRequestStatus?
    @State private var loading = false
    @State private var error: String?
    @State private var showCreate = false

    private var pr: PullRequestInfo? { status?.pullRequest }

    var body: some View {
        RiffetList {
            RiffetNotice.section(.error, error, actionTitle: gitPRText("重试")) { Task { await load() } }
            if let pr {
                GitPRDetail(pr: pr)
            } else if loading || (status == nil && error == nil) {
                ProgressView().frame(maxWidth: .infinity)
            } else if error == nil {
                GitPREmpty(branch: status?.branch) { showCreate = true }
            }
        }
        .navigationTitle(gitPRText("拉取请求"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if loading { ProgressView() }
                else {
                    Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }
                        .accessibilityLabel(gitText("Refresh"))
                }
            }
        }
        .task(id: model.project.id) { await load() }
        .refreshable { await load() }
        .sheet(isPresented: $showCreate) {
            GitCreatePullRequestSheet(model: model) { created in
                status = created
                error = nil
            }
        }
    }

    private func load() async {
        guard !loading, !showCreate else { return }
        loading = true
        defer { loading = false }
        do {
            // The model owns per-project server selection (multi-server routing).
            let api = try model.api()
            let result = try await api.pullRequest(projectId: model.project.id)
            status = result
            error = nil
        } catch {
            self.error = gitPRSetupMessage(error) ?? gitMessage(error)
        }
    }
}

private struct GitPREmpty: View {
    let branch: BranchInfo?
    let onCreate: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Section {
            RiffetValueRow(label: gitText("Branch"), value: branch?.branch ?? "…", mono: true)
            RiffetValueRow(label: gitPRText("上游分支"),
                           value: branch?.upstream ?? gitPRText("尚未推送"), mono: true)
        }
        if let branch, branch.remotes.isEmpty {
            Section { Text(gitPRText("没有配置远程仓库")).riffetFont(.caption).foregroundStyle(palette.fg3) }
        }
        Section {
            Button(action: onCreate) {
                Label(gitPRText("创建拉取请求"), systemImage: "arrow.triangle.pull")
            }
            .disabled(branch?.head == nil || (branch?.remotes.isEmpty ?? true))
        }
        Section {
            Text(gitPRText("当前分支还没有拉取请求"))
                .riffetFont(.caption).foregroundStyle(palette.fg3)
        }
    }
}

private struct GitPRDetail: View {
    let pr: PullRequestInfo
    @Environment(\.palette) private var palette

    var body: some View {
        Section {
            Button { open(pr.url) } label: {
                Text(pr.title).riffetFont(.headline).foregroundStyle(palette.fg)
                    .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            HStack(spacing: 6) {
                GitPRBadge(text: GitPRState.label(pr), tone: GitPRState.tone(pr, palette: palette))
                if let decision = pr.reviewDecision, let label = GitPRReview.label(decision) {
                    GitPRBadge(text: label, tone: GitPRReview.tone(decision, palette: palette))
                }
                if pr.mergeable == "CONFLICTING" {
                    GitPRBadge(text: gitPRText("有冲突"), tone: palette.danger)
                }
            }
            Text("\(pr.baseRefName) ← \(pr.headRefName)")
                .riffetFont(.monoSmall).foregroundStyle(palette.fg3).lineLimit(1)
            if !pr.url.isEmpty {
                Button { open(pr.url) } label: {
                    Label(gitPRText("在浏览器打开"), systemImage: "safari")
                }
            }
        }
        if pr.checks.state != "none" {
            GitPRChecks(pr: pr)
        }
    }

    private func open(_ value: String) {
        guard let url = URL(string: value), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
        UIApplication.shared.open(url)
    }
}

private struct GitPRChecks: View {
    let pr: PullRequestInfo
    @Environment(\.palette) private var palette

    private var passed: Int { pr.checks.items.filter { $0.state == "success" }.count }
    private var running: Int { pr.checks.items.filter { $0.state == "pending" }.count }
    private var failed: Int { pr.checks.items.filter { $0.state == "failure" }.count }

    var body: some View {
        Section {
            Text(summary).riffetFont(.caption).foregroundStyle(palette.fg2)
            ForEach(Array(pr.checks.items.enumerated()), id: \.offset) { _, check in
                Button { open(check.url) } label: {
                    HStack(spacing: 10) {
                        GitPRCheckIcon(state: check.state)
                        Text(check.name).riffetFont(.label).foregroundStyle(palette.fg)
                            .lineLimit(2).multilineTextAlignment(.leading)
                        Spacer(minLength: 8)
                        if check.url != nil {
                            Image(systemName: "arrow.up.right.square").foregroundStyle(palette.fg4)
                        }
                    }
                }
                .buttonStyle(.plain)
                .disabled(check.url == nil)
            }
        } header: {
            Text(gitPRText("检查"))
        }
    }

    private var summary: String {
        var parts = [String(format: gitPRText("%d/%d 项通过"), passed, pr.checks.items.count)]
        if running > 0 { parts.append(String(format: gitPRText("%d 项进行中"), running)) }
        if failed > 0 { parts.append(String(format: gitPRText("%d 项失败"), failed)) }
        return parts.joined(separator: " · ")
    }

    private func open(_ value: String?) {
        guard let value, let url = URL(string: value), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
        UIApplication.shared.open(url)
    }
}

private struct GitPRCheckIcon: View {
    let state: String
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            switch state {
            case "success": Image(systemName: "checkmark.circle.fill").foregroundStyle(palette.success)
            case "failure": Image(systemName: "xmark.circle.fill").foregroundStyle(palette.danger)
            case "pending": Image(systemName: "clock").foregroundStyle(palette.warning)
            default: Image(systemName: "circle.dashed").foregroundStyle(palette.fg4)
            }
        }
        .frame(width: 20, height: 20)
    }
}

private struct GitPRBadge: View {
    let text: String
    let tone: Color

    var body: some View {
        Text(text)
            .riffetFont(.caption)
            .foregroundStyle(tone)
            .padding(.horizontal, RiffetMetrics.floatingGap)
            .padding(.vertical, RiffetMetrics.floatingGap / 2)
            .background(tone.opacity(0.14), in: Capsule())
    }
}

private enum GitPRState {
    static func label(_ pr: PullRequestInfo) -> String {
        switch pr.state {
        case "MERGED": return gitPRText("已合并")
        case "CLOSED": return gitPRText("已关闭")
        default: return pr.isDraft ? gitPRText("草稿") : gitPRText("开启")
        }
    }

    static func tone(_ pr: PullRequestInfo, palette: Palette) -> Color {
        switch pr.state {
        case "MERGED": return palette.accent
        case "CLOSED": return palette.danger
        default: return pr.isDraft ? palette.fg3 : palette.success
        }
    }
}

private enum GitPRReview {
    static func label(_ decision: String) -> String? {
        switch decision {
        case "APPROVED": return gitPRText("已批准")
        case "CHANGES_REQUESTED": return gitPRText("请求修改")
        case "REVIEW_REQUIRED": return gitPRText("待审查")
        default: return nil
        }
    }

    static func tone(_ decision: String, palette: Palette) -> Color {
        switch decision {
        case "APPROVED": return palette.success
        case "CHANGES_REQUESTED": return palette.danger
        default: return palette.warning
        }
    }
}

struct GitCreatePullRequestSheet: View {
    let model: GitPanelModel
    let onCreated: (PullRequestStatus) -> Void

    @State private var title = ""
    @State private var descriptionText = ""
    @State private var base = ""
    @State private var draft = false
    @State private var error: String?
    @Environment(\.palette) private var palette

    private var titleGiven: Bool { !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        RiffetEditPage(
            title: gitPRText("新建拉取请求"),
            saveTitle: gitPRText("创建拉取请求"),
            dirty: !title.isEmpty || !descriptionText.isEmpty || !base.isEmpty || draft,
            canSave: true,
            alwaysSavable: true,
            save: { await create() }
        ) {
            RiffetNotice.section(.error, error)
            Section {
                RiffetField(label: gitPRText("标题"), prompt: gitPRText("留空则按提交自动生成"), text: $title)
                RiffetField(
                    label: gitPRText("描述"),
                    prompt: titleGiven ? gitPRText("可选") : gitPRText("先填写标题"),
                    text: $descriptionText,
                    axis: .vertical
                )
                .disabled(!titleGiven)
                RiffetField(label: gitPRText("目标分支"), prompt: gitPRText("默认分支"), text: $base)
            }
            Section {
                Toggle(gitPRText("草稿"), isOn: $draft).tint(palette.accent)
            }
        }
    }

    private func create() async -> Bool {
        do {
            let api = try model.api()
            let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedBody = descriptionText.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedBase = base.trimmingCharacters(in: .whitespacesAndNewlines)
            let created = try await api.createPullRequest(
                projectId: model.project.id,
                body: CreatePullRequestBody(
                    title: trimmedTitle.isEmpty ? nil : trimmedTitle,
                    body: titleGiven && !trimmedBody.isEmpty ? trimmedBody : nil,
                    base: trimmedBase.isEmpty ? nil : trimmedBase,
                    draft: KotlinBoolean(bool: draft),
                    remote: nil
                )
            )
            onCreated(created)
            return true
        } catch {
            self.error = gitPRSetupMessage(error) ?? gitMessage(error)
            return false
        }
    }
}
