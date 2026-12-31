import SwiftUI
import UIKit
import RiffetKit
import Observation

/// Who wrote a user row the reader did not type: the main conversation, or another agent.
func conversationAgentSender(_ from: String?) -> String? {
    switch from {
    case "coordinator": String(localized: "主对话", bundle: .riffet)
    case "peer": String(localized: "另一个 Agent", bundle: .riffet)
    default: nil
    }
}

/// Plain user prompt text with bare web URLs (`http(s)://`, `www.`) and inline `@mentions` styled.
private func conversationUserMessageText(
    _ text: String,
    linkColor: Color,
    underlineColor: Color,
    agents: [AgentMention]? = nil,
    mentionBackground: Color? = nil
) -> AttributedString {
    let pieces = BareURLs.split(text, includeEmails: false)
    var result: AttributedString
    if pieces.contains(where: { $0.link != nil }) {
        result = AttributedString()
        for piece in pieces {
            var part = AttributedString(piece.text)
            if let link = piece.link {
                part.link = link
                part.foregroundColor = linkColor
                part.underlineStyle = Text.LineStyle(pattern: .solid, color: underlineColor)
            }
            result.append(part)
        }
    } else {
        result = AttributedString(text)
    }
    if let agents, !agents.isEmpty, let mentionBackground {
        let labels = agents.map { AgentMentionRulesKt.agentMentionLabel(mention: $0, fallbackLabel: nil) }
        let ranges = AgentMentionRulesKt.mentionRanges(text: text, labels: labels)
        for range in ranges {
            let startOffset = Int(range.start)
            let endOffset = Int(range.end)
            guard startOffset >= 0, endOffset <= text.utf16.count, endOffset > startOffset else { continue }
            let utf16Start = text.utf16.index(text.utf16.startIndex, offsetBy: startOffset)
            let utf16End = text.utf16.index(text.utf16.startIndex, offsetBy: endOffset)
            if let lower = AttributedString.Index(utf16Start, within: result),
               let upper = AttributedString.Index(utf16End, within: result) {
                result[lower..<upper].backgroundColor = mentionBackground
                result[lower..<upper].foregroundColor = linkColor
            }
        }
    }
    return result
}

struct ConversationTimelineRow: View, Equatable {
    let row: any TimelineRow
    let workbench: Workbench
    let projectID: String
    var parentItems: [any TimelineItem]? = nil
    var speed: SpeedTag? = nil
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.workbench === rhs.workbench && lhs.projectID == rhs.projectID &&
        lhs.parentItems == nil && rhs.parentItems == nil &&
        lhs.speed?.label == rhs.speed?.label && lhs.speed?.estimated == rhs.speed?.estimated && lhs.speed?.description_ == rhs.speed?.description_ &&
        ObjectIdentifier(lhs.row as AnyObject) == ObjectIdentifier(rhs.row as AnyObject)
    }
    var body: some View {
        switch onEnum(of: row) {
        case let .single(single):
            VStack(alignment: .leading, spacing: 8) {
                ConversationTimelineItem(item: single.item, workbench: workbench, projectID: projectID, active: single.footer == .held, parentItems: parentItems, speed: speed, showsFooter: single.footer == .shown, stopShown: single.stopped, hasTurnOutput: single.settled)
                if (single.item is TimelineItemStatus || single.item is TimelineItemTool), single.footer == .shown {
                    ConversationCopyActions(text: single.answerText ?? "", endedAt: ServerTime.date(timelineItemTime(item: single.item)), speed: speed)
                }
            }
        case let .process(process): ConversationProcess(row: process, workbench: workbench, projectID: projectID, parentItems: parentItems, speed: speed)
        case let .trigger(trigger):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(trigger.notices, id: \.key) { notice in ConversationTaskNotice(notice: notice, root: workbench.projectRoot(projectID)) }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct ConversationFocusedRowKey: EnvironmentKey { static let defaultValue: String? = nil }
private struct ConversationReadingHistoryKey: EnvironmentKey { static let defaultValue = false }
private struct ConversationReadActionKey: EnvironmentKey { static let defaultValue: () -> Void = {} }
private struct ConversationDisclosureStateKey: EnvironmentKey { static let defaultValue: ConversationDisclosureState? = nil }
private struct ConversationSelectTextKey: EnvironmentKey { static let defaultValue: ((String) -> Void)? = nil }
private struct ConversationQuoteKey: EnvironmentKey { static let defaultValue: ((String) -> Void)? = nil }
struct ConversationMarkActions {
    let isMarked: (any TimelineItem) -> Bool
    let toggle: (any TimelineItem, String) -> Void
}
private struct ConversationMarkActionsKey: EnvironmentKey { static let defaultValue: ConversationMarkActions? = nil }
private struct ConversationRetryFailedRunKey: EnvironmentKey { static let defaultValue: ((Run) -> Void)? = nil }
private struct ConversationFailureRecoveryKey: EnvironmentKey { static let defaultValue: ((String) -> (() -> Void)?)? = nil }

/// Keep explicit reading choices for this conversation while native cells are reused.
/// This contains only small flags; content, rendered views and persistent data live elsewhere.
@Observable final class ConversationDisclosureState {
    private var flags: [String: Bool] = [:]
    private(set) var version = 0
    subscript(key: String) -> Bool? {
        get { flags[key] }
        set {
            if flags[key] != newValue {
                flags[key] = newValue
                version &+= 1
            }
        }
    }

    @MainActor
    func isItemOpen(_ item: any TimelineItem) -> Bool {
        switch onEnum(of: item) {
        case let .thought(thought): return flags["reasoning." + thought.key] == true
        case let .tool(tool):
            if let job = tool.job { return flags["job." + job.toolCallId] == true }
            return flags["tool.\(tool.key).expanded"] == true || flags["merged.\(tool.key).expanded"] == true
        case let .status(status): return flags["status." + status.key] == true
        case let .taskNotification(notice): return flags["notice." + notice.key] == true
        case let .activity(activity): return flags["activity." + activity.key] == true
        default: return false
        }
    }

    @MainActor
    func hasOpenDetail(in process: TimelineRowProcess) -> Bool {
        process.items.contains { isItemOpen($0) }
    }
}

extension EnvironmentValues {
    var conversationDisclosureState: ConversationDisclosureState? {
        get { self[ConversationDisclosureStateKey.self] }
        set { self[ConversationDisclosureStateKey.self] = newValue }
    }
    /// Opens a message in a native text view where any part of it can be selected.
    var conversationSelectText: ((String) -> Void)? {
        get { self[ConversationSelectTextKey.self] }
        set { self[ConversationSelectTextKey.self] = newValue }
    }
    /// Quotes a passage into this conversation's draft.
    var conversationQuote: ((String) -> Void)? {
        get { self[ConversationQuoteKey.self] }
        set { self[ConversationQuoteKey.self] = newValue }
    }
    var conversationMarkActions: ConversationMarkActions? {
        get { self[ConversationMarkActionsKey.self] }
        set { self[ConversationMarkActionsKey.self] = newValue }
    }
    var conversationRetryFailedRun: ((Run) -> Void)? {
        get { self[ConversationRetryFailedRunKey.self] }
        set { self[ConversationRetryFailedRunKey.self] = newValue }
    }
    var conversationFailureRecovery: ((String) -> (() -> Void)?)? {
        get { self[ConversationFailureRecoveryKey.self] }
        set { self[ConversationFailureRecoveryKey.self] = newValue }
    }
    var conversationReadAction: () -> Void {
        get { self[ConversationReadActionKey.self] }
        set { self[ConversationReadActionKey.self] = newValue }
    }
    var conversationFocusedRow: String? {
        get { self[ConversationFocusedRowKey.self] }
        set { self[ConversationFocusedRowKey.self] = newValue }
    }
    var conversationReadingHistory: Bool {
        get { self[ConversationReadingHistoryKey.self] }
        set { self[ConversationReadingHistoryKey.self] = newValue }
    }
}

private struct ConversationProcess: View {
    let row: TimelineRowProcess
    let workbench: Workbench
    let projectID: String
    let parentItems: [any TimelineItem]?
    let speed: SpeedTag?
    @State private var expanded: Bool?
    @State private var visible = false
    @Environment(\.conversationDisclosureState) private var disclosureState
    @Environment(\.conversationReadingHistory) private var readingHistory
    @Environment(\.conversationFocusedRow) private var focusedRow
    private var expansion: Bool? {
        get { disclosureState?["process." + row.key] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState["process." + row.key] = newValue }
            else { expanded = newValue }
        }
    }
    private var open: Bool { expansion ?? (focusedRow == row.key || !row.canAutoFold) }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ConversationProcessHeader(row: row, workbench: workbench, open: open) {
                expansion = !open
            }
            if open {
                LazyVStack(alignment: .leading, spacing: 6) {
                    ForEach(row.items, id: \.key) { item in ConversationTimelineItem(item: item, workbench: workbench, projectID: projectID, active: row.turnActive, parentItems: parentItems, showsFooter: false) }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            if row.settled, let answer = row.answerText, row.endsTurn { ConversationCopyActions(text: answer, endedAt: ServerTime.date(row.endedAt)) }
        }
        .onScrollVisibilityChange(threshold: 0.1) { visible = $0 }
        .onChange(of: row.canAutoFold) { old, canAutoFold in
            if !old && canAutoFold && expansion == nil && disclosureState?.hasOpenDetail(in: row) == true {
                expansion = true
            }
        }
    }
}

/// Elapsed format shared with Android (`42s`, `3m 12s`).
func conversationElapsed(from: Date, to: Date) -> String {
    formatElapsed(seconds: max(0, Int64(to.timeIntervalSince(from))))
}

@MainActor
func conversationBackendLabel(_ workbench: Workbench, _ id: NativeBackendId) -> String {
    workbench.backends.first { $0.backendId == id }?.label ?? id.name.capitalized
}

/// Process header aligned with Android `TurnProcessHeader`: 8pt neutral dot (or spinning arc while live)
/// in the 16pt icon slot, `fg2` tabular-digit label with live elapsed clock, and trailing rotating chevron.
struct ConversationProcessHeader: View {
    let row: TimelineRowProcess
    let workbench: Workbench
    let open: Bool
    let toggle: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.conversationReadAction) private var readAction
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight = TranscriptRowMetrics.rowHeight
    private var start: Date? { ServerTime.date(row.startedAt) }
    private var end: Date? { ServerTime.date(row.endedAt) }
    private var live: Bool { row.running || row.turnActive }
    private var stoppedUnconfirmed: Bool {
        guard let selectedID = workbench.selected?.id,
              let blockage = workbench.control?.blockage, blockage.reason == "stop_release_unconfirmed",
              let target = blockage.target,
              row.items.contains(where: { $0.event.sessionId == selectedID }) else { return false }
        let runId = target.runId?.isEmpty == false ? target.runId : nil
        let nativeTurnId = target.nativeTurnId?.isEmpty == false ? target.nativeTurnId
            : runId.flatMap { id in workbench.runs.first(where: { $0.id == id })?.native?.nativeTurnId }
        if let runId, ModelKt.runIdFromTurnKey(turnKey: row.turnKey) == runId || row.items.contains(where: { $0.event.runId == runId }) { return true }
        if let nativeTurnId, row.turnKey == nativeTurnId || row.items.contains(where: { $0.event.nativeTurnId == nativeTurnId }) { return true }
        return false
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: live ? 1 : 3600)) { context in
            let text = label(at: context.date)
            Button { readAction(); toggle() } label: {
                HStack(spacing: 0) {
                    TranscriptRunningMark(running: live) {
                        Circle()
                            .fill(palette.fg4)
                            .frame(width: TranscriptRowMetrics.dotSize, height: TranscriptRowMetrics.dotSize)
                    }
                    .frame(width: TranscriptRowMetrics.iconSlot, height: rowHeight, alignment: .center)
                    Spacer().frame(width: TranscriptRowMetrics.iconGap)
                    Text(text)
                        .riffetFont(.label, weight: .regular)
                        .monospacedDigit()
                        .foregroundStyle(palette.fg2)
                        .lineLimit(1)
                    TranscriptChevron(open: open)
                        .padding(.leading, TranscriptRowMetrics.chevronGap)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: rowHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle())
            .accessibilityLabel(text)
            .accessibilityValue(open ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet))
            .accessibilityHint(open ? String(localized: "轻点折叠过程", bundle: .riffet) : String(localized: "轻点查看过程", bundle: .riffet))
            .accessibilityIdentifier("process.\(row.key)")
        }
    }

    private func label(at now: Date) -> String {
        if !live && row.stopped && stoppedUnconfirmed {
            if let start, let end, end > start { return conversationElapsed(from: start, to: end) }
            return String(localized: "已处理", bundle: .riffet)
        }
        return conversationProcessLabel(running: live, stopped: row.stopped, startedAt: start, endedAt: end, now: now)
    }
}

struct ConversationTimelineItem: View {
    @Environment(\.conversationFindHighlight) private var findHighlight
    let item: any TimelineItem
    let workbench: Workbench
    let projectID: String
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.padLayout) private var padLayout
    @Environment(\.conversationSelectText) private var selectText
    @Environment(\.conversationQuote) private var quote
    @Environment(\.conversationMarkActions) private var markActions
    @Environment(\.conversationRetryFailedRun) private var retryFailedRun
    @Environment(\.conversationFailureRecovery) private var failureRecovery
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.conversationDisclosureState) private var disclosureState
    @State private var statusExpanded = false
    @State private var supportsRecovery = false
    @State private var checking = false
    @State private var recovery: NativeRunRecovery?
    @State private var confirmContinue = false
    var active = false
    var parentItems: [any TimelineItem]? = nil
    var speed: SpeedTag? = nil
    var showsFooter = true
    /// False when `ConversationRenderPlan` owns the expanded `.toolDetail` entry below the header.
    var inlineToolDetail = true
    /// A prompt's delivery inputs from its row: 已停止 only when it ends the stopped turn, and received once output follows.
    var stopShown = true
    var hasTurnOutput = false
    var body: some View {
        switch onEnum(of: item) {
        case let .user(user):
            let blockage = user.run?.sessionId == workbench.selected?.id ? workbench.control?.blockage : nil
            let runNeedsCheck = user.run.map { SendPhaseKt.messageRecovery(run: $0).needsCheck } ?? false
            let noticeOwnsRecovery = blockage?.operation == "release_input" && blockage?.target?.runId == user.run?.id && blockage?.deadline == nil
                && blockage?.actions.contains(where: { $0.kind == "end-runtime" && !$0.token.isEmpty }) == true && runNeedsCheck
            let messageOwnsCheck = blockage?.operation == "release_input" && blockage?.target?.runId != nil
                && blockage?.target?.runId == user.run?.id && blockage?.deadline == nil && blockage?.actions.isEmpty == false
                && blockage?.actions.allSatisfy({ $0.kind == "check-status" && !$0.token.isEmpty }) == true
            let blockageCheck = messageOwnsCheck ? blockage?.actions.first : nil
            let sendFailure = user.failureShown || noticeOwnsRecovery || messageOwnsCheck ? nil : TimelineFormatKt.presentSendFailure(run: user.run)
            let needsCheck = blockageCheck != nil || (!noticeOwnsRecovery && runNeedsCheck)
            let peerMessage = user.senderName == nil ? CallDeliveryKt.parsePeerMessage(text: user.text) : nil
            let callDelivery = user.senderName == nil && peerMessage == nil ? CallDeliveryKt.parseCallDelivery(text: user.text) : nil
            let copyableText: String = {
                if let peer = peerMessage {
                    var body = peer.body
                    while body.last?.isNewline == true { body.removeLast() }
                    return body
                }
                if let delivery = callDelivery { return delivery.body }
                return user.senderName == nil ? CallDeliveryKt.stripCallBrief(text: user.text) : user.text
            }()
            let split = (peerMessage == nil && callDelivery == nil) ? conversationSplitLeadingQuotes(copyableText) : (quotes: [], body: copyableText)
            let bubbleBody = split.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : split.body
            let isOtherSender = user.senderName != nil || user.from != nil
            let mentionBg = colorScheme == .dark ? palette.fg.opacity(0.10) : palette.bgElevated.opacity(0.75)
            VStack(alignment: .trailing, spacing: 4) {
                VStack(alignment: .trailing, spacing: 8) {
                    if !user.references.isEmpty || !split.quotes.isEmpty {
                        VStack(alignment: .trailing, spacing: 4) {
                            ForEach(user.references, id: \.snapshotRef) { reference in
                                ConversationSessionReferenceChip(workbench: workbench, recipientID: user.event.sessionId, reference: reference)
                            }
                            ForEach(Array(split.quotes.enumerated()), id: \.offset) { _, quoteText in
                                ConversationUserQuoteStrip(text: quoteText)
                            }
                        }
                    }
                    if !user.attachments.isEmpty {
                        ConversationUserAttachments(workbench: workbench, projectID: projectID, attachments: user.attachments)
                    }
                    if let peer = peerMessage {
                        PeerMessageBubble(workbench: workbench, projectID: projectID, itemKey: user.key,
                                          peer: peer, at: user.event.createdAt)
                    } else if let delivery = callDelivery {
                        CallDeliveryBubble(workbench: workbench, projectID: projectID, callerSessionID: user.event.sessionId,
                                           delivery: delivery, at: user.event.createdAt)
                    } else if !bubbleBody.isEmpty {
                        ConversationUserBubble(
                            itemKey: user.key,
                            rawText: bubbleBody,
                            attributed: conversationUserMessageText(
                                bubbleBody,
                                linkColor: palette.accent,
                                underlineColor: palette.lineStrong,
                                agents: user.run?.native?.input.agents,
                                mentionBackground: mentionBg
                            ).highlighting(findHighlight, only: findHighlight?.nth, color: palette.warning.opacity(0.4)),
                            isOtherSender: isOtherSender,
                            forceExpand: findHighlight != nil,
                            padLayout: padLayout
                        )
                    }
                }
                if peerMessage == nil && callDelivery == nil && (!user.text.isEmpty || !user.attachments.isEmpty || !user.references.isEmpty || user.senderName != nil) {
                    let sender = conversationAgentSender(user.from)
                    let date = ServerTime.date(user.event.createdAt)
                    if user.senderName != nil || sender != nil || date != nil {
                        HStack(spacing: 4) {
                            if let name = user.senderName {
                                Text(name).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                            } else if let sender {
                                Label(sender, systemImage: ConversationToolHeader.symbol(kind: "agent")).labelStyle(.titleAndIcon).riffetFont(.caption).foregroundStyle(palette.fg3)
                            }
                            if let date {
                                Text(date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLocalization.shared.locale))).riffetFont(.caption).monospacedDigit().foregroundStyle(palette.fg4)
                            }
                        }
                    }
                }
                if let sendFailure, let run = user.run {
                    sendFailureNotice(sendFailure, run: run, key: user.key)
                        .padding(.top, 4)
                } else if let run = user.run, !user.failureShown, !noticeOwnsRecovery,
                   case let label = messageOwnsCheck ? (blockage.map({ L10n.shared.blockageTitle(blockage: $0) }) ?? "") : nativeDeliveryLabel(run, stopShown: stopShown && !(blockage?.reason == "stop_release_unconfirmed" && blockage?.target?.runId == run.id), hasTurnOutput: hasTurnOutput), !label.isEmpty {
                    let status = Label { Text(label) } icon: {
                        if run.isSteer() { Image(systemName: "arrow.turn.up.right") }
                    }
                    HStack(spacing: 0) {
                        if !messageOwnsCheck, let error = TimelineFormatKt.deliveryErrorDetails(run: run) {
                            DisclosureGroup {
                                Text(error).foregroundStyle(palette.fg3).frame(maxWidth: .infinity, alignment: .leading)
                            } label: { status }
                        } else { status }
                        if run.isSteer(), run.canCancel(), run.sessionId == workbench.selected?.id {
                            Button {
                                Task { await workbench.perform { _ = try await workbench.store.cancelRun(run: run) } }
                            } label: {
                                Image(systemName: "xmark")
                                    .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
                            }
                            .buttonStyle(RiffetDimPressStyle())
                            .accessibilityLabel(String(localized: "取消补充", bundle: .riffet))
                            .disabled(workbench.sendState.pendingRunIds.contains(run.id))
                        }
                    }
                    .riffetFont(.caption)
                    .foregroundStyle(messageOwnsCheck ? palette.warning : run.isFailedRun() ? palette.danger : run.isUncertainRun() ? palette.warning : palette.fg3)
                    .textSelection(.enabled)
                }
                if let run = user.run, needsCheck, blockageCheck != nil || supportsRecovery {
                    HStack(spacing: 12) {
                        Button("检查状态") { Task {
                            checking = true
                            defer { checking = false }
                            await workbench.perform {
                                if let blockage, let blockageCheck {
                                    try await workbench.store.runBlockageAction(blockage: blockage, action: blockageCheck)
                                } else { recovery = try await workbench.store.checkRun(run: run) }
                            }
                        } }
                        if blockageCheck == nil, SendPhaseKt.messageRecovery(run: run).canRetry {
                            Button("重试发送") { Task {
                                checking = true
                                defer { checking = false }
                                await workbench.perform { _ = try await workbench.store.retryRun(run: run) }
                            } }
                        }
                        if blockageCheck == nil, let recovery, recovery.canContinue {
                            Button(recovery.queuedRunIds.isEmpty ? String(localized: "继续对话", bundle: .riffet) : String(localized: "继续发送 \(recovery.queuedRunIds.count) 条消息", bundle: .riffet)) { confirmContinue = true }
                        }
                    }.riffetFont(.caption).disabled(checking || (blockageCheck != nil && workbench.blockageActionPending) || workbench.sendState.pendingRunIds.contains(run.id))
                } else if let run = user.run, TimelineFormatKt.canRerunFailedTask(run: run), !needsCheck, let retryFailedRun {
                    Button(String(localized: "重试", bundle: .riffet)) { retryFailedRun(run) }
                        .riffetFont(.caption).foregroundStyle(palette.accent)
                        .disabled(workbench.sendState.pendingRunIds.contains(run.id))
                }
            }.frame(maxWidth: .infinity, alignment: .trailing)
                .task(id: "\(user.run?.id ?? ""):\(needsCheck):\(workbench.isConnected)") {
                    guard let run = user.run, needsCheck, let session = workbench.selected, session.id == run.sessionId else { return }
                    let entry = try? await workbench.loadCatalog(session.agentID, profileID: session.backendProfileId, projectID: session.projectId)
                    guard !Task.isCancelled else { return }
                    supportsRecovery = entry?.capabilities.supportsRecovery?.boolValue == true
                }
                .alert(recovery?.queuedRunIds.isEmpty == false ? String(localized: "继续发送 \(recovery?.queuedRunIds.count ?? 0) 条消息", bundle: .riffet) : String(localized: "继续对话", bundle: .riffet), isPresented: $confirmContinue) {
                    Button("取消", role: .cancel) {}
                    Button(recovery?.queuedRunIds.isEmpty == false ? String(localized: "继续发送 \(recovery?.queuedRunIds.count ?? 0) 条消息", bundle: .riffet) : String(localized: "继续对话", bundle: .riffet)) {
                        guard let recovery else { return }
                        Task { await workbench.perform { _ = try await workbench.store.continueRun(run: recovery.run, queuedRunIds: recovery.queuedRunIds) } }
                    }
                } message: { Text("上一条消息是否已执行仍无法确认") }
                .contextMenu {
                    if !copyableText.isEmpty {
                        Button("复制消息", systemImage: "doc.on.doc") { UIPasteboard.general.string = copyableText }
                        if let selectText { Button("选择文字", systemImage: "selection.pin.in.out") { selectText(copyableText) } }
                        if let quote { Button("引用", systemImage: "text.quote") { quote(copyableText) } }
                    }
                    if sendFailure == nil, let run = user.run, canRestore(run) {
                        Button("恢复未发送内容", systemImage: "arrow.uturn.backward") { restore(run) }
                    }
                }
                .accessibilityAction(named: "复制消息") { UIPasteboard.general.string = copyableText }
        case let .assistant(assistant):
            let marked = markActions?.isMarked(assistant) == true
            let canMark = markActions != nil && SessionMarksKt.markable(item: assistant)
            VStack(alignment: .leading, spacing: 8) {
                ConversationMarkdown(source: assistant.text, workbench: workbench, projectID: projectID, stateID: "item." + assistant.key)
                if showsFooter && !active {
                    ConversationCopyActions(
                        text: assistant.text,
                        endedAtText: TimelineFormatKt.formatDateTime(value: timelineItemTime(item: assistant)),
                        speed: speed,
                        stopped: stopShown && hasTurnOutput,
                        marked: marked,
                        onToggleMark: canMark ? { markActions?.toggle(assistant, assistant.text) } : nil
                    )
                }
            }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAction(named: "复制这段内容") { UIPasteboard.general.string = assistant.text }
        case let .thought(thought):
            ConversationThought(thought: thought, workbench: workbench, projectID: projectID, active: active)
        case let .tool(tool):
            if let job = tool.job {
                ConversationJob(job: job, workbench: workbench, projectID: projectID, inlineDetail: inlineToolDetail)
            } else {
                ConversationTool(item: tool, workbench: workbench, projectID: projectID, active: active, parentItems: parentItems, inlineDetail: inlineToolDetail)
            }
        case let .plan(plan): ConversationTodoList(entries: todoEntries(plan: plan))
        case let .image(image): ConversationImage(workbench: workbench, projectID: projectID, source: image.src)
        case let .status(status):
            Group {
                if let failure = TimelineFormatKt.presentRecordedFailure(item: status) {
                    ConversationFailureNotice(failure: failure, stateID: "status." + status.key, actions: recoveryActions(for: failure))
                        .riffetTypeBoundary()
                } else if let detail = status.detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    DisclosureGroup(isExpanded: Binding(
                        get: { disclosureState?["status." + status.key] ?? statusExpanded },
                        set: { expanded in
                            readAction()
                            if let disclosureState { disclosureState["status." + status.key] = expanded }
                            else { statusExpanded = expanded }
                        }
                    )) {
                        ConversationCode(text: detail, language: "output", output: true, stateID: "status." + status.key)
                    } label: {
                        Label(status.text, systemImage: status.tone == .danger ? "exclamationmark.circle" : "info.circle")
                    }
                } else {
                    Label(status.text, systemImage: status.tone == .danger ? "exclamationmark.circle" : "info.circle")
                }
            }.riffetFont(.label, weight: .regular).foregroundStyle(status.tone == .danger ? palette.danger : palette.fg3).textSelection(.enabled)
        case let .taskNotification(notice): ConversationTaskNotice(notice: notice, root: workbench.projectRoot(projectID))
        case let .activity(item): ConversationActivityRow(item: item, workbench: workbench)
        }
    }

    private func canRestore(_ run: Run) -> Bool {
        workbench.selected?.id == run.sessionId && workbench.selected?.archivedAt == nil
            && SessionComposerKt.canRestoreUnsentMessage(run: run)
            && !workbench.sendState.pendingRunIds.contains(run.id)
    }

    private func restore(_ run: Run) {
        guard canRestore(run) else { return }
        Task { await workbench.perform {
            guard let taken = try await workbench.store.takeBackQueued(run: run) else { return }
            let draft = workbench.drafts.draft("session.\(run.sessionId)")
            if draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { draft.text = taken.text }
            else if draft.text != taken.text { draft.text += "\n\n" + taken.text }
            let ids = Set(draft.attachments.map(\.id))
            draft.attachments.append(contentsOf: taken.attachments.filter { !ids.contains($0.id) })
            for reference in taken.context {
                if !draft.references.contains(reference) { draft.references.append(reference) }
            }
            draft.save()
        } }
    }

    private func sendFailureNotice(_ failure: FailureDisplay, run: Run, key: String) -> some View {
        var actions: [RiffetNoticeAction] = []
        if canRestore(run) {
            actions.append(.init(id: "restore", title: String(localized: "恢复未发送内容", bundle: .riffet), action: { restore(run) }))
        }
        return ConversationFailureNotice(failure: failure, title: String(localized: "发送失败", bundle: .riffet), stateID: "send-failure." + key,
                                         actions: actions + recoveryActions(for: failure))
            .riffetTypeBoundary()
    }

    private func recoveryActions(for failure: FailureDisplay) -> [RiffetNoticeAction] {
        guard let target = failure.recoveryTarget, let open = failureRecovery?(target) else { return [] }
        let title = target == "terminal" ? L10n.shared.openTerminalLabel() : L10n.shared.requiredSettingsLabel(agentSettings: target == "settings")
        return [.init(id: target, title: title, action: open)]
    }
}

struct ConversationFailureNotice: View {
    let failure: FailureDisplay
    var title: String? = nil
    let stateID: String
    var actions: [RiffetNoticeAction] = []
    @State private var open = false
    @Environment(\.conversationDisclosureState) private var disclosureState
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: RiffetMetrics.groupInset) {
            RiffetNotice(kind: .error, title: title, message: failure.message, boxed: true, additionalActions: actions)
            if let detail = failure.detail {
                DisclosureGroup(isExpanded: Binding(
                    get: { disclosureState?[stateID] ?? open },
                    set: { value in
                        readAction()
                        if let disclosureState { disclosureState[stateID] = value }
                        else { open = value }
                    }
                )) {
                    ConversationCode(text: detail, language: "output", output: true, stateID: stateID)
                } label: {
                    let label = String(localized: "查看原始错误", bundle: .riffet)
                    Text(failure.code.map { "\(label) · \($0)" } ?? label)
                }
            } else if let code = failure.code {
                Text(code).textSelection(.enabled)
            }
        }
        .riffetFont(.caption)
        .foregroundStyle(palette.fg3)
    }
}

/// Narration stays readable as muted prose; raw reasoning folds to a one-line `TranscriptDisclosure`
/// aligned with Android `ThoughtRow` (brain icon + 48pt monospace `Think` + preview + chevron + `NestedDetail`).
private struct ConversationThought: View {
    let thought: TimelineItemThought
    let workbench: Workbench
    let projectID: String
    let active: Bool
    @State private var expanded = false
    @State private var preview = ""
    @State private var streamingCandidate: String?
    @Environment(\.palette) private var palette
    @Environment(\.conversationDisclosureState) private var disclosureState
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    @ScaledMetric(relativeTo: .footnote) private var verbMinWidth = TranscriptRowMetrics.verbMinWidth
    private var isExpanded: Bool {
        get { disclosureState?["reasoning." + thought.key] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState["reasoning." + thought.key] = newValue }
            else { expanded = newValue }
        }
    }
    private struct PreviewKey: Hashable { let text: String; let active: Bool }
    var body: some View {
        if thought.channel == .narration {
            ConversationMarkdown(source: thought.text, workbench: workbench, projectID: projectID, compact: true, stateID: "item." + thought.key)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            let candidate = conversationThoughtPreviewCandidate(thought.text, streaming: active, previous: streamingCandidate)
            TranscriptDisclosure(
                open: isExpanded,
                onToggle: { isExpanded.toggle() },
                accessibilityHint: String(localized: "轻点查看或收起完整思考", bundle: .riffet),
                accessibilityID: "reasoning.\(thought.key)"
            ) {
                Image(systemName: "brain")
                    .font(.system(size: iconSize))
                    .foregroundStyle(palette.fg4)
            } title: {
                HStack(spacing: TranscriptRowMetrics.verbGap) {
                    Text(verbatim: "Think")
                        .riffetFont(.monoSmall, weight: .medium)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .frame(minWidth: verbMinWidth, alignment: .leading)
                    if !isExpanded && !preview.isEmpty {
                        Text(verbatim: preview)
                            .riffetFont(.rowDetail)
                            .foregroundStyle(palette.fg3)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            } inline: {
                EmptyView()
            } status: {
                EmptyView()
            } content: {
                ConversationMarkdown(source: thought.text, workbench: workbench, projectID: projectID, compact: true, stateID: "item." + thought.key)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .task(id: PreviewKey(text: candidate, active: active)) {
                if active { streamingCandidate = candidate }
                do { preview = try await conversationThoughtPreview(candidate) }
                catch is CancellationError {} catch {}
            }
        }
    }
}

/// Only bounded string edges are inspected per chunk. Keep the previous completed paragraph
/// when a very long unfinished paragraph has pushed its beginning outside the suffix window.
func conversationThoughtPreviewCandidate(_ source: String, streaming: Bool, previous: String? = nil) -> String {
    let limit = 1_536, window = 4_096
    func normalized(_ text: Substring) -> String {
        String(text).replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    }
    func bounded(_ text: String) -> String { String(text.prefix(limit)) }
    func firstLine() -> String {
        let lines = normalized(source.prefix(window)).split(separator: "\n", omittingEmptySubsequences: false)
        return bounded(lines.lazy.map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? "")
    }
    func retained() -> String {
        if let previous, !previous.isEmpty { return bounded(previous) }
        return firstLine()
    }
    guard streaming else { return firstLine() }
    let suffix = source.suffix(window)
    let truncated = suffix.startIndex != source.startIndex
    var tail = normalized(suffix)
    if truncated {
        // The first retained line may start halfway through a Markdown token or word.
        guard let newline = tail.firstIndex(of: "\n") else { return retained() }
        tail = String(tail[tail.index(after: newline)...])
    }
    guard let newline = tail.lastIndex(of: "\n") else { return truncated ? retained() : firstLine() }
    let completed = tail[..<newline].split(separator: "\n", omittingEmptySubsequences: false)
    var candidate: String?
    var hasParagraphBeginning = !truncated
    for line in completed.reversed() {
        let value = line.trimmingCharacters(in: .whitespaces)
        if value.isEmpty {
            if candidate != nil { hasParagraphBeginning = true; break }
        } else { candidate = value }
    }
    if hasParagraphBeginning, let candidate { return bounded(candidate) }
    return retained()
}

/// Debounce only the small preview; cancellation propagates to its detached parser. Markdown
/// rendering and copying the expanded thought continue to receive the original complete source.
func conversationThoughtPreview(_ candidate: String) async throws -> String {
    try Task.checkCancellation()
    try await Task.sleep(for: .milliseconds(60))
    try Task.checkCancellation()
    let bounded = String(candidate.prefix(1_536))
    let parser = Task.detached(priority: .userInitiated) {
        try Task.checkCancellation()
        let result = reasoningPreview(bounded)
        try Task.checkCancellation()
        return result
    }
    return try await withTaskCancellationHandler {
        let value = try await parser.value
        try Task.checkCancellation()
        return value
    } onCancel: { parser.cancel() }
}

/// The quiet line under a finished reply: its menu, optional bookmark mark, when it ended and how fast it came.
struct ConversationCopyActions: View {
    let text: String
    var endedAt: Date? = nil
    var endedAtText: String? = nil
    var speed: SpeedTag? = nil
    var stopped = false
    var marked = false
    var onToggleMark: (() -> Void)? = nil
    @State private var copyFeedback = ConversationCopyFeedback()
    @Environment(\.palette) private var palette
    @Environment(\.conversationSelectText) private var selectText
    @Environment(\.conversationQuote) private var quote
    var body: some View {
        let timeLabel = endedAtText ?? endedAt?.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLocalization.shared.locale))
        let parts = [stopped ? String(localized: "已停止", bundle: .riffet) : nil, timeLabel, speed?.label].compactMap { $0 }
        if !text.isEmpty || !parts.isEmpty || marked {
            HStack(spacing: TranscriptRowMetrics.chipGap) {
                if !text.isEmpty {
                    // Built when it opens: a SwiftUI `Menu` here resolved its symbols for every reply scrolled in.
                    RiffetDeferredMenu(symbol: copyFeedback.copied ? "checkmark" : "ellipsis", weight: .medium, color: palette.fg3,
                                       accessibilityLabel: copyFeedback.copied ? String(localized: "已复制消息", bundle: .riffet) : String(localized: "更多", bundle: .riffet)) {
                        ConversationCopyActions.menu(text: text, copied: copyFeedback.copy, selectText: selectText, quote: quote,
                                                     marked: marked, onToggleMark: onToggleMark)
                    }
                    .frame(width: 32, height: 32).contentShape(Rectangle().inset(by: -6)).accessibilityIdentifier("messageCopy")
                }
                if marked {
                    Image(systemName: "bookmark.fill")
                        .riffetFont(.caption)
                        .foregroundStyle(palette.accent)
                        .accessibilityLabel(String(localized: "已收藏", bundle: .riffet))
                }
                if !parts.isEmpty {
                    Text(parts.joined(separator: " · "))
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                        .monospacedDigit()
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
                .conversationCopyFeedback(copyFeedback)
        }
    }

    /// The reply menu, for this view and the transcript's native footer (`TranscriptProseView`).
    static func menu(
        text: String,
        copied: @escaping () -> Void,
        selectText: ((String) -> Void)?,
        quote: ((String) -> Void)?,
        marked: Bool = false,
        onToggleMark: (() -> Void)? = nil
    ) -> [UIMenuElement] {
        var items: [UIMenuElement] = [UIAction(title: String(localized: "复制消息", bundle: .riffet), image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.string = text; copied()
        }]
        if let selectText { items.append(UIAction(title: String(localized: "选择文字", bundle: .riffet), image: UIImage(systemName: "selection.pin.in.out")) { _ in selectText(text) }) }
        if let quote { items.append(UIAction(title: String(localized: "引用", bundle: .riffet), image: UIImage(systemName: "text.quote")) { _ in quote(text) }) }
        if let onToggleMark {
            items.append(UIAction(
                title: marked ? String(localized: "取消收藏", bundle: .riffet) : String(localized: "收藏回复", bundle: .riffet),
                image: UIImage(systemName: marked ? "bookmark.slash" : "bookmark")
            ) { _ in onToggleMark() })
        }
        return items
    }
}

struct ConversationTodoList: View {
    let entries: [TodoEntry]
    @Environment(\.palette) private var palette
    var body: some View {
        VStack(alignment: .leading, spacing: 8) { ForEach(entries.indices, id: \.self) { index in
            let entry = entries[index]
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: entry.status == .completed ? "checkmark.circle.fill" : entry.status == .inProgress ? "circle.dotted.circle" : "circle")
                    .foregroundStyle(entry.status == .inProgress ? palette.accent : palette.fg4)
                Text(entry.content).strikethrough(entry.status == .completed).foregroundStyle(entry.status == .completed ? palette.fg4 : entry.status == .inProgress ? palette.fg : palette.fg3)
            }.riffetFont(.label, weight: .regular)
        } }
    }
}

/// Whether an attachment is a picture: by its declared type, its MIME type or its file extension.
/// Vector images open as documents, not pictures.
func conversationAttachmentIsImage(_ attachment: UserAttachment) -> Bool {
    let mime = attachment.mimeType?.lowercased()
    if let mime { return mime.hasPrefix("image/") && mime != "image/svg+xml" }
    if attachment.type == "image" { return true }
    if attachment.id != nil, attachment.type == "file" { return false }
    if attachment.type != "file", attachment.id == nil, attachment.path != nil { return true }
    let ext = ((attachment.path ?? attachment.name) as NSString).pathExtension.lowercased()
    return ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "avif"].contains(ext)
}

/// An attachment the timeline knows only by id (native runs): shown as a chip until its
/// metadata arrives, then as the picture or a file chip with the real name.
struct ConversationUnresolvedAttachment: View {
    let workbench: Workbench
    let projectID: String
    let id: String
    let name: String
    var tileSize: CGFloat? = nil
    var singleLongEdge: CGFloat = 240
    @Environment(\.transcriptLoadState) private var loads
    @Environment(\.scenePhase) private var imageScenePhase
    @State private var started: String?
    @State private var metadata: (key: String, value: Attachment)?
    var body: some View {
        let resources = workbench.resources
        let images = resources.transcriptImages
        let key = images.attachmentKey(resources.attachmentURL(id)?.absoluteString ?? id)
        let known = metadata?.key == key ? metadata?.value : ConversationLayoutMemo.shared.metadata(attachment: key)
        let allowed = known == nil && imageScenePhase == .active && (loads?.visible ?? true) && (started == key || (loads?.allowed ?? true))
        Group {
            if let known {
                if known.mimeType.lowercased().hasPrefix("image/"), known.mimeType.lowercased() != "image/svg+xml" {
                    ConversationImage(workbench: workbench, projectID: projectID, source: "", label: known.name, attachmentID: id, pixelSize: conversationPixelSize(known.width?.doubleValue, known.height?.doubleValue), trailing: true, maxHeight: singleLongEdge, maxWidth: singleLongEdge, tileSize: tileSize, outlined: tileSize == nil)
                } else { ConversationAttachmentLink(workbench: workbench, id: id, name: known.name, mimeType: known.mimeType, size: known.size) }
            } else { ConversationAttachmentLink(workbench: workbench, id: id, name: name) }
        }
        .task(id: allowed ? key : nil) {
            guard allowed, !images.retired, let api = workbench.api else { return }
            let generation = images.generation
            started = key
            defer { if started == key { started = nil } }
            guard let fetched = try? await api.attachmentMetadata(attachmentId: id),
                  !Task.isCancelled, !images.retired else { return }
            if images.generation == generation {
                ConversationLayoutMemo.shared.setMetadata(fetched, attachment: key)
            }
            metadata = (key, fetched)
        }
    }
}

struct ConversationAttachmentLink: View {
    let workbench: Workbench
    let id: String
    let name: String
    var mimeType: String? = nil
    var size: Int64? = nil
    private var pdf: Bool { mimeType?.lowercased() == "application/pdf" || (name as NSString).pathExtension.lowercased() == "pdf" }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.palette) private var palette
    @State private var showPreview = false
    @State private var file: ProjectTempCopy?
    @State private var error: String?
    @State private var loading = false
    private var resolvedSize: Int64? {
        if let size, size > 0 { return size }
        let key = workbench.resources.transcriptImages.attachmentKey(workbench.resources.attachmentURL(id)?.absoluteString ?? id)
        return ConversationLayoutMemo.shared.metadata(attachment: key)?.size
    }
    var body: some View {
        VStack(alignment: .trailing) {
            Button { showPreview = true } label: {
                ConversationFileCardSurface(
                    name: name,
                    mimeType: mimeType,
                    subtitle: conversationFileMeta(name: name, size: resolvedSize)
                )
            }
            .buttonStyle(RiffetDimPressStyle())
        }.sheet(isPresented: $showPreview, onDismiss: { file = nil }) {
            NavigationStack {
                Group {
                    if pdf {
                        if let file { FilePreview(url: file.url, title: name) }
                        else if loading { ProgressView() }
                    } else if let raw = workbench.resources.attachmentURL(id), let url = ConversationPreviewDocument.previewURL(raw, dark: scheme == .dark) {
                        ConversationWebPage(workbench: workbench, url: url)
                    }
                }.navigationTitle(name).navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("完成") { showPreview = false } }
                        ToolbarItem(placement: .primaryAction) {
                            Button { Task { await systemPreview() } } label: { if loading { ProgressView() } else { Label("系统预览", systemImage: "square.and.arrow.up") } }.disabled(loading)
                        }
                    }
                    .task { if pdf, file == nil { await systemPreview() } }
                    .sheet(isPresented: Binding(get: { !pdf && file != nil }, set: { if !$0 { file = nil } })) { if let file { FilePreview(url: file.url) } }
                    .onChange(of: error) { _, message in
                        guard let message else { return }
                        RiffetToastCenter.shared.error(message); error = nil
                    }
            }
            // A sheet covers the page's toasts; it shows its own.
            .riffetToastHost()
        }
    }
    private func systemPreview() async {
        loading = true
        defer { loading = false }
        do {
            guard let url = workbench.resources.attachmentURL(id) else { throw URLError(.badURL) }
            let filename = pdf && (name as NSString).pathExtension.lowercased() != "pdf" ? name + ".pdf" : name
            let copy = ProjectTempCopy(url: try await workbench.resources.file(for: url, name: filename))
            try Task.checkCancellation()
            file = copy
        } catch is CancellationError {
        } catch { self.error = error.riffetMessage }
    }
}

struct ConversationSelection: Identifiable { let id = UUID(); let text: String }

/// The passage as plain text in a native text view: drag handles select any range.
struct ConversationSelectionSheet: View {
    let selection: ConversationSelection
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            ConversationSelectableTextView(text: Self.plain(selection.text))
                .ignoresSafeArea(.container, edges: .bottom)
                .navigationTitle(String(localized: "选择文字", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                    ToolbarItem(placement: .primaryAction) { Button("全部复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = selection.text; dismiss() } }
                }
        }
        .presentationDragIndicator(.visible)
    }
    /// Inline Markdown marks (emphasis, code, links) are removed; line structure is kept.
    private static func plain(_ source: String) -> String {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: source, options: options)).map { String($0.characters) } ?? source
    }
}

private struct ConversationSelectableTextView: UIViewRepresentable {
    let text: String
    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.alwaysBounceVertical = true
        view.backgroundColor = .clear
        view.adjustsFontForContentSizeCategory = true
        view.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: RiffetSans.uiFont(size: RiffetTranscript.proseSize))
        view.textColor = .label
        view.textContainerInset = UIEdgeInsets(top: 16, left: 14, bottom: 32, right: 14)
        return view
    }
    func updateUIView(_ view: UITextView, context: Context) {
        if view.text != text { view.text = text }
    }
}

private struct ConversationSessionReferenceChip: View {
    let workbench: Workbench
    let recipientID: String
    let reference: CapturedSessionReference
    @State private var opened = false
    @State private var original: [String]?
    @State private var page = 0
    @State private var loading = false
    @State private var error: String?
    @Environment(\.palette) private var palette
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
        Button { opened = true } label: {
            Label(reference.title, systemImage: "text.bubble")
                .riffetFont(.caption)
                .foregroundStyle(palette.fg2)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .frame(minHeight: 28)
                .background(palette.bgSubtle, in: shape)
                .overlay {
                    shape.strokeBorder(palette.line, lineWidth: 1)
                        .allowsHitTesting(false)
                }
        }
        .buttonStyle(RiffetDimPressStyle())
        .sheet(isPresented: $opened) {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("引用于 \(ServerTime.date(reference.capturedAt)?.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale)) ?? reference.capturedAt)").riffetFont(.caption).foregroundStyle(palette.fg3)
                        if reference.coverage.completeness == "partial" { Text("仅含部分历史").riffetFont(.caption).foregroundStyle(palette.fg3) }
                        if reference.coverage.activeTurnIncomplete?.boolValue == true { Text("引用时本轮尚未结束").riffetFont(.caption).foregroundStyle(palette.fg3) }
                        Text(sessionReferenceExcerpt(excerpt: reference.excerpt)).textSelection(.enabled)
                        Text("原文副本随本会话保存").riffetFont(.caption).foregroundStyle(palette.fg3)
                        Text("仅保存提问和回答文字，不含工具记录和附件内容").riffetFont(.caption).foregroundStyle(palette.fg3)
                        Button("打开原会话") { opened = false; Task { await workbench.open(sessionID: reference.sessionId) } }
                        Button("查看引用时的记录") { Task {
                            loading = true
                            defer { loading = false }
                            do {
                                let pages = try await workbench.store.sessionReferencePages(sessionId: recipientID, snapshotRef: reference.snapshotRef)
                                guard opened else { return }
                                original = pages; page = 0; error = nil
                            } catch { self.error = error.riffetMessage }
                        } }.disabled(loading)
                        if let original, original.indices.contains(page) {
                            Text(original[page]).riffetFont(.body).textSelection(.enabled)
                            if original.count > 1 { HStack {
                                Button("上一页") { page -= 1 }.disabled(page == 0)
                                Text("\(page + 1) / \(original.count)").riffetFont(.caption).foregroundStyle(palette.fg3)
                                Button("下一页") { page += 1 }.disabled(page == original.count - 1)
                            } }
                        }
                        if let error { RiffetNotice(kind: .error, message: error, boxed: true) }
                    }.padding().frame(maxWidth: .infinity, alignment: .leading)
                }.navigationTitle(reference.title).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { opened = false } } }
            }
        }
    }
}
