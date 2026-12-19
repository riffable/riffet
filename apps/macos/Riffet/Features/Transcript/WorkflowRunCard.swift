import SwiftUI
import RiffetKit

/// W-class in-session workflow state for macOS conversations.
/// Full DAG editing and library management remain M-class and open in Web via `WebHandoff`.
@MainActor
@Observable
final class WorkflowSessionController {
    private(set) var runs: [WorkflowRun] = []
    private(set) var busyRunIds: Set<String> = []
    private(set) var error: String?
    private(set) var activeSessionId: String?

    @ObservationIgnored private var pollTask: Task<Void, Never>?

    var activeRun: WorkflowRun? {
        runs.first { $0.status.isActive || $0.status == .paused } ?? runs.first
    }

    deinit { pollTask?.cancel() }

    func bind(sessionId: String?, workbench: Workbench) {
        guard let sessionId, workbench.connected, let api = workbench.host.api else {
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

    func refresh(sessionId: String, api: RiffetApi) async {
        guard let response = try? await api.sessionWorkflows(sessionId: sessionId),
              activeSessionId == sessionId else { return }
        runs = response.runs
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

/// Compact inline Workflow progress card for macOS sessions (W-class).
/// Displays status, progress, expandable stage-grouped steps, inline human-decision verdicts,
/// click-to-open participant session in `CallSplitPane`, and WebHandoff link for the DAG editor.
struct WorkflowRunCardView: View {
    let run: WorkflowRun
    let busy: Bool
    let error: String?
    let onAction: (WorkflowAction) -> Void
    let onOpenSession: (String) -> Void
    let onOpenWebEditor: (() -> Void)?

    @Environment(\.palette) private var palette
    @State private var expanded = false
    @State private var decisionNotes: [String: String] = [:]

    private var totalSteps: Int { max(1, run.plan.steps.count) }
    private var completedSteps: Int {
        run.plan.steps.filter { step in
            let st = run.latestAttempt(stepId: step.id)?.status
            return st == .completed || st == .skipped
        }.count
    }
    private var hasWaitingDecision: Bool { !run.waitingHumanSteps.isEmpty }
    private var stages: [[WorkflowStep]] { WorkflowsKt.workflowStages(plan: run.plan) }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack(spacing: Space.sm) {
                Button {
                    withAnimation(Motion.fast) { expanded.toggle() }
                } label: {
                    HStack(spacing: Space.sm) {
                        if run.status == .running {
                            Spinner(size: .mini)
                        } else {
                            Image(icon: "square.stack.3d.up")
                                .font(RiffetFont.caption)
                                .foregroundStyle(statusColor)
                        }
                        Text(run.plan.name.isEmpty ? String(localized: "工作流") : run.plan.name)
                            .font(RiffetFont.text(RiffetTextSize.sm, weight: .medium))
                            .foregroundStyle(palette.fg)
                            .lineLimit(1)
                        Text("\(completedSteps)/\(totalSteps)")
                            .font(RiffetFont.footnote)
                            .monospacedDigit()
                            .foregroundStyle(palette.fg3)
                        if hasWaitingDecision {
                            Text(String(localized: "等你确认"))
                                .font(RiffetFont.footnote.weight(.medium))
                                .foregroundStyle(palette.warning)
                                .padding(.horizontal, Space.xs)
                                .padding(.vertical, Space.xxs)
                                .background(palette.warningSoft, in: Capsule())
                        }
                        Spacer(minLength: Space.xs)
                        Image(icon: expanded ? "chevron.up" : "chevron.down")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                    }
                }
                .buttonStyle(.plain)

                if let onOpenWebEditor {
                    Button(action: onOpenWebEditor) {
                        Image(icon: "arrow.up.right.square")
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                    }
                    .buttonStyle(.plain)
                    .tip(String(localized: "在 Web 中编辑工作流"))
                }
            }

            if let error, !error.isEmpty {
                Text(error)
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.danger)
            }

            if expanded || hasWaitingDecision {
                VStack(alignment: .leading, spacing: Space.sm) {
                    // Run-level controls
                    if !run.status.isTerminal {
                        HStack(spacing: Space.xs) {
                            if run.status == .running {
                                Button(String(localized: "暂停")) { onAction(WorkflowActionPause.shared) }
                                    .buttonStyle(ChipButtonStyle())
                                    .disabled(busy)
                            } else if run.status == .paused {
                                Button(String(localized: "继续")) { onAction(WorkflowActionResume.shared) }
                                    .buttonStyle(ChipButtonStyle())
                                    .disabled(busy)
                            }
                            Button(String(localized: "停止")) { onAction(WorkflowActionCancel.shared) }
                                .buttonStyle(ChipButtonStyle())
                                .disabled(busy)
                        }
                    }

                    ForEach(Array(stages.enumerated()), id: \.offset) { stageIndex, stageSteps in
                        VStack(alignment: .leading, spacing: Space.xs) {
                            Text(String(localized: "阶段 \(stageIndex + 1)"))
                                .font(RiffetFont.footnote.weight(.medium))
                                .foregroundStyle(palette.fg3)
                            ForEach(stageSteps, id: \.id) { step in
                                stepRow(step, attempt: run.latestAttempt(stepId: step.id))
                            }
                        }
                    }
                }
            }
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm)
        .background(
            RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                .fill(palette.bgSubtle)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                .strokeBorder(hasWaitingDecision ? palette.warning.opacity(0.45) : palette.line, lineWidth: 1)
        )
    }

    @ViewBuilder
    private func stepRow(_ step: WorkflowStep, attempt: WorkflowAttempt?) -> some View {
        let status = attempt?.status ?? .unknown
        let needsDecision = step.isOwnerDecision && status == .waiting && attempt != nil
        let seatSessionId = (attempt?.sessionId.isEmpty == false && !step.isOwnerDecision) ? attempt?.sessionId : nil

        VStack(alignment: .leading, spacing: Space.xs) {
            HStack(spacing: Space.xs) {
                Button {
                    if let seatSessionId { onOpenSession(seatSessionId) }
                } label: {
                    HStack(spacing: Space.xs) {
                        if status == .running {
                            Spinner(size: .mini)
                        } else {
                            Circle()
                                .fill(stepColor(status))
                                .frame(width: Space.xs + 2, height: Space.xs + 2)
                        }
                        Text(step.title.isEmpty ? step.id : step.title)
                            .font(RiffetFont.caption.weight(.medium))
                            .foregroundStyle(palette.fg)
                            .lineLimit(1)
                        if let actor = step.isOwnerDecision ? String(localized: "需要你决定") : (attempt?.agent ?? step.agent), !actor.isEmpty {
                            Text(actor)
                                .font(RiffetFont.footnote)
                                .foregroundStyle(palette.fg3)
                                .lineLimit(1)
                        }
                        Spacer(minLength: Space.xs)
                        if seatSessionId != nil {
                            Image(icon: "chevron.right")
                                .font(RiffetFont.footnote)
                                .foregroundStyle(palette.fg4)
                        }
                    }
                }
                .buttonStyle(.plain)
                .disabled(seatSessionId == nil)

                if let attempt, status == .running {
                    Button(String(localized: "停止")) {
                        onAction(WorkflowActionStop(stepId: step.id, attemptId: attempt.id))
                    }
                    .buttonStyle(ChipButtonStyle())
                    .disabled(busy)
                } else if let attempt, status == .failed || status == .cancelled {
                    Button(String(localized: "重试")) {
                        onAction(WorkflowActionRetry(stepId: step.id, attemptId: attempt.id, agent: nil, model: nil))
                    }
                    .buttonStyle(ChipButtonStyle())
                    .disabled(busy)
                }
            }

            if let attempt, needsDecision {
                let noteBinding = Binding<String>(
                    get: { decisionNotes[attempt.id] ?? "" },
                    set: { decisionNotes[attempt.id] = $0 }
                )
                HStack(spacing: Space.xs) {
                    TextField(String(localized: "补充说明（可选）"), text: noteBinding)
                        .textFieldStyle(.plain)
                        .font(RiffetFont.caption)
                        .padding(.horizontal, Space.sm)
                        .padding(.vertical, Space.xs)
                        .background(palette.bg, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 1)
                        )
                    let trimmed = noteBinding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    let output = trimmed.isEmpty ? nil : trimmed
                    Button(String(localized: "通过")) {
                        onAction(WorkflowActionDecide(stepId: step.id, attemptId: attempt.id, verdict: .pass, output: output))
                    }
                    .buttonStyle(ChipButtonStyle())
                    .disabled(busy)
                    Button(String(localized: "不通过")) {
                        onAction(WorkflowActionDecide(stepId: step.id, attemptId: attempt.id, verdict: .fail, output: output))
                    }
                    .buttonStyle(ChipButtonStyle())
                    .disabled(busy)
                    Button(String(localized: "待确认")) {
                        onAction(WorkflowActionDecide(stepId: step.id, attemptId: attempt.id, verdict: .unclear, output: output))
                    }
                    .buttonStyle(ChipButtonStyle())
                    .disabled(busy)
                }
            }
        }
        .padding(.vertical, Space.xxs)
    }

    private var statusColor: Color {
        switch run.status {
        case .waiting: palette.warning
        case .failed: palette.danger
        case .running: palette.accent
        default: palette.fg3
        }
    }

    private func stepColor(_ status: WorkflowAttemptStatus) -> Color {
        switch status {
        case .waiting: palette.warning
        case .failed: palette.danger
        case .running: palette.accent
        case .completed: palette.fg2
        default: palette.fg4
        }
    }
}
