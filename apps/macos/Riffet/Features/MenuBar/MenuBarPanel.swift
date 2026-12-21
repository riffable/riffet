import ServiceManagement
import SwiftUI
import RiffetKit

/// The menu bar item's panel (`MenuBarController`): conversations waiting and running, and the ways into
/// the app. Approvals can be answered here; anything else closes the panel and brings the app forward.
struct MenuBarPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var approvalSession: Session?
    @State private var approvalInteraction: NativeInteraction?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let workbench = model.workbench, let session = approvalSession, let interaction = approvalInteraction {
                approval(workbench, session, interaction)
            } else {
                header
                ServiceAlertBanner(compact: true)
                    .padding(.horizontal, Space.sm)
                    .padding(.bottom, Space.xs)
                if let workbench = model.workbench {
                    inboxList(workbench)
                } else if case let .failed(message) = model.phase, model.serviceAlert == nil {
                    Text(message)
                        .lineLimit(3)
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg3)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, Space.lg)
                }
                footer
            }
        }
        .padding(Space.sm)
        .frame(width: 360)
    }

    private var header: some View {
        let status = connectionStatus
        return HStack(spacing: Space.sm) {
            Button { navigate { WindowRouter.shared.showMain() } } label: {
                HStack(spacing: Space.sm) {
                    Image(nsImage: AppIconVariant.named(DisplayPreferences.shared.appIcon).image ?? NSApp.applicationIconImage)
                        .resizable().scaledToFit()
                        .frame(width: Space.xxl + Space.sm, height: Space.xxl + Space.sm)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: Space.xxs) {
                        Text("Riffet")
                            .font(RiffetFont.text(RiffetTextSize.lg, weight: .semibold))
                            .foregroundStyle(palette.fg)
                        HStack(spacing: Space.xs + Space.xxs) {
                            Circle().fill(status.color).frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                            Text(status.text).font(RiffetFont.caption).foregroundStyle(palette.fg2).lineLimit(1)
                        }
                    }
                }
                .padding(Space.xs)
                .contentShape(Rectangle())
            }
            .buttonStyle(HoverRowStyle())
            .tip(serverDetail ?? "")
            Spacer(minLength: Space.xs)
            HStack(spacing: Space.xxs) {
                Button { navigate { WindowRouter.shared.showSettings() } } label: {
                    Image(icon: "gearshape").font(RiffetFont.body).foregroundStyle(palette.fg2)
                }
                .tip("设置")
                .accessibilityLabel(Text("设置"))
                Button { NSApp.terminate(nil) } label: {
                    Image(icon: "power").font(RiffetFont.body).foregroundStyle(palette.fg2)
                }
                .tip("退出 Riffet（服务器继续运行）")
                .accessibilityLabel(Text("退出 Riffet（服务器继续运行）"))
            }
            .buttonStyle(IconButtonStyle())
        }
        .padding(.trailing, Space.xs)
    }

    /// Preserve InboxSnapshot's ordering within each section. A review belongs to the task
    /// board, where the evidence is available, and can have many sessions for one task.
    @ViewBuilder
    private func inboxList(_ workbench: Workbench) -> some View {
        let snapshot = workbench.inbox.snapshot(list: workbench.list)
        let actions = snapshot.actionItems.filter {
            $0 is InboxEntry_Approval || $0 is InboxEntry_WaitingSession || $0 is InboxEntry_Question
        }
        let running = workbench.activeSessions.filter { $0.state != .waiting }
        let updates = snapshot.updateItems.filter { $0 is InboxEntry_Notice || $0 is InboxEntry_FailedSession }
        let completed = snapshot.updateItems.compactMap { $0 as? InboxEntry_CompletedSession }
        if !actions.isEmpty || !running.isEmpty || !updates.isEmpty || !completed.isEmpty || workbench.inbox.state.error != nil {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let error = workbench.inbox.state.error {
                        inboxError(error, retry: { workbench.inbox.refresh() })
                    }
                    if !actions.isEmpty {
                        sectionTitle("待处理", count: actions.count)
                        ForEach(actions, id: \.key) { item in
                            actionItemRow(item, workbench: workbench)
                        }
                    }
                    if !running.isEmpty {
                        sectionTitle("运行中", count: running.count)
                        ForEach(running, id: \.id) { session in
                            runningRow(workbench, session)
                        }
                    }
                    if !updates.isEmpty {
                        sectionTitle("通知", count: updates.count)
                        ForEach(updates, id: \.key) { item in
                            updateItemRow(item, workbench: workbench)
                        }
                    }
                    if !completed.isEmpty {
                        DisclosureGroup {
                            VStack(spacing: 0) {
                                ForEach(completed, id: \.key) { item in
                                    let session = item.entry.session
                                    sessionRow(workbench, session) {
                                        if let date = ServerTime.date(item.timestamp) {
                                            Text(date, style: .relative).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                                        }
                                    }
                                }
                            }
                        } label: {
                            sectionTitle("已完成", count: completed.count)
                        }
                    }
                }
                .padding(.bottom, Space.xs)
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 420)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func sectionTitle(_ title: LocalizedStringResource, count: Int) -> some View {
        HStack(spacing: Space.xs + Space.xxs) {
            Text(title).font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
            Text(verbatim: String(count)).font(RiffetFont.caption.monospacedDigit())
        }
        .foregroundStyle(palette.fg3)
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.xs + Space.xxs)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func inboxError(_ message: String, retry: @escaping () -> Void) -> some View {
        HStack(spacing: Space.sm) {
            Image(icon: "exclamationmark.triangle").font(RiffetFont.caption).foregroundStyle(palette.warning)
            Text(message).font(RiffetFont.caption).foregroundStyle(palette.fg2).lineLimit(2)
            Spacer(minLength: Space.xs)
            Button("重试", action: retry).buttonStyle(ChipButtonStyle())
        }
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.xs)
    }

    @ViewBuilder
    private func actionItemRow(_ item: InboxEntry_, workbench: Workbench) -> some View {
        if let approval = item as? InboxEntry_Approval {
            MenuBarApprovalRow(entry: approval.entry, serverName: approval.serverName, workbench: workbench)
        } else if let waiting = item as? InboxEntry_WaitingSession {
            WaitingRow(workbench: workbench, session: waiting.entry.session,
                       open: { open(workbench, waiting.entry.session) }) { interaction in
                approvalSession = waiting.entry.session
                approvalInteraction = interaction
            }
        } else if let question = item as? InboxEntry_Question {
            MenuBarQuestionRow(item: question) { openSessionID(workbench, question.question.sessionId) }
        }
    }

    @ViewBuilder
    private func updateItemRow(_ item: InboxEntry_, workbench: Workbench) -> some View {
        if let notice = item as? InboxEntry_Notice {
            MenuBarNoticeRow(item: notice, workbench: workbench,
                             open: { openSessionID(workbench, notice.notice.sessionId) })
        } else if let failed = item as? InboxEntry_FailedSession {
            let interrupted = failed.entry.session.state == .interrupted
            sessionRow(workbench, failed.entry.session) {
                Text(interrupted ? String(localized: "已中断") : String(localized: "失败"))
                    .font(RiffetFont.caption)
                    .foregroundStyle(interrupted ? palette.warning : palette.danger)
            }
        }
    }

    private func openSessionID(_ workbench: Workbench, _ sessionId: String) {
        guard !sessionId.isEmpty else { return }
        navigate {
            WindowRouter.shared.showMain()
            workbench.open(sessionId: sessionId)
        }
    }

    private func sessionRow<Trailing: View>(_ workbench: Workbench, _ session: Session,
                                             @ViewBuilder trailing: () -> Trailing) -> some View {
        Button { open(workbench, session) } label: {
            MenuBarSessionRow(session: session, project: workbench.project(session.projectId)?.name, trailing: trailing)
        }
        .buttonStyle(HoverRowStyle())
    }

    private func runningRow(_ workbench: Workbench, _ session: Session) -> some View {
        sessionRow(workbench, session) {
            if let since = ServerTime.date(session.activeSince) {
                Text(since, style: .timer)
                    .font(RiffetFont.caption.monospacedDigit())
                    .foregroundStyle(palette.fg2)
            }
        }
    }

    /// New task and quick chat, side by side under the list.
    @ViewBuilder private var footer: some View {
        PanelRule().padding(.vertical, Space.sm)
        HStack(spacing: Space.sm) {
            Button {
                navigate {
                    WindowRouter.shared.showMain()
                    model.whenReady { $0.showHomeTab(quickChat: false) }
                }
            } label: {
                Label("新建任务", icon: "square.and.pencil").frame(maxWidth: .infinity)
            }
            Button { navigate { QuickPrompt.show() } } label: {
                Label("快速对话", icon: "questionmark.bubble").frame(maxWidth: .infinity)
            }
        }
        .buttonStyle(SolidButtonStyle(kind: .secondary))
        .padding(.horizontal, Space.xs)
        .padding(.bottom, Space.xs)
    }

    /// An approval opened from its row: the whole request, with a way back to the list.
    private func approval(_ workbench: Workbench, _ session: Session, _ interaction: NativeInteraction) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: Space.xs) {
                Button { approvalSession = nil; approvalInteraction = nil } label: {
                    Image(icon: "chevron.left").font(RiffetFont.text(RiffetTextSize.sm))
                }
                .buttonStyle(IconButtonStyle())
                .tip("返回")
                .accessibilityLabel(Text("返回"))
                Text("审批").font(RiffetFont.barTitle).foregroundStyle(palette.fg).lineLimit(1)
                Spacer()
            }
            .frame(height: Space.xxl + Space.xs)
            PanelRule()
            InteractionCardView(workbench: workbench, interaction: interaction, sessionID: session.id, detailsOnly: true, onInteractionChange: { fresh in
                guard approvalSession?.id == session.id,
                      approvalInteraction?.id == interaction.id,
                      approvalInteraction?.revision == interaction.revision else { return }
                approvalInteraction = fresh
                if fresh == nil { approvalSession = nil }
            })
            .frame(height: min(520, max(280, (NSScreen.main?.visibleFrame.height ?? 800) - 180)))
        }
        .task(id: workbench.waitingSessions.first(where: { $0.id == session.id })?.updatedAt) {
            let requested = approvalInteraction
            do {
                let fresh = try await workbench.store.currentInteraction(sessionId: session.id)
                guard !Task.isCancelled, approvalSession?.id == session.id,
                      approvalInteraction?.id == requested?.id,
                      approvalInteraction?.revision == requested?.revision else { return }
                approvalInteraction = fresh
                if fresh == nil { approvalSession = nil }
            } catch { /* Keep the request and its retry controls during a transient disconnect. */ }
        }
        .onChange(of: workbench.waitingSessions.map(\.id)) { _, ids in
            if !ids.contains(session.id) { approvalSession = nil; approvalInteraction = nil }
        }
    }

    private func open(_ workbench: Workbench, _ session: Session) {
        navigate {
            WindowRouter.shared.showMain()
            workbench.open(session)
        }
    }

    /// Closes the panel before bringing the destination forward.
    private func navigate(_ action: () -> Void) {
        MenuBarController.shared.close()
        action()
    }

    private var connectionStatus: (text: String, color: Color) {
        if model.target == .local {
            switch model.server.state {
            case .running: break
            case .starting: return (String(localized: "正在启动"), palette.fg3)
            case .stopped: return (String(localized: "本机服务器没有运行"), palette.warning)
            case .checking: return (String(localized: "检测中"), palette.fg3)
            case .failed: return (String(localized: "异常"), palette.danger)
            }
        }
        if model.workbench?.list.unreachable == true { return (String(localized: "离线"), palette.warning) }
        switch model.phase {
        case .ready:
            let name: String
            switch model.target {
            case .local: name = String(localized: "本机")
            case let .remote(url):
                name = model.servers.first { $0.base == SavedServer.base(of: url) }?.name ?? url.host ?? String(localized: "远程服务器")
            }
            return (String(localized: "已连接 · \(name)"), palette.success)
        case .launching, .connecting: return (String(localized: "连接中"), palette.fg3)
        case .failed, .needsServer: return (String(localized: "未连接"), palette.warning)
        }
    }

    private var serverDetail: String? {
        if model.target != .local { return String(localized: "远程服务器") }
        guard case let .running(server) = model.server.state else { return nil }
        return "\(server.manager.label) · :\(server.record.port)"
    }
}

private struct MenuBarAgentMark: View {
    let agent: String?
    let fallback: String
    let tint: Color
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if let agent, !agent.isEmpty {
                AgentIcon(id: agent, size: Space.lg + Space.xs, color: agentMarkColor(agent, palette) ?? palette.fg2)
            } else {
                Image(icon: fallback).font(RiffetFont.body).foregroundStyle(tint)
            }
        }
        .frame(width: Space.xl, height: Space.xl)
    }
}

/// A session keeps the same leading mark across waiting, running and completed groups.
private struct MenuBarSessionRow<Trailing: View>: View {
    let session: Session
    let project: String?
    @ViewBuilder var trailing: Trailing
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.md) {
            MenuBarAgentMark(agent: session.agent, fallback: "bubble.left", tint: palette.fg3)
            VStack(alignment: .leading, spacing: Space.xxs) {
                Text(verbatim: session.shownTitle.ifEmpty(String(localized: "新会话")))
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                let detail = [project, session.agent.map(backendTitle)].compactMap { $0 }.filter { !$0.isEmpty }
                if !detail.isEmpty {
                    Text(verbatim: detail.joined(separator: " · "))
                        .font(RiffetFont.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing.fixedSize()
        }
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.xs + Space.xxs)
        .contentShape(Rectangle())
    }
}

/// Menu approvals expose at most three preview lines; the complete request opens in the panel.
struct WaitingRow: View {
    let workbench: Workbench
    let session: Session
    let open: () -> Void
    let showDetails: (NativeInteraction) -> Void
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var interaction: NativeInteraction?

    var body: some View {
        Group {
            if let interaction {
                InteractionCardView(workbench: workbench, interaction: interaction, sessionID: session.id, summaryOnly: true,
                                    onOpenDetails: { showDetails(interaction) }, summaryContext: (session, open))
                    .padding(.bottom, Space.xs)
            } else {
                Button(action: open) {
                    MenuBarSessionRow(session: session, project: workbench.project(session.projectId)?.name) {
                        Text("待确认").font(RiffetFont.caption).foregroundStyle(palette.warning).fixedSize()
                    }
                }
                .buttonStyle(HoverRowStyle())
            }
        }
        .animation(reduceMotion ? nil : Motion.standard, value: interaction?.id)
        .task(id: session.updatedAt) {
            let fresh = try? await workbench.store.currentInteraction(sessionId: session.id)
            guard !Task.isCancelled else { return }
            interaction = fresh
        }
    }
}

/// A plugin write approval with its server-provided actions answered right in the panel. The row
/// stays mounted while the decision is in flight (the store keeps it until the server answers), so
/// the spinner replaces nothing and the list does not jump.
private struct MenuBarApprovalRow: View {
    let entry: ServerApproval
    let serverName: String?
    let workbench: Workbench
    @Environment(\.palette) private var palette

    private var approval: PluginApproval { entry.approval }
    private var busy: Bool { workbench.inbox.isDeciding(entry) }
    private var error: String? { workbench.inbox.approvalError(entry) }

    private var source: String {
        let label = approval.pluginLabel(locale: AppLanguage.running.rawValue)
        return [label, serverName].compactMap { value in
            let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? nil : trimmed
        }.joined(separator: " · ")
    }

    private var snippet: String {
        approval.body.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\n", with: " ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            HStack(alignment: .top, spacing: Space.md) {
                Image(icon: "checkmark.shield")
                    .font(RiffetFont.text(RiffetTextSize.sm))
                    .foregroundStyle(palette.warning)
                    .frame(width: Space.xl, height: Space.xl)
                VStack(alignment: .leading, spacing: 0) {
                    Text(source.isEmpty ? String(localized: "插件审批") : source)
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg)
                        .lineLimit(1)
                    Text(approval.title)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let when = ServerTime.date(approval.createdAt) {
                    Text(when, style: .relative)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg4)
                        .fixedSize()
                }
            }
            if !snippet.isEmpty {
                Text(snippet)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(2)
                    .padding(.leading, Space.xl + Space.md)
            }
            HStack(spacing: Space.xs) {
                ForEach(approval.actions, id: \.id) { action in
                    Button(action.label) { submit(action) }
                        .buttonStyle(SolidButtonStyle(kind: kind(for: action)))
                        .disabled(busy)
                }
                if busy {
                    Spinner(size: .mini)
                        .frame(width: Space.lg, height: Space.lg)
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, Space.xl + Space.md)
            if let error {
                Text(error)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.danger)
                    .lineLimit(2)
                    .padding(.leading, Space.xl + Space.md)
            }
        }
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.xs + Space.xxs)
        .accessibilityElement(children: .contain)
    }

    private func kind(for action: PluginApprovalAction) -> SolidButtonStyle.Kind {
        switch action.tone {
        case "danger": return .danger
        case "primary": return .primary
        default: return .secondary
        }
    }

    private func submit(_ action: PluginApprovalAction) {
        guard !busy else { return }
        workbench.inbox.submitApproval(entry, actionID: action.id)
    }
}

/// An `ask_user` question: the row locates the asking conversation, where the answer is written.
private struct MenuBarQuestionRow: View {
    let item: InboxEntry_Question
    let open: () -> Void
    @Environment(\.palette) private var palette

    private var sender: String {
        let label = item.sourceLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        return label.isEmpty ? String(localized: "会话") : label
    }

    var body: some View {
        Button(action: open) {
            HStack(alignment: .top, spacing: Space.md) {
                MenuBarAgentMark(agent: item.agent, fallback: "questionmark.bubble", tint: palette.warning)
                VStack(alignment: .leading, spacing: Space.xxs) {
                    HStack(spacing: Space.xs) {
                        Text(sender)
                            .font(RiffetFont.label)
                            .foregroundStyle(palette.fg)
                            .lineLimit(1)
                        Spacer(minLength: Space.xs)
                        Text(String(localized: "要你回答"))
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.warning)
                            .fixedSize()
                    }
                    Text(item.question.text)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(icon: "chevron.right")
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg4)
            }
            .padding(.horizontal, Space.sm)
            .padding(.vertical, Space.xs + Space.xxs)
            .contentShape(Rectangle())
        }
        .buttonStyle(HoverRowStyle())
        .accessibilityLabel(Text("\(sender)：\(item.question.text)"))
    }
}

/// One inbox notice: source, subject and body, with a per-item mark-read control. Opening it also
/// marks the session's notices read, matching the full inbox.
private struct MenuBarNoticeRow: View {
    let item: InboxEntry_Notice
    let workbench: Workbench
    let open: () -> Void
    @Environment(\.palette) private var palette

    private var notice: RiffetNotice { item.notice }
    private var unread: Bool { notice.readAt == nil }
    private var busy: Bool { workbench.inbox.state.busyNoticeIds.contains(notice.id) }

    private var who: String {
        if let name = item.member?.name, !name.isEmpty { return name }
        if let sender = notice.senderName, !sender.isEmpty { return sender }
        if let title = item.sessionTitle, !title.isEmpty { return title }
        return notice.source == "wakeup" ? String(localized: "定时提醒") : String(localized: "成员消息")
    }

    private var title: String { notice.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }
    private var bodyText: String {
        notice.body.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\n", with: " ")
    }
    private var subject: String? { title.isEmpty || title == who ? nil : title }

    private var symbol: String {
        if notice.source == "wakeup" { return "clock" }
        if notice.source == "terminal" { return "terminal" }
        if title.localizedCaseInsensitiveContains("browser") { return "globe" }
        return "bell"
    }

    var body: some View {
        HStack(alignment: .top, spacing: Space.xxs) {
            Button(action: tapRow) {
                HStack(alignment: .top, spacing: Space.md) {
                    MenuBarAgentMark(agent: symbol == "bell" ? item.agent : nil, fallback: symbol,
                                     tint: unread ? palette.warning : palette.fg3)
                    VStack(alignment: .leading, spacing: Space.xxs) {
                        HStack(spacing: Space.xs) {
                            Text(who)
                                .font(RiffetFont.label)
                                .foregroundStyle(unread ? palette.fg : palette.fg2)
                                .lineLimit(1)
                            Spacer(minLength: Space.xs)
                            if let date = ServerTime.date(notice.createdAt) {
                                Text(date, style: .relative)
                                    .font(RiffetFont.caption)
                                    .foregroundStyle(palette.fg4)
                                    .fixedSize()
                            }
                        }
                        if let subject {
                            Text(subject)
                                .font(RiffetFont.caption)
                                .foregroundStyle(palette.fg2)
                                .lineLimit(1)
                        }
                        if !bodyText.isEmpty {
                            Text(bodyText)
                                .font(RiffetFont.caption)
                                .foregroundStyle(palette.fg3)
                                .lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, Space.sm)
                .padding(.vertical, Space.xs + Space.xxs)
                .contentShape(Rectangle())
            }
            .buttonStyle(HoverRowStyle())

            if unread {
                Button {
                    workbench.inbox.markNoticeRead(id: notice.id)
                } label: {
                    if busy {
                        Spinner(size: .mini)
                    } else {
                        Image(icon: "checkmark").font(RiffetFont.caption)
                    }
                }
                .buttonStyle(IconButtonStyle())
                .disabled(busy)
                .padding(.top, Space.sm)
                .tip("标记已读")
                .accessibilityLabel(Text("标记已读"))
            }
        }
    }

    private func tapRow() {
        if unread, !notice.sessionId.isEmpty {
            workbench.inbox.markSessionNoticesRead(sessionID: notice.sessionId)
        } else if unread {
            workbench.inbox.markNoticeRead(id: notice.id)
        }
        if !notice.sessionId.isEmpty { open() }
    }
}

/// "服务器已停止 · 重新启动 / 查看日志" or "重启服务器以使用新版本": what the health check of the local
/// server found, with the way out. Shown in the menu bar panel and meant for the top of the main
/// window; it renders nothing while the server is fine.
struct ServiceAlertBanner: View {
    var compact = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var dismissal = UUID()

    private var shownAlert: ServiceAlert? {
        guard let alert = model.serviceAlert, compact || alert == .stopped || model.serviceError != nil else { return nil }
        return alert
    }

    var body: some View {
        FeedbackRegion(value: shownAlert) { alert, live in
            NoticeBar(tone: !live ? .neutral : model.serviceError != nil ? .danger : alert == .stopped ? .warning : .neutral,
                      symbol: alert == .stopped ? "exclamationmark.triangle" : "info.circle",
                      text: text(alert, live: live), floating: !compact, textLineLimit: 5) {
                actions(alert, live: live)
            }
            .padding(.horizontal, compact ? 0 : Space.md)
            .padding(.top, compact ? 0 : Space.sm)
        }
        .id(dismissal)
    }

    /// One block of text: what happened, then what stands in the way (conversations a restart waits for, the last error).
    private func text(_ alert: ServiceAlert, live: Bool) -> String {
        guard live else { return alert.message }
        var lines = [alert == .stopped && !model.canRecoverService ? String(localized: "本机服务器已停止，在终端重新运行 riffet start") : alert.message]
        if let blockers = model.server.restartBlockers, !blockers.isEmpty || model.server.restartProblem != nil {
            lines += [model.server.restartProblem].compactMap { $0 }
                + blockers.map { "\($0.title.isEmpty ? backendLabel($0.backendId) : $0.title) · \($0.reasonLabel)" }
        }
        if let error = model.serviceError { lines.append(error) }
        return lines.joined(separator: "\n")
    }

    @ViewBuilder
    private func actions(_ alert: ServiceAlert, live: Bool) -> some View {
        if !live {
            if model.serviceAlert == nil, model.phase == .ready {
                Text("已恢复").font(RiffetFont.caption).foregroundStyle(palette.fg3)
            }
        } else {
            HStack(spacing: Space.xs) {
                if model.recoveringService { Spinner(size: .mini) }
                if model.server.restartBlockers?.isEmpty == false || model.server.restartProblem != nil {
                    // A restart waiting for these conversations: go ahead now, or give it up.
                    Button("取消") { model.server.cancelRestart() }.buttonStyle(ChipButtonStyle())
                    Button("仍然重启") { model.server.restartAnyway() }.buttonStyle(SolidButtonStyle(kind: .secondary))
                } else {
                    if case .outdated = alert {
                        Button("稍后") {
                            guard shownAlert == alert else { return }
                            model.dismissServiceAlert()
                            dismissal = UUID()
                        }.buttonStyle(ChipButtonStyle())
                    }
                    Button("查看日志") { model.server.openLog() }.buttonStyle(ChipButtonStyle())
                    if model.server.appAgentStatus == .requiresApproval {
                        Button("登录项设置") { SMAppService.openSystemSettingsLoginItems() }.buttonStyle(ChipButtonStyle())
                    }
                    if model.canRecoverService {
                        Button(alert.actionTitle) {
                            guard shownAlert == alert else { return }
                            Task { await model.recoverService() }
                        }
                        .buttonStyle(SolidButtonStyle(kind: alert == .stopped ? .primary : .secondary))
                        .disabled(model.recoveringService)
                    }
                }
            }
            .fixedSize()
        }
    }
}
