import SwiftUI
import RiffetKit

/// In-session workflow state for iOS conversations.
@MainActor
@Observable
final class WorkflowSessionModel {
    private(set) var runs: [WorkflowRun] = []
    private(set) var busyRunIds: Set<String> = []
    private(set) var error: String?
    @ObservationIgnored private var activeSessionId: String?
    @ObservationIgnored private var pollTask: Task<Void, Never>?

    var activeRun: WorkflowRun? {
        runs.first { $0.status.isActive || $0.status == .paused } ?? runs.first
    }

    deinit { pollTask?.cancel() }

    func bind(sessionId: String?, workbench: Workbench) {
        guard let sessionId, workbench.isConnected, let api = workbench.api else {
            stop()
            runs = []
            error = nil
            return
        }
        guard sessionId != activeSessionId else { return }
        stop()
        activeSessionId = sessionId
        runs = []
        error = nil
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                let active: Bool = {
                    guard let self, self.activeSessionId == sessionId else { return false }
                    return true
                }()
                guard active else { return }
                let response = try? await api.sessionWorkflows(sessionId: sessionId)
                if Task.isCancelled { return }
                let delayMs: Int? = {
                    guard let self, self.activeSessionId == sessionId else { return nil }
                    if let response { self.runs = response.runs }
                    return self.runs.contains { $0.status.isActive } ? 3_000 : 15_000
                }()
                guard let delayMs else { return }
                try? await Task.sleep(for: .milliseconds(delayMs))
            }
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
        activeSessionId = nil
    }

    func perform(_ action: WorkflowAction, on run: WorkflowRun, api: RiffetApi?) async {
        guard let api, !busyRunIds.contains(run.id) else { return }
        busyRunIds.insert(run.id)
        error = nil
        defer { busyRunIds.remove(run.id) }
        do {
            let updated = try await api.workflowAction(projectId: run.projectId, runId: run.id, action: action)
            if let idx = runs.firstIndex(where: { $0.id == updated.id }) {
                runs[idx] = updated
            }
        } catch {
            self.error = error.riffetMessage
        }
    }
}

/// Compact inline Workflow card shown above the iOS composer dock. Tapping opens `WorkflowRunSheet`.
struct WorkflowRunCardView: View {
    let run: WorkflowRun
    let onOpen: () -> Void
    @Environment(\.palette) private var palette

    private var totalSteps: Int { max(1, run.plan.steps.count) }
    private var completedSteps: Int {
        run.plan.steps.filter { step in
            let st = run.latestAttempt(stepId: step.id)?.status
            return st == .completed || st == .skipped
        }.count
    }
    private var waitingCount: Int { run.waitingHumanSteps.count }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        Button(action: onOpen) {
            HStack(spacing: RiffetMetrics.floatingGap) {
                if run.status == .running {
                    // perf-rules: allow 仅 running 分支渲染，结束即移除
                    ProgressView().controlSize(.small).frame(width: 18, height: 18)
                } else {
                    Image(systemName: "square.stack.3d.up")
                        .riffetFont(.caption)
                        .foregroundStyle(statusColor)
                        .frame(width: 18, height: 18)
                }
                Text(run.plan.name.isEmpty ? "Workflow" : run.plan.name)
                    .riffetFont(.label, weight: .medium)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                Text("\(completedSteps)/\(totalSteps)")
                    .riffetFont(.caption)
                    .monospacedDigit()
                    .foregroundStyle(palette.fg3)
                    .fixedSize()
                Spacer(minLength: 4)
                if waitingCount > 0 {
                    Text(String(localized: "等你确认", bundle: .riffet))
                        .riffetFont(.caption, weight: .medium)
                        .foregroundStyle(palette.warning)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, RiffetMetrics.floatingGap)
                        .padding(.vertical, RiffetMetrics.floatingGap / 4)
                        .background(palette.warningSoft, in: Capsule())
                } else if !statusText.isEmpty {
                    Text(statusText)
                        .riffetFont(.caption)
                        .foregroundStyle(statusColor)
                        .lineLimit(1)
                        .fixedSize()
                }
                Image(systemName: "chevron.right")
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
            }
            .frame(minHeight: RiffetMetrics.hitTarget)
            .padding(.horizontal, RiffetMetrics.groupInset)
            .contentShape(Rectangle())
            .dockSurface()
            .overlay(shape.strokeBorder(waitingCount > 0 ? palette.warning.opacity(0.45) : .clear, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private var statusText: String {
        switch run.status {
        case .running: String(localized: "运行中", bundle: .riffet)
        case .paused: String(localized: "已暂停", bundle: .riffet)
        case .waiting: String(localized: "等你确认", bundle: .riffet)
        case .completed: String(localized: "已完成", bundle: .riffet)
        case .failed: String(localized: "失败", bundle: .riffet)
        case .cancelled: String(localized: "已停止", bundle: .riffet)
        default: ""
        }
    }

    private var statusColor: Color {
        switch run.status {
        case .waiting: palette.warning
        case .failed: palette.danger
        case .running: palette.accent
        default: palette.fg3
        }
    }
}

/// Mobile-ergonomic Stage-Grouped Vertical Pipeline sheet (`workflowStages(run.plan)`).
struct WorkflowRunSheet: View {
    let run: WorkflowRun
    let busy: Bool
    let error: String?
    let onAction: (WorkflowAction) -> Void
    let onOpenSession: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var decisionNotes: [String: String] = [:]

    private var stages: [[WorkflowStep]] { WorkflowsKt.workflowStages(plan: run.plan) }
    private var totalSteps: Int { max(1, run.plan.steps.count) }
    private var completedSteps: Int {
        run.plan.steps.filter { step in
            let st = run.latestAttempt(stepId: step.id)?.status
            return st == .completed || st == .skipped
        }.count
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // Header summary + progress bar + run controls
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("\(completedSteps)/\(totalSteps)")
                                .riffetFont(.caption)
                                .monospacedDigit()
                                .foregroundStyle(palette.fg2)
                            Spacer()
                            if run.status == .running {
                                Button(String(localized: "暂停", bundle: .riffet)) { onAction(WorkflowActionPause.shared) }
                                    .riffetFont(.caption, weight: .medium)
                                    .foregroundStyle(palette.accent)
                                    .disabled(busy)
                            } else if run.status == .paused {
                                Button(String(localized: "继续", bundle: .riffet)) { onAction(WorkflowActionResume.shared) }
                                    .riffetFont(.caption, weight: .medium)
                                    .foregroundStyle(palette.accent)
                                    .disabled(busy)
                            }
                            if !run.status.isTerminal {
                                Button(String(localized: "停止", bundle: .riffet)) { onAction(WorkflowActionCancel.shared) }
                                    .riffetFont(.caption, weight: .medium)
                                    .foregroundStyle(palette.danger)
                                    .disabled(busy)
                            }
                        }
                        ProgressView(value: Double(completedSteps), total: Double(totalSteps))
                            .tint(run.status == .failed ? palette.danger : palette.accent)
                        if let error, !error.isEmpty {
                            Text(error).riffetFont(.caption).foregroundStyle(palette.danger)
                        }
                    }

                    // Stage-grouped vertical pipeline
                    ForEach(Array(stages.enumerated()), id: \.offset) { stageIndex, stageSteps in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(String(localized: "阶段 \(stageIndex + 1)", bundle: .riffet))
                                .riffetFont(.caption, weight: .medium)
                                .foregroundStyle(palette.fg3)
                            ForEach(stageSteps, id: \.id) { step in
                                stepCard(step, attempt: run.latestAttempt(stepId: step.id))
                            }
                        }
                    }
                }
                .padding(RiffetMetrics.pageInset)
            }
            .background(palette.bg)
            .navigationTitle(run.plan.name.isEmpty ? "Workflow" : run.plan.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "完成", bundle: .riffet)) { dismiss() }
                }
            }
        }
    }

    @ViewBuilder
    private func stepCard(_ step: WorkflowStep, attempt: WorkflowAttempt?) -> some View {
        let status = attempt?.status ?? .unknown
        let needsDecision = step.isOwnerDecision && status == .waiting && attempt != nil
        let seatSessionId = (attempt?.sessionId.isEmpty == false && !step.isOwnerDecision) ? attempt?.sessionId : nil
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if status == .running {
                    // perf-rules: allow 仅 running 分支渲染，结束即移除
                    ProgressView().controlSize(.small).frame(width: 18, height: 18)
                } else if step.isOwnerDecision {
                    Image(systemName: "person.circle")
                        .riffetFont(.caption)
                        .foregroundStyle(statusColor(status))
                        .frame(width: 18, height: 18)
                } else if let backend = attempt?.agent ?? step.agent {
                    AgentGlyph(agent: backend, size: 16, color: agentMarkColor(backend, palette))
                        .frame(width: 18, height: 18)
                } else {
                    Circle().fill(statusColor(status)).frame(width: 8, height: 8)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(step.title.isEmpty ? step.id : step.title)
                        .riffetFont(.label, weight: .medium)
                        .foregroundStyle(palette.fg)
                        .lineLimit(1)
                    let actor = step.isOwnerDecision
                        ? String(localized: "需要你决定", bundle: .riffet)
                        : [attempt?.agent ?? step.agent, attempt?.model ?? step.model].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ")
                    if !actor.isEmpty {
                        Text(actor).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                if seatSessionId != nil {
                    Image(systemName: "chevron.right").riffetFont(.caption).foregroundStyle(palette.fg3)
                }
            }

            if let err = attempt?.error, !err.isEmpty {
                Text(err).riffetFont(.caption).foregroundStyle(palette.danger).lineLimit(3)
            } else if let summary = attempt?.reportedSummary, !summary.isEmpty {
                Text(summary).riffetFont(.caption).foregroundStyle(palette.fg2).lineLimit(3)
            }

            if let attempt, needsDecision {
                let noteBinding = Binding<String>(
                    get: { decisionNotes[attempt.id] ?? "" },
                    set: { decisionNotes[attempt.id] = $0 }
                )
                TextField(String(localized: "补充说明（可选）", bundle: .riffet), text: noteBinding)
                    .riffetFont(.caption)
                    .padding(.horizontal, RiffetMetrics.groupGap)
                    .padding(.vertical, RiffetMetrics.floatingGap)
                    .background(palette.bg, in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius, style: .continuous).strokeBorder(palette.line, lineWidth: 1))
                HStack(spacing: 8) {
                    let trimmed = noteBinding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    let output = trimmed.isEmpty ? nil : trimmed
                    decisionButton(String(localized: "通过", bundle: .riffet), color: palette.accent) {
                        onAction(WorkflowActionDecide(stepId: step.id, attemptId: attempt.id, verdict: .pass, output: output))
                    }
                    decisionButton(String(localized: "不通过", bundle: .riffet), color: palette.danger) {
                        onAction(WorkflowActionDecide(stepId: step.id, attemptId: attempt.id, verdict: .fail, output: output))
                    }
                    decisionButton(String(localized: "待确认", bundle: .riffet), color: palette.warning) {
                        onAction(WorkflowActionDecide(stepId: step.id, attemptId: attempt.id, verdict: .unclear, output: output))
                    }
                }
            } else if let attempt, status == .running || status == .failed || status == .cancelled {
                HStack {
                    Spacer()
                    if status == .running {
                        Button(String(localized: "停止", bundle: .riffet)) {
                            onAction(WorkflowActionStop(stepId: step.id, attemptId: attempt.id))
                        }
                        .riffetFont(.caption, weight: .medium)
                        .foregroundStyle(palette.danger)
                        .disabled(busy)
                    } else {
                        Button(String(localized: "重试", bundle: .riffet)) {
                            onAction(WorkflowActionRetry(stepId: step.id, attemptId: attempt.id, agent: nil, model: nil))
                        }
                        .riffetFont(.caption, weight: .medium)
                        .foregroundStyle(palette.accent)
                        .disabled(busy)
                    }
                }
            }
        }
        .padding(RiffetMetrics.groupGap)
        .background(palette.bgMuted, in: shape)
        .overlay(shape.strokeBorder(needsDecision ? palette.warning.opacity(0.45) : palette.line, lineWidth: 1))
        .contentShape(shape)
        .onTapGesture {
            if let seatSessionId { onOpenSession(seatSessionId) }
        }
    }

    private func decisionButton(_ title: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .riffetFont(.caption, weight: .medium)
                .foregroundStyle(color)
                .frame(maxWidth: .infinity, minHeight: 34)
                .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }

    private func statusColor(_ status: WorkflowAttemptStatus) -> Color {
        switch status {
        case .waiting: palette.warning
        case .failed: palette.danger
        case .running: palette.accent
        case .completed: palette.fg2
        default: palette.fg3
        }
    }
}

/// Combined collaboration state held by `ConversationView` in a single `@State` slot.
@MainActor @Observable final class ConversationCollaborationState {
    let agentCalls = AgentCallSessionModel()
    let workflow = WorkflowSessionModel()
    var sheetOpen = false
}

/// Docked inline card wrapper so `ConversationView` stays compact.
struct WorkflowRunDockRow: View {
    let collaboration: ConversationCollaborationState
    var body: some View {
        if let activeRun = collaboration.workflow.activeRun {
            WorkflowRunCardView(run: activeRun) { collaboration.sheetOpen = true }
                .padding(.horizontal, RiffetMetrics.groupGap)
                .padding(.bottom, RiffetMetrics.floatingGap)
        }
    }
}

/// Hosts `AgentCallSessionModel` + `WorkflowSessionModel` lifecycle, environment values, and sheet
/// presentation outside `ConversationView` to keep the conversation root compact.
struct ConversationCollaborationHost: ViewModifier {
    let workbench: Workbench
    let sessionID: String
    @Bindable var collaboration: ConversationCollaborationState
    let openSession: (String) -> Void

    func body(content: Content) -> some View {
        content
            .task(id: "\(sessionID)|\(workbench.isConnected)") {
                collaboration.agentCalls.bind(sessionId: workbench.isConnected ? sessionID : nil, workbench: workbench)
                collaboration.workflow.bind(sessionId: workbench.isConnected ? sessionID : nil, workbench: workbench)
            }
            .onDisappear {
                collaboration.agentCalls.stop()
                collaboration.workflow.stop()
            }
            .environment(\.sessionAgentCalls, collaboration.agentCalls.calls)
            .environment(\.openAgentCall, openSession)
            .sheet(isPresented: $collaboration.sheetOpen) {
                if let activeRun = collaboration.workflow.activeRun {
                    WorkflowRunSheet(
                        run: activeRun,
                        busy: collaboration.workflow.busyRunIds.contains(activeRun.id),
                        error: collaboration.workflow.error,
                        onAction: { action in
                            Task { await collaboration.workflow.perform(action, on: activeRun, api: workbench.api) }
                        },
                        onOpenSession: { seatId in
                            collaboration.sheetOpen = false
                            openSession(seatId)
                        }
                    )
                }
            }
    }
}
