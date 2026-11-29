import ServiceManagement
import SwiftUI
import RiffetKit

/// The menu bar item: a mark that turns into a count while conversations run or wait. With
/// "在菜单栏显示运行进度" on it says more: how many wait, or which conversation runs and for how long.
struct MenuBarLabel: View {
    static let progressKey = "riffet.menu-bar-progress"

    private static let mark = BrandMark.templateImage()

    let model: AppModel
    @AppStorage(MenuBarLabel.progressKey) private var showProgress = false

    var body: some View {
        let workbench = model.workbench
        let waiting = workbench?.waitingSessions.count ?? 0
        let running = (workbench?.activeSessions.count ?? 0) - waiting
        HStack(spacing: 3) {
            if waiting > 0 {
                Image(icon: "exclamationmark.bubble.fill")
            } else {
                Image(nsImage: Self.mark)
            }
            if showProgress, waiting > 0 {
                Text("\(waiting) 待确认")
            } else if showProgress, running == 1, let session = workbench?.activeSessions.first(where: { $0.state != .waiting }) {
                RunningProgress(session: session)
            } else if showProgress, running > 1 {
                Text("\(running) 个运行中")
            } else if waiting > 0 {
                Text("\(waiting)")
            } else if running > 0 {
                Text("\(running)")
            }
        }
    }
}

/// The running conversation's title and elapsed time. It exists only while one conversation runs,
/// so the one-second timeline does not tick when nothing does; the fixed-width digits ("05:12") keep
/// the item from shifting every second.
private struct RunningProgress: View {
    let session: Session

    var body: some View {
        let title = session.shownTitle.ifEmpty(String(localized: "新会话"))
        let shown = title.count > 16 ? String(title.prefix(16)) + "…" : title
        if let since = ServerTime.date(session.activeSince) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text("\(shown) \(Self.elapsed(context.date.timeIntervalSince(since)))").monospacedDigit()
            }
        } else {
            Text(shown)
        }
    }

    private static func elapsed(_ interval: TimeInterval) -> String {
        let seconds = max(0, Int(interval))
        let (hours, minutes) = (seconds / 3600, seconds % 3600 / 60)
        return hours > 0
            ? String(format: "%d:%02d:%02d", hours, minutes, seconds % 60)
            : String(format: "%02d:%02d", minutes, seconds % 60)
    }
}

/// Current conversations and shortcuts into the app. Approvals stay available in the menu;
/// navigation closes it before bringing the destination forward.
struct MenuBarPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openSettings) private var openSettings
    @State private var windowAnchor = NSView()
    @State private var approvalSession: Session?
    @State private var approvalInteraction: NativeInteraction?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            header
            Rectangle().fill(palette.lineStrong).frame(height: 0.5)
            ServiceAlertBanner(compact: true)
            if let workbench = model.workbench {
                if let session = approvalSession, let interaction = approvalInteraction {
                    VStack(spacing: 0) {
                        HStack {
                            Button { approvalSession = nil; approvalInteraction = nil } label: { Image(icon: "chevron.left") }
                                .buttonStyle(IconButtonStyle()).accessibilityLabel(Text("返回"))
                            Text("审批").font(RiffetFont.barTitle).lineLimit(1)
                            Spacer()
                        }
                        .padding(.horizontal, Space.sm).padding(.vertical, Space.xs)
                        Divider()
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
                } else {
                    sessions(workbench)
                }
            } else {
                Text(phaseText)
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg2)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Space.lg)
            }
            HStack(spacing: Space.sm) {
                Button {
                    navigate {
                        WindowRouter.shared.showMain()
                        model.whenReady { $0.showHomeTab(quickChat: false) }
                    }
                } label: {
                    HStack(spacing: Space.xs + Space.xxs) {
                        Image(icon: "square.and.pencil")
                            .font(RiffetFont.label)
                            .imageScale(.medium)
                            .foregroundStyle(palette.fg2)
                        Text("新建任务")
                    }
                    .frame(maxWidth: .infinity)
                }
                Button { navigate { QuickPrompt.show() } } label: {
                    HStack(spacing: Space.xs + Space.xxs) {
                        Image(icon: "questionmark.bubble")
                            .font(RiffetFont.label)
                            .imageScale(.medium)
                            .foregroundStyle(palette.fg2)
                        Text("快速对话")
                    }
                    .frame(maxWidth: .infinity)
                }
            }
            .buttonStyle(MenuBarKeycapButtonStyle())
        }
        .padding(Space.md)
        .frame(width: 360)
        .background(palette.bgPopover.opacity(colorScheme == .dark ? 0.84 : 0.86))
        .background(MenuBarWindowAnchor(view: windowAnchor).frame(width: 0, height: 0))
    }

    /// The server's state only when it needs attention; a healthy one keeps its manager and port in the tooltip.
    private var header: some View {
        HStack(spacing: Space.sm) {
            HStack(spacing: Space.sm) {
                BrandMark(front: palette.fg, back: palette.accent)
                    .frame(width: 18, height: 18)
                Text("Riffet")
                    .font(RiffetFont.text(RiffetTextSize.sm, weight: .semibold))
                    .foregroundStyle(palette.fg)
            }
            .help(serverDetail ?? "")
            Spacer()
            if let serverText {
                Circle().fill(serverColor).frame(width: 6, height: 6)
                Text(serverText).font(RiffetFont.footnote).foregroundStyle(palette.fg3)
            }
            HStack(spacing: Space.xxs) {
                Button { navigate { openSettings(); NSApp.activate() } } label: { Image(icon: "gearshape") }
                    .help("设置")
                    .accessibilityLabel(Text("设置"))
                Button { NSApp.terminate(nil) } label: { Image(icon: "power") }
                    .help("退出 Riffet（服务器继续运行）")
                    .accessibilityLabel(Text("退出 Riffet（服务器继续运行）"))
            }
            .buttonStyle(IconButtonStyle())
        }
    }

    /// The panel sizes to its content: rows fade in and out as conversations start and finish, and
    /// past a screenful the list scrolls instead of the panel growing down the screen.
    private func sessions(_ workbench: Workbench) -> some View {
        let waiting = workbench.waitingSessions
        let running = workbench.activeSessions.filter { $0.state != .waiting }
        return ScrollView {
            VStack(alignment: .leading, spacing: Space.xxs) {
                if waiting.isEmpty && running.isEmpty {
                    Text("没有运行中的会话")
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg2)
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

    private func runningRow(_ workbench: Workbench, _ session: Session) -> some View {
        Button { open(workbench, session) } label: {
            HStack(spacing: Space.sm) {
                Spinner(size: .mini).frame(width: 14)
                VStack(alignment: .leading, spacing: 1) {
                    Text(session.shownTitle.ifEmpty(String(localized: "新会话"))).font(RiffetFont.label).foregroundStyle(palette.fg).lineLimit(1)
                    if let project = workbench.project(session.projectId) {
                        Text(project.name).font(RiffetFont.footnote).foregroundStyle(palette.fg3).lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let since = ServerTime.date(session.activeSince) {
                    Text(since, style: .timer)
                        .font(RiffetFont.footnote.monospacedDigit())
                        .foregroundStyle(palette.fg3)
                        .fixedSize()
                }
            }
            .padding(.horizontal, Space.sm)
            .padding(.vertical, Space.xs)
        }
        .buttonStyle(HoverRowStyle())
    }

    private func open(_ workbench: Workbench, _ session: Session) {
        navigate {
            WindowRouter.shared.showMain()
            workbench.open(session)
        }
    }

    private func navigate(_ action: () -> Void) {
        windowAnchor.window?.orderOut(nil)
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

/// Tactile keycap button for the menu bar footer: concentric `Radius.container` corner radius,
/// 36pt height, subtle top-lit gradient surface, 0.5pt crisp border with top inner highlight, and
/// damped 0.975 press scale.
private struct MenuBarKeycapButtonStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        KeycapBody(
            configuration: configuration,
            palette: palette,
            colorScheme: colorScheme,
            enabled: enabled,
            reduceMotion: reduceMotion
        )
    }

    private struct KeycapBody: View {
        let configuration: Configuration
        let palette: Palette
        let colorScheme: ColorScheme
        let enabled: Bool
        let reduceMotion: Bool
        @State private var hovering = false

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
            let dark = colorScheme == .dark
            configuration.label
                .font(RiffetFont.barTitle)
                .foregroundStyle(palette.fg)
                .padding(.horizontal, Space.sm)
                .frame(maxWidth: .infinity)
                .frame(height: 36)
                .background {
                    shape.fill(surfaceFill(dark: dark))
                        .elevation(configuration.isPressed ? nil : .raised)
                }
                .overlay {
                    shape.inset(by: 0.5).strokeBorder(
                        LinearGradient(
                            colors: [
                                Color.white.opacity(dark ? 0.11 : 0.78),
                                Color.white.opacity(0),
                            ],
                            startPoint: .top,
                            endPoint: .center
                        ),
                        lineWidth: 0.5
                    )
                }
                .overlay {
                    shape.strokeBorder(
                        dark ? Color.black.opacity(0.35) : palette.lineStrong,
                        lineWidth: 0.5
                    )
                }
                .scaleEffect(configuration.isPressed && !reduceMotion ? 0.975 : 1)
                .opacity(enabled ? (configuration.isPressed ? 0.92 : 1) : 0.5)
                .contentShape(shape)
                .onHover { hovering = $0 && enabled }
                .animation(reduceMotion ? nil : Motion.fast, value: hovering)
                .animation(reduceMotion ? nil : Motion.fast, value: configuration.isPressed)
        }

        private func surfaceFill(dark: Bool) -> AnyShapeStyle {
            if dark {
                let alpha = configuration.isPressed ? 0.11 : hovering ? 0.10 : 0.07
                return AnyShapeStyle(Color.white.opacity(alpha))
            }
            if configuration.isPressed {
                return AnyShapeStyle(palette.bgActive)
            }
            let top = hovering ? palette.bgElevated : palette.bgElevated.opacity(0.96)
            let bottom = hovering ? palette.bgSubtle.opacity(0.75) : palette.bgSubtle
            return AnyShapeStyle(LinearGradient(colors: [top, bottom], startPoint: .top, endPoint: .bottom))
        }
    }
}

/// Captures only this menu's window, so opening a destination never hides another app window.
private struct MenuBarWindowAnchor: NSViewRepresentable {
    let view: NSView

    func makeNSView(context: Context) -> NSView { view }
    func updateNSView(_ view: NSView, context: Context) {}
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
                    HStack(spacing: Space.sm) {
                        Circle().fill(palette.warning).frame(width: 6, height: 6).frame(width: 14)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(session.shownTitle.ifEmpty(String(localized: "新会话"))).font(RiffetFont.label).foregroundStyle(palette.fg).lineLimit(1)
                            Text("等待你确认").font(RiffetFont.footnote).foregroundStyle(palette.fg3)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, Space.sm)
                    .padding(.vertical, Space.xs)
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
