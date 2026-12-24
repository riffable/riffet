import SwiftUI
import RiffetKit

/// W-class in-session workflow state for macOS conversations.
/// Full DAG editing and library management remain M-class and open in Web via `WebHandoff`.
@MainActor
@Observable
final class WorkflowSessionController {
    private(set) var runs: [WorkflowRun] = []
    private(set) var draft: WorkflowDraftSummary?
    @ObservationIgnored private var revision = 0
    private(set) var busyRunIds: Set<String> = []
    private(set) var error: String?
    private(set) var activeSessionId: String?
    var decisionNotes: [String: String] = [:]
    var showingWorkflows = false

    @ObservationIgnored private var pollTask: Task<Void, Never>?

    var activeRun: WorkflowRun? {
        runs.first { $0.status.isActive || $0.status == .paused } ?? runs.first
    }

    deinit { pollTask?.cancel() }

    func bind(sessionId: String?, workbench: Workbench) {
        guard let sessionId, workbench.connected, let api = workbench.host.api else {
            stop()
            runs = []
            draft = nil
            error = nil
            decisionNotes = [:]
            return
        }
        guard sessionId != activeSessionId else { return }
        stop()
        activeSessionId = sessionId
        draft = nil
        runs = []
        error = nil
        decisionNotes = [:]

        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                let active: Bool = {
                    guard let self, self.activeSessionId == sessionId else { return false }
                    return true
                }()
                guard active else { return }
                let started = self?.revision
                let response = try? await api.sessionWorkflows(sessionId: sessionId)
                if Task.isCancelled { return }
                let delayMs: Int? = {
                    guard let self, self.activeSessionId == sessionId else { return nil }
                    if let response, started == self.revision {
                        if self.runs != response.runs { self.runs = response.runs }
                        if self.draft != response.draft { self.draft = response.draft }
                    }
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
        showingWorkflows = false
        revision += 1
    }

    func refresh(sessionId: String, api: RiffetApi) async {
        let started = revision
        guard let response = try? await api.sessionWorkflows(sessionId: sessionId),
              activeSessionId == sessionId, started == revision else { return }
        revision += 1
        runs = response.runs
        draft = response.draft
    }

    func perform(_ action: WorkflowAction, on run: WorkflowRun, api: RiffetApi?) async {
        guard let api, let owner = activeSessionId, !busyRunIds.contains(run.id) else { return }
        busyRunIds.insert(run.id)
        error = nil
        defer { busyRunIds.remove(run.id) }
        do {
            let updated = try await api.workflowAction(projectId: run.projectId, runId: run.id, action: action)
            guard activeSessionId == owner else { return }
            revision += 1
            if let idx = runs.firstIndex(where: { $0.id == updated.id }) {
                runs[idx] = updated
            }
        } catch {
            guard activeSessionId == owner else { return }
            self.error = error.riffetMessage
        }
    }
}

/// Collapsed 1-line summary bar docked above the composer (included in `bottomInset`).
/// Clicking toggles `WorkflowRunDetailOverlay` in the floating layer above the dock.
struct WorkflowRunSummaryRow: View {
    let run: WorkflowRun
    let expanded: Bool
    let onToggle: () -> Void
    let onOpenWebEditor: (() -> Void)?

    @Environment(\.palette) private var palette

    private var totalSteps: Int { max(1, run.plan.steps.count) }
    private var completedSteps: Int {
        run.plan.steps.filter { step in
            let st = run.latestAttempt(stepId: step.id)?.status
            return st == .completed || st == .skipped
        }.count
    }
    private var hasWaitingDecision: Bool { !run.waitingHumanSteps.isEmpty }

    var body: some View {
        HStack(spacing: Space.sm) {
            Button(action: onToggle) {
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
                    Image(icon: "chevron.up")
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.fg3)
                }
                .frame(minHeight: 34)
                .contentShape(Rectangle())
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
        .padding(.horizontal, Space.md)
        .dockSurface(palette)
        .overlay(
            RoundedRectangle(cornerRadius: Radius.card, style: .continuous)
                .strokeBorder(hasWaitingDecision ? palette.warning.opacity(0.45) : Color.clear, lineWidth: 1)
                .allowsHitTesting(false)
        )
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

/// Floating expanded detail overlay for an active workflow run (excluded from `bottomInset`).
/// Displays run controls, scrollable stage-grouped steps, inline human-decision verdicts,
/// and click-to-open participant sessions in `CallSplitPane`.
struct WorkflowRunDetailOverlay: View {
    let run: WorkflowRun
    let busy: Bool
    let error: String?
    @Binding var decisionNotes: [String: String]
    let onAction: (WorkflowAction) -> Void
    let onOpenSession: (String) -> Void
    let onClose: () -> Void

    @Environment(\.palette) private var palette

    private var hasWaitingDecision: Bool { !run.waitingHumanSteps.isEmpty }
    private var stages: [[WorkflowStep]] { WorkflowsKt.workflowStages(plan: run.plan) }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack(spacing: Space.xs) {
                if !run.status.isTerminal {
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
                } else {
                    Text(run.plan.name.isEmpty ? String(localized: "工作流") : run.plan.name)
                        .font(RiffetFont.caption.weight(.medium))
                        .foregroundStyle(palette.fg2)
                        .lineLimit(1)
                }
                Spacer(minLength: Space.xs)
                Button(action: onClose) {
                    Image(icon: "xmark")
                        .font(RiffetFont.footnote)
                }
                .buttonStyle(IconButtonStyle(size: 24))
                .tip(String(localized: "收起"))
                .accessibilityLabel(String(localized: "收起"))
            }

            if let error, !error.isEmpty {
                Text(error)
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.danger)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: Space.sm) {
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
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 280)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(Space.md)
        .floatingSurface(cornerRadius: Radius.menu)
        .overlay(
            RoundedRectangle(cornerRadius: Radius.menu, style: .continuous)
                .strokeBorder(hasWaitingDecision ? palette.warning.opacity(0.45) : Color.clear, lineWidth: 1)
                .allowsHitTesting(false)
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
