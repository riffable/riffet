import SwiftUI
import RiffetKit

/// Run a saved definition by id and version. Editing a plan stays in the server's workflow library.
struct SessionWorkflows: View {
    let workbench: Workbench
    let session: Session
    @State private var choices: [WorkflowDefinition] = []
    @State private var selected: String?
    @State private var inspected: String?
    @State private var input = ""
    @State private var requestId = UUID()
    @State private var loading = true
    @State private var starting = false
    @State private var error: OperationFailure?
    @State private var actionToast: RiffetToast?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    private var controller: WorkflowSessionController { workbench.workflowSession }
    private var current: Bool {
        workbench.selected?.id == session.id && controller.activeSessionId == session.id &&
        workbench.isObjectServerAvailable(session.id)
    }
    private var definition: WorkflowDefinition? { choices.first { $0.id == selected } }
    private var run: WorkflowRun? { controller.runs.first { $0.id == inspected } }

    var body: some View {
        SheetScaffold(Text("工作流"), detail: Text(session.shownTitle), width: .form,
            primary: definition.map { plan in
                SheetAction("运行", isEnabled: current && !starting && !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                    Task { await start(plan) }
                }
            }, cancelTitle: "关闭", busy: starting) {
                VStack(alignment: .leading, spacing: Space.md) {
                    if let error { SettingsErrorText(message: error.message, details: error.detail, retry: definition == nil ? { Task { await load() } } : nil) }
                    if let run {
                        WorkflowRunDetailOverlay(run: run, busy: !current || controller.busyRunIds.contains(run.id),
                            decisionNotes: Binding(get: { controller.decisionNotes }, set: { controller.decisionNotes = $0 }),
                            onAction: { action in
                                guard current else { return }
                                Task {
                                    if let failure = await controller.perform(action, on: run, api: workbench.host.api) {
                                        actionToast = failure.toast
                                    }
                                }
                            }, onOpenSession: { id in dismiss(); workbench.open(sessionId: id) },
                            onClose: { inspected = nil })
                        if run.attempts.contains(where: { $0.worktreeProjectId != nil }) {
                            DeliveryReview(workbench: workbench, run: run).id(run.id)
                        }
                    } else if let plan = definition {
                        Button { selected = nil; error = nil } label: { Label(plan.plan.name, icon: "chevron.left") }
                            .buttonStyle(ChipButtonStyle())
                        steps(plan.plan)
                        OrchestrationTextArea(text: $input, placeholder: String(localized: "描述任务"), minHeight: 100, maxHeight: 180)
                            .onChange(of: input) { requestId = UUID() }
                    } else {
                        if loading { Spinner(size: .small) }
                        if let draft = controller.draft, draft.sessionId == session.id {
                            InfoSection(title: String(localized: "草稿"), count: draft.plan.steps.count) { steps(draft.plan) }
                        }
                        if !choices.isEmpty {
                            InfoSection(title: String(localized: "发起协作"), count: choices.count) {
                                ForEach(choices, id: \.id) { item in
                                    row(item.plan.name, detail: "v\(item.version)") {
                                        error = nil
                                        selected = item.id
                                        requestId = UUID()
                                    }
                                }
                            }
                        }
                        if !controller.runs.isEmpty {
                            InfoSection(title: String(localized: "运行记录"), count: controller.runs.count) {
                                ForEach(controller.runs, id: \.id) { item in
                                    row(item.plan.name, detail: ServerTime.relative(item.createdAt) ?? "") { inspected = item.id }
                                }
                            }
                        }
                        if !loading, choices.isEmpty, controller.runs.isEmpty, controller.draft == nil, error == nil {
                            Text("暂无工作流").font(RiffetFont.label).foregroundStyle(palette.fg3)
                        }
                        Button("在 Web 中编辑工作流") {
                            WebHandoff.open(.workflows(projectId: session.projectId), for: session, in: workbench)
                        }.buttonStyle(ChipButtonStyle())
                    }
                }
                .disabled(starting)
            }
            .riffetToast($actionToast, alignment: .top, inset: Space.md)
            .task { await load() }
    }

    private func row(_ title: String, detail: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Text(title.isEmpty ? String(localized: "工作流") : title).font(RiffetFont.label).lineLimit(1)
                Spacer()
                Text(detail).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                Image(icon: "chevron.right").font(RiffetFont.footnote).foregroundStyle(palette.fg4)
            }.padding(Space.sm).contentShape(Rectangle())
        }.buttonStyle(HoverRowStyle())
    }

    private func steps(_ plan: WorkflowPlan) -> some View {
        ForEach(plan.steps, id: \.id) { step in
            HStack {
                Text(step.title.isEmpty ? step.id : step.title).font(RiffetFont.label)
                Spacer()
                if let agent = step.agent { Text(agent).font(RiffetFont.caption).foregroundStyle(palette.fg3) }
            }.padding(.horizontal, Space.sm)
        }
    }

    private func load() async {
        guard let api = workbench.host.api else { loading = false; error = OperationFailure(String(localized: "服务器未连接")); return }
        loading = true
        defer { loading = false }
        await controller.refresh(sessionId: session.id, api: api)
        do {
            let result = try await api.projectWorkflows(projectId: session.projectId, plansOnly: true)
            guard !Task.isCancelled, current else { return }
            choices = result.definitions
            error = nil
        } catch { if !Task.isCancelled { self.error = OperationFailure(error, fallback: String(localized: "无法加载工作流")) } }
    }

    private func start(_ definition: WorkflowDefinition) async {
        guard current, !starting, let api = workbench.host.api else { return }
        starting = true
        defer { starting = false }
        let request = WorkflowStart(requestId: requestId.uuidString, projectId: session.projectId,
            sessionId: session.id, workItemId: session.workItemId, definitionId: definition.id,
            version: KotlinInt(int: definition.version), plan: nil, input: input, attachments: nil, context: nil, references: nil)
        do {
            _ = try await api.startWorkflow(projectId: session.projectId, request: request)
            guard current, workbench.host.api === api else { return }
            await controller.refresh(sessionId: session.id, api: api)
            dismiss()
        } catch {
            guard !Task.isCancelled, controller.activeSessionId == session.id else { return }
            self.error = OperationFailure(error, fallback: String(localized: "无法启动工作流"))
        }
    }
}
