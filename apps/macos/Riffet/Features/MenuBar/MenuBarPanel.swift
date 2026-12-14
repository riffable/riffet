import ServiceManagement
import SwiftUI
import RiffetKit

/// The menu bar item's panel (`MenuBarController`): conversations waiting and running, and the ways into
/// the app. Approvals can be answered here; anything else closes the panel and brings the app forward.
struct MenuBarPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
                    sessions(workbench)
                } else {
                    Text(phaseText)
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg3)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, Space.lg)
                }
                footer
            }
        }
        .padding(Space.xs)
        .frame(width: 340)
    }

    /// The server's state only when it needs attention; a healthy one keeps its manager and port in the tooltip.
    private var header: some View {
        HStack(spacing: Space.sm) {
            HStack(spacing: Space.sm) {
                BrandMark(front: palette.fg, back: palette.accent)
                    .frame(width: Space.lg, height: Space.lg)
                Text("Riffet")
                    .font(RiffetFont.text(RiffetTextSize.sm, weight: .semibold))
                    .foregroundStyle(palette.fg)
            }
            .tip(serverDetail ?? "")
            Spacer(minLength: Space.sm)
            if let serverText {
                HStack(spacing: Space.xs + Space.xxs) {
                    Circle().fill(serverColor).frame(width: 6, height: 6)
                    Text(serverText).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                }
            }
            HStack(spacing: 0) {
                Button { navigate { WindowRouter.shared.showSettings() } } label: {
                    Image(icon: "gearshape").font(RiffetFont.text(RiffetTextSize.sm))
                }
                .tip("设置")
                .accessibilityLabel(Text("设置"))
                Button { NSApp.terminate(nil) } label: {
                    Image(icon: "power").font(RiffetFont.text(RiffetTextSize.sm))
                }
                .tip("退出 Riffet（服务器继续运行）")
                .accessibilityLabel(Text("退出 Riffet（服务器继续运行）"))
            }
            .buttonStyle(IconButtonStyle())
        }
        .padding(.leading, Space.sm)
        .frame(height: Space.xxl + Space.xs)
    }

    /// The panel sizes to its content: rows fade in and out as conversations start and finish, and
    /// past a screenful the list scrolls instead of the panel growing down the screen.
    private func sessions(_ workbench: Workbench) -> some View {
        let waiting = workbench.waitingSessions
        let running = workbench.activeSessions.filter { $0.state != .waiting }
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if waiting.isEmpty && running.isEmpty {
                    Text("没有运行中的会话")
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg3)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, Space.lg)
                        .transition(.opacity)
                }
                ForEach(waiting, id: \.id) { session in
                    WaitingRow(workbench: workbench, session: session, open: { open(workbench, session) }) { interaction in
                        approvalSession = session
                        approvalInteraction = interaction
                    }
                    .transition(.opacity)
                }
                ForEach(running, id: \.id) { session in
                    runningRow(workbench, session)
                        .transition(.opacity)
                }
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: 420)
        .fixedSize(horizontal: false, vertical: true)
        .animation(reduceMotion ? nil : Motion.standard, value: waiting.map(\.id) + [""] + running.map(\.id))
    }

    /// A conversation as the sidebar shows it: its state mark, title and project, and how long it has run.
    private func runningRow(_ workbench: Workbench, _ session: Session) -> some View {
        Button { open(workbench, session) } label: {
            MenuBarSessionRow(session: session, project: workbench.project(session.projectId)?.name) {
                if let since = ServerTime.date(session.activeSince) {
                    Text(since, style: .timer)
                        .font(RiffetFont.caption.monospacedDigit())
                        .foregroundStyle(palette.fg4)
                        .fixedSize()
                }
            }
        }
        .buttonStyle(HoverRowStyle())
    }

    /// New task and quick chat, side by side under the list.
    private var footer: some View {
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
        .padding(.top, Space.sm)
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

    private var phaseText: String {
        switch model.phase {
        case .needsServer: String(localized: "本机服务器没有运行")
        case let .failed(message): message
        default: String(localized: "正在连接…")
        }
    }

    /// Nil while the local server runs or the remote one is connected.
    private var serverText: String? {
        if model.target != .local { return model.phase == .ready ? nil : String(localized: "远程服务器") }
        switch model.server.state {
        case .running: return nil
        case .starting: return String(localized: "正在启动")
        case .stopped: return String(localized: "未运行")
        case .checking: return String(localized: "检测中")
        case .failed: return String(localized: "异常")
        }
    }

    private var serverDetail: String? {
        if model.target != .local { return String(localized: "远程服务器") }
        guard case let .running(server) = model.server.state else { return nil }
        return "\(server.manager.label) · :\(server.record.port)"
    }

    private var serverColor: Color {
        if model.target != .local { return model.phase == .ready ? palette.success : palette.warning }
        switch model.server.state {
        case .running: return palette.success
        case .failed: return palette.danger
        default: return palette.warning
        }
    }
}

/// One conversation in the panel: the sidebar's state mark, the title over its project, and a trailing note.
private struct MenuBarSessionRow<Trailing: View>: View {
    let session: Session
    let project: String?
    @ViewBuilder var trailing: Trailing
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.sm) {
            SessionStateMark(state: session.state).frame(width: Space.lg)
            VStack(alignment: .leading, spacing: 0) {
                Text(session.shownTitle.ifEmpty(String(localized: "新会话")))
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                if let project {
                    Text(project).font(RiffetFont.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing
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
                                    onOpenDetails: { showDetails(interaction) }, summaryContext: (session.shownTitle, open))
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
            interaction = try? await workbench.store.currentInteraction(sessionId: session.id)
        }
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
