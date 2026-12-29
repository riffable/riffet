import SwiftUI
import RiffetKit

extension Workbench {
    func foregroundMember(_ session: Session) -> AgentMember? {
        guard !isRemoteSession(session), session.origin?.kind != "assistant" else { return nil }
        return member(of: session)
    }
}

private extension AssistantRunSummary {
    var active: Bool { state == "queued" || state == "running" }
    var label: String {
        switch state {
        case "queued": String(localized: "排队中")
        case "running": String(localized: "运行中")
        case "failed": String(localized: "失败")
        default: switch outcome {
        case "ask": String(localized: "需确认")
        case "tell": String(localized: "已汇报")
        case "silent": String(localized: "静默")
        default: String(localized: "已完成")
        }
        }
    }
}

/// The wide aside and the narrow conversation-info popover share the same report rows.
struct MemberRunsSection: View {
    let workbench: Workbench
    let member: AgentMember
    var onOpen: (() -> Void)?
    @Environment(\.palette) private var palette
    @Environment(\.scenePhase) private var phase
    @Environment(\.covered) private var covered
    @State private var runs: [AssistantRunSummary] = []
    @State private var expanded = false
    @State private var selected: AssistantRunSummary?
    @State private var error: String?

    private var visible: Bool { phase == .active && !covered && workbench.connected }
    private var shown: [AssistantRunSummary] { expanded ? runs : Array(runs.prefix(3)) }

    var body: some View {
        VStack(spacing: 0) {
            if !runs.isEmpty || error != nil {
                InfoSection(title: String(localized: "后台运行"), count: runs.count) {
                    if let error { SettingsErrorText(message: error) }
                    ForEach(shown, id: \.id) { run in
                        Button { selected = run } label: {
                            HStack(spacing: Space.sm) {
                                if run.active { Spinner(size: .mini) }
                                Text(run.title).foregroundStyle(palette.fg2).lineLimit(1)
                                Spacer(minLength: Space.xs)
                                Text(run.label).foregroundStyle(run.state == "failed" ? palette.danger : run.outcome == "ask" ? palette.warning : palette.fg3)
                                    .fixedSize()
                            }
                            .font(RiffetFont.caption)
                            .padding(.horizontal, Space.sm)
                            .frame(height: DisplayPreferences.shared.style.layout.sidebarRow)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(HoverRowStyle())
                    }
                    if runs.count > 3 {
                        Button(expanded ? "收起" : "查看全部") { expanded.toggle() }
                            .buttonStyle(ChipButtonStyle())
                    }
                }
            }
        }
        .task(id: visible) {
            guard visible, let api = workbench.host.api else { return }
            repeat {
                do {
                    let next = try await api.teamMemberRuns(id: member.id, limit: 20)
                    guard !Task.isCancelled, workbench.host.api === api else { return }
                    if next != runs { runs = next }
                    if let selected { self.selected = runs.first { $0.id == selected.id } ?? selected }
                    error = nil
                } catch {
                    guard !Task.isCancelled, workbench.host.api === api else { return }
                    if error.riffetStatus == 404 { return }
                    self.error = error.riffetMessage
                }
                if onOpen != nil { return }
                let interval = runs.contains(where: \.active) ? BudgetsKt.LIST_POLL_MS_FALLBACK : BudgetsKt.LIST_POLL_MS_PUSHED
                do { try await Task.sleep(for: .milliseconds(Int(interval))) } catch { return }
            } while !Task.isCancelled
        }
        .sheet(isPresented: Binding(get: { selected != nil }, set: { if !$0 { selected = nil } })) {
            if let run = selected {
                let open = run.sessionId.map { id in
                    SheetAction("查看记录") {
                        selected = nil
                        onOpen?()
                        workbench.open(sessionId: id)
                    }
                }
                SheetScaffold(Text(run.title), detail: Text(run.label),
                    primary: open ?? SheetAction("关闭") { selected = nil },
                    cancelTitle: open == nil ? nil : "关闭") {
                    VStack(alignment: .leading, spacing: Space.md) {
                        if let error = run.error {
                            SettingsErrorText(message: String(localized: "后台运行失败"), details: ErrorsKt.safeErrorDiagnostic(text: error))
                        }
                        if let text = run.text { MarkdownView(source: text).textSelection(.enabled) }
                    }
                }
            }
        }
    }
}
