import SwiftUI
import RiffetKit

/// Polls `GET /api/sessions/:id/calls` with ETag for live inline `agent_call` cards inside iOS conversations.
@MainActor
@Observable
final class AgentCallSessionModel {
    private(set) var calls: [AgentCall] = []
    private(set) var revision: Int = 0
    @ObservationIgnored private var activeSessionId: String?
    @ObservationIgnored private var etag: String?
    @ObservationIgnored private var pollTask: Task<Void, Never>?

    deinit { pollTask?.cancel() }

    func bind(sessionId: String?, workbench: Workbench) {
        guard let sessionId, workbench.isConnected, let api = workbench.api else {
            stop()
            etag = nil
            if !calls.isEmpty {
                calls = []
                revision &+= 1
            }
            return
        }
        guard sessionId != activeSessionId else { return }
        stop()
        activeSessionId = sessionId
        etag = nil
        if !calls.isEmpty {
            calls = []
            revision &+= 1
        }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                let requestState: (active: Bool, etag: String?) = {
                    guard let self, self.activeSessionId == sessionId else { return (false, nil) }
                    return (true, self.etag)
                }()
                guard requestState.active else { return }
                let result = try? await api.agentCalls(sessionId: sessionId, etag: requestState.etag)
                if Task.isCancelled { return }
                let delayMs: Int? = {
                    guard let self, self.activeSessionId == sessionId else { return nil }
                    if let result {
                        self.etag = result.etag
                        if let next = result.calls, next != self.calls {
                            self.calls = next
                            self.revision &+= 1
                        }
                    }
                    return self.calls.contains { $0.isWorking } ? 2_500 : 15_000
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

    func rowRevision(for entry: ConversationRenderPlan.Entry) -> Int {
        guard case let .item(item, _, _) = entry.content,
              let tool = item as? TimelineItemTool,
              AgentCallPresentationKt.isAgentCallToolItem(item: tool) else { return 0 }
        return revision
    }

    static func callsFingerprint(_ calls: [AgentCall]) -> Int {
        var hasher = Hasher()
        hasher.combine(calls.count)
        for call in calls {
            hasher.combine(call.id)
            hasher.combine(call.state)
            hasher.combine(call.latest)
            hasher.combine(call.updatedAt)
            hasher.combine(call.turns.count)
            if let last = call.turns.last {
                hasher.combine(last.runId)
                hasher.combine(last.state)
            }
        }
        return hasher.finalize()
    }
}

extension EnvironmentValues {
    @Entry var sessionAgentCalls: [AgentCall] = []
    @Entry var openAgentCall: ((String) -> Void)? = nil
}

/// Compact inline call card rendered inside the iOS transcript for `agent_call` and terminal `agent_wait` items.
struct AgentCallCardView: View {
    let item: TimelineItemTool
    let workbench: Workbench
    let stale: Bool
    @Environment(\.sessionAgentCalls) private var calls
    @Environment(\.openAgentCall) private var openAgentCall
    @Environment(\.palette) private var palette
    @State private var previewOpen = false

    var body: some View {
        if let projection = AgentCallPresentationKt.projectAgentCallRow(item: item, calls: calls, stale: stale) {
            let member = projection.memberId.flatMap { id in workbench.member(id) }
            let actorName = member?.name
                ?? projection.memberName
                ?? projection.backendId
                ?? projection.outputAgentLabel
                ?? "Agent"
            let modelText = projection.model?.trimmingCharacters(in: .whitespacesAndNewlines)
            let detailLine = [actorName, modelText].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ")
            let isWorking = projection.state == "working"
            let isWaiting = projection.state == "input-required"
            let isFailed = projection.state == "failed"
            let isCancelled = projection.state == "cancelled"
            let callId = projection.callId
            let canOpen = callId != nil && openAgentCall != nil
            let hasPreview = projection.answerPreview?.isEmpty == false
            let liveLine = projection.latest?.trimmingCharacters(in: .whitespacesAndNewlines)
            let hasLive = isWorking && (liveLine?.isEmpty == false)
            let hasDetails = !detailLine.isEmpty || hasLive || hasPreview
            let statusText: String? = isWaiting
                ? String(localized: "等你确认", bundle: .riffet)
                : isFailed ? String(localized: "失败", bundle: .riffet)
                : isCancelled ? String(localized: "已停止", bundle: .riffet)
                : (projection.kind == "wait" && projection.state == "completed") ? String(localized: "已回复", bundle: .riffet)
                : nil
            let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)

            VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap * 0.75) {
                HStack(spacing: RiffetMetrics.floatingGap) {
                    if isWorking {
                        // perf-rules: allow 仅在 isWorking 分支渲染，结束即移除
                        ProgressView().controlSize(.small).frame(width: 18, height: 18)
                    } else if let member {
                        MemberAvatarView(workbench: workbench, member: member, size: 20)
                    } else if let backendId = projection.backendId {
                        AgentGlyph(agent: backendId, size: 16, color: agentMarkColor(backendId, palette))
                            .frame(width: 18, height: 18)
                    } else {
                        Image(systemName: "sparkles")
                            .riffetFont(.caption)
                            .foregroundStyle(isFailed ? palette.danger : palette.fg3)
                            .frame(width: 18, height: 18)
                    }

                    Text(projection.title)
                        .riffetFont(.label, weight: .medium)
                        .foregroundStyle(palette.fg)
                        .lineLimit(1)

                    Spacer(minLength: RiffetMetrics.floatingGap / 2)

                    if let statusText {
                        if isWaiting {
                            Text(statusText)
                                .riffetFont(.caption, weight: .medium)
                                .foregroundStyle(palette.warning)
                                .padding(.horizontal, RiffetMetrics.floatingGap)
                                .padding(.vertical, RiffetMetrics.floatingGap / 4)
                                .background(palette.warningSoft, in: Capsule())
                                .overlay(Capsule().strokeBorder(palette.warning.opacity(0.45), lineWidth: 1))
                        } else {
                            Text(statusText)
                                .riffetFont(.caption)
                                .foregroundStyle(isFailed ? palette.danger : palette.fg3)
                        }
                    }

                    if hasDetails {
                        Button {
                            withAnimation(RiffetMotion.effects) { previewOpen.toggle() }
                        } label: {
                            Image(systemName: previewOpen ? "chevron.up" : "chevron.down")
                                .riffetFont(.caption, weight: .medium)
                                .foregroundStyle(palette.fg3)
                                .frame(width: 24, height: 24)
                                .contentShape(Rectangle().inset(by: -10))
                        }
                        .buttonStyle(.plain)
                    }

                    if canOpen {
                        Image(systemName: "chevron.right")
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg3)
                    }
                }

                if previewOpen && hasDetails {
                    VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap / 2) {
                        if !detailLine.isEmpty {
                            Text(detailLine)
                                .riffetFont(.caption)
                                .foregroundStyle(palette.fg3)
                                .lineLimit(1)
                        }
                        if hasLive, let liveLine {
                            Text(liveLine)
                                .riffetFont(.caption)
                                .foregroundStyle(palette.fg2)
                                .lineLimit(2)
                        }
                        if hasPreview, let preview = projection.answerPreview, !preview.isEmpty {
                            if !detailLine.isEmpty || hasLive {
                                Rectangle().fill(palette.line).frame(height: 0.5)
                            }
                            Text(preview)
                                .riffetFont(.caption)
                                .foregroundStyle(palette.fg2)
                                .lineLimit(8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(.leading, RiffetMetrics.groupInset + RiffetMetrics.floatingGap)
                }
            }
            .padding(.horizontal, RiffetMetrics.groupInset - RiffetMetrics.floatingGap / 2)
            .padding(.vertical, RiffetMetrics.floatingGap)
            .background(palette.bgMuted, in: shape)
            .overlay {
                if isWaiting {
                    shape.strokeBorder(palette.warning.opacity(0.45), lineWidth: 1)
                }
            }
            .contentShape(shape)
            .onTapGesture {
                if let callId, let openAgentCall {
                    openAgentCall(callId)
                } else if hasDetails {
                    withAnimation(RiffetMotion.effects) { previewOpen.toggle() }
                }
            }
        }
    }
}
