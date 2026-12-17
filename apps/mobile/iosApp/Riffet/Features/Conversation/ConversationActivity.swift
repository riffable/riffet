import SwiftUI
import RiffetKit

/// 系统活动: compaction, a background task, a local command's output. Aligned with Android `ActivityRows.kt`:
/// shares `TranscriptDisclosure` (32pt pitch, 16pt centred icon slot, inline outcome/tokens, trailing chevron,
/// right-edge danger Stop action, and `TranscriptNestedDetail` body).
struct ConversationActivityRow: View {
    let item: TimelineItemActivity
    let workbench: Workbench
    @State private var expanded = false
    @State private var fullText: String?
    @State private var loading = false
    @State private var failed = false
    @Environment(\.palette) private var palette
    @Environment(\.conversationDisclosureState) private var disclosureState
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    private var activity: NativeActivity { item.activity }
    private var background: Bool { activity.kind == .backgroundTask }
    private var compaction: Bool { activity.kind == .compaction }
    /// A `!cmd` the user ran: drawn like an agent shell tool row, the command as the title and its output beneath.
    private var shell: Bool { activity.kind == .localCommand && !(activity.task?.command ?? "").isEmpty }
    private var hasOutput: Bool { !(fullText ?? activity.detail ?? "").isEmpty || activity.blobRef != nil }
    /// Collapsed, a finished command shows only the end of its output.
    private var shellTail: Bool { shell && !isExpanded }
    private var isExpanded: Bool {
        get { disclosureState?["activity." + item.key] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState["activity." + item.key] = newValue }
            else { expanded = newValue }
        }
    }

    var body: some View {
        if (activity.kind == .localCommand || activity.kind == .unknown) && !shell {
            // A command's own output: quiet, one line, nothing to open.
            Text(view(at: Date()).summary)
                .riffetFont(.caption)
                .foregroundStyle(palette.fg3)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
        } else if shell {
            shellRow
        } else {
            // Live elapsed clock runs for active compaction rows (inline) and open background task details.
            let ticks = activity.status.active && (compaction || (background && isExpanded))
            TimelineView(.periodic(from: .now, by: ticks ? 1 : 3600)) { context in
                let current = view(at: context.date)
                let outcome = background ? conversationBackgroundOutcome(activity) : nil
                let tokens = background ? nil : conversationCompactionTokens(activity)
                let compactionClock = compaction && current.running ? current.stats : nil
                let hasInline = outcome != nil || tokens != nil || compactionClock != nil
                TranscriptDisclosure(
                    open: isExpanded,
                    onToggle: { isExpanded.toggle() },
                    expandable: background || current.expandable,
                    danger: current.tone == .failed,
                    accessibilityLabel: current.summary,
                    accessibilityID: "activity.\(item.key)"
                ) {
                    TranscriptRunningMark(running: current.running) {
                        Circle()
                            .fill(palette.fg3)
                            .frame(width: TranscriptRowMetrics.dotSize, height: TranscriptRowMetrics.dotSize)
                    }
                } title: {
                    Text(background ? (current.subject ?? current.label) : [current.label, current.subject].compactMap { $0 }.joined(separator: " · "))
                        .riffetFont(.label, weight: .regular)
                        .foregroundStyle(palette.fg2)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } inline: {
                    if hasInline {
                        HStack(spacing: TranscriptRowMetrics.badgeGap) {
                            if let outcome { TranscriptRowOutcome(failed: outcome) }
                            if let tokens { Text(tokens).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
                            if let compactionClock { Text(compactionClock).riffetFont(.caption).monospacedDigit().foregroundStyle(palette.fg3).lineLimit(1) }
                        }
                        .padding(.leading, TranscriptRowMetrics.metaGap)
                    }
                } status: {
                    if (current.stopping && background) || current.canStop {
                        HStack(spacing: TranscriptRowMetrics.badgeGap) {
                            if current.stopping && background { ConversationStoppingLabel() }
                            if current.canStop { ConversationActivityStopButton(workbench: workbench, task: activity) }
                        }
                        .padding(.leading, TranscriptRowMetrics.statusGap)
                    }
                } content: {
                    activityDetail(current)
                }
            }
        }
    }

    private func view(at date: Date) -> ActivityView {
        activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: Int64(date.timeIntervalSince1970 * 1000))
    }

    private var shellRow: some View {
        let running = activity.status == .running
        let command = activity.task?.command?.components(separatedBy: .newlines).first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty })?.trimmingCharacters(in: .whitespaces) ?? activity.title
        let text = fullText ?? activity.detail
        let shownBody = isExpanded ? text : (running ? nil : text.map { conversationLastLines($0, 6) })
        return VStack(alignment: .leading, spacing: 0) {
            TranscriptDisclosure(
                open: isExpanded,
                onToggle: { isExpanded.toggle() },
                expandable: hasOutput,
                hasBody: false,
                accessibilityLabel: view(at: Date()).summary,
                accessibilityID: "activity.\(item.key)"
            ) {
                TranscriptRunningMark(running: running) {
                    Image(systemName: "terminal")
                        .font(.system(size: iconSize))
                        .foregroundStyle(palette.fg4)
                }
            } title: {
                (Text(verbatim: "! ").foregroundColor(palette.fg4) + Text(verbatim: command).foregroundColor(palette.fg3))
                    .riffetFont(.monoSmall)
                    .lineLimit(1)
                    .truncationMode(.tail)
            } inline: {
                if activity.status == .unknown {
                    TranscriptRowOutcome(failed: false)
                        .padding(.leading, TranscriptRowMetrics.metaGap)
                }
            } status: {
                EmptyView()
            } content: {
                EmptyView()
            }
            if (shownBody?.isEmpty == false) || (isExpanded && activity.blobRef != nil && fullText == nil) {
                VStack(alignment: .leading, spacing: TranscriptRowMetrics.blockGap) {
                    if let shownBody, !shownBody.isEmpty {
                        ConversationCode(text: shownBody, language: "output", output: true, stateID: "activity." + item.key + ".output")
                    }
                    if let ref = activity.blobRef, fullText == nil, isExpanded {
                        fullTextButton(ref)
                    }
                }
                .padding(.leading, TranscriptRowMetrics.textColumn)
                .padding(.bottom, TranscriptRowMetrics.detailBottomPad)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func activityDetail(_ current: ActivityView) -> some View {
        if background {
            if activity.title.trimmingCharacters(in: .whitespacesAndNewlines) != activity.task?.command?.trimmingCharacters(in: .whitespacesAndNewlines) {
                Text(activity.title).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2).textSelection(.enabled)
            }
            if let stats = current.stats {
                Text(stats).riffetFont(.caption).foregroundStyle(palette.fg3)
            }
            if let date = ServerTime.date(activity.endedAt ?? activity.startedAt) {
                Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale)))
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
            }
        }
        if let command = activity.task?.command, !command.isEmpty {
            ConversationCode(text: command, language: "shell", output: true, stateID: "activity." + item.key + ".command")
        }
        if let text = fullText ?? activity.detail, !text.isEmpty {
            ConversationCode(text: text, language: "output", output: true, stateID: "activity." + item.key + ".output")
        }
        if let ref = activity.blobRef, fullText == nil {
            fullTextButton(ref)
        }
        if current.canStop, let warning = current.stopWarning, !warning.isEmpty {
            Text(warning).riffetFont(.caption).foregroundStyle(palette.fg3)
        }
    }

    private func fullTextButton(_ ref: String) -> some View {
        Button {
            loading = true; failed = false
            Task { fullText = await workbench.text(of: ref); failed = fullText == nil; loading = false }
        } label: {
            Text(loading ? String(localized: "正在读取全文…", bundle: .riffet) : failed ? String(localized: "读取失败 · 重试", bundle: .riffet) : String(localized: "查看全文", bundle: .riffet))
                .riffetFont(.caption)
                .foregroundStyle(palette.accent)
                .frame(minHeight: TranscriptRowMetrics.rowHeight, alignment: .leading)
                .contentShape(Rectangle())
        }
        .disabled(loading)
        .buttonStyle(.plain)
    }
}

/// One live background task in the "子任务" list: what it runs, how long, and its stop button.
struct ConversationBackgroundTaskRow: View {
    let workbench: Workbench
    let task: NativeActivity
    @Environment(\.palette) private var palette
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let view = activityView(activity: task, stopping: workbench.isStopping(activity: task.id), nowMillis: Int64(context.date.timeIntervalSince1970 * 1000))
            HStack(spacing: TranscriptRowMetrics.iconGap) {
                VStack(alignment: .leading, spacing: TranscriptRowMetrics.detailTopPad) {
                    Text(view.subject ?? view.label).riffetFont(.label).foregroundStyle(palette.fg3).lineLimit(1)
                    if let stats = view.stats { Text(stats).riffetFont(.caption).monospacedDigit().foregroundStyle(palette.fg4) }
                }
                Spacer(minLength: 0)
                ConversationActivityStopButton(workbench: workbench, task: task)
            }
        }
    }
}

/// Stopping state label pinned to the right edge while a stop request is in flight (Android `StoppingLabel`).
struct ConversationStoppingLabel: View {
    @Environment(\.palette) private var palette
    var body: some View {
        Text(String(localized: "停止中", bundle: .riffet))
            .riffetFont(.caption)
            .foregroundStyle(palette.fg4)
            .lineLimit(1)
            .fixedSize()
    }
}

/// Shared by a background task and the subagent row that owns that task's stop capability (Android `ActivityRow` stop).
struct ConversationActivityStopButton: View {
    let workbench: Workbench
    let task: NativeActivity
    @State private var confirming = false
    @Environment(\.palette) private var palette
    var body: some View {
        let view = activityView(activity: task, stopping: workbench.isStopping(activity: task.id), nowMillis: 0)
        if view.canStop {
            Button {
                if view.stopWarning != nil { confirming = true }
                else { Task { await workbench.stop(activity: task.id) } }
            } label: {
                Text(String(localized: "停止", bundle: .riffet))
                    .riffetFont(.caption)
                    .foregroundStyle(palette.danger)
                    .padding(.horizontal, TranscriptRowMetrics.stopPadH)
                    .padding(.vertical, TranscriptRowMetrics.stopPadV)
                    .frame(minHeight: TranscriptRowMetrics.rowHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .confirmationDialog(String(localized: "停止后台任务「\(view.subject ?? view.label)」？", bundle: .riffet), isPresented: $confirming, titleVisibility: .visible) {
                Button(String(localized: "停止", bundle: .riffet), role: .destructive) { Task { await workbench.stop(activity: task.id) } }
            } message: { Text(view.stopWarning ?? "") }
        }
    }
}

/// Finished background task outcome when unexpected: `true` for 失败, `false` for 未完成, `nil` otherwise
/// (Android `backgroundOutcome`).
func conversationBackgroundOutcome(_ activity: NativeActivity) -> Bool? {
    if ActivityPresentationKt.activityFailed(activity: activity) { return true }
    if activity.status == .unknown { return false }
    return nil
}

/// Finished compaction's `43.5 万 → 1.3 万` token summary without duration (Android `compactionTokens`).
private func conversationCompactionTokens(_ activity: NativeActivity) -> String? {
    guard activity.kind == .compaction, activity.status == .completed else { return nil }
    let pre = activity.compaction?.preTokens
    let post = activity.compaction?.postTokens
    if let pre, let post {
        return "\(ActivityPresentationKt.activityTokens(count: pre.int64Value)) → \(ActivityPresentationKt.activityTokens(count: post.int64Value))"
    }
    if let pre {
        return String(localized: "压缩前 \(ActivityPresentationKt.activityTokens(count: pre.int64Value))", bundle: .riffet)
    }
    if let post {
        return String(localized: "压缩后 \(ActivityPresentationKt.activityTokens(count: post.int64Value))", bundle: .riffet)
    }
    return nil
}

/// The compact task header carries one state; statistics stay in its disclosure.
func conversationActivityStatus(_ activity: NativeActivity, view: ActivityView) -> String? {
    if view.stopping { return String(localized: "停止中", bundle: .riffet) }
    if view.running { return String(localized: "运行中", bundle: .riffet) }
    if ActivityPresentationKt.activityFailed(activity: activity) { return String(localized: "失败", bundle: .riffet) }
    switch activity.status {
    case .completed: return String(localized: "已完成", bundle: .riffet)
    case .failed: return String(localized: "失败", bundle: .riffet)
    case .stopped: return String(localized: "已停止", bundle: .riffet)
    default: return String(localized: "状态未知", bundle: .riffet)
    }
}

/// The last `count` lines of `text`, found from its end: a running command's output can be thousands
/// of lines, and splitting all of it on every pass to keep six walked the whole output each time.
func conversationLastLines(_ text: String, _ count: Int) -> String {
    let bytes = text.utf8
    var index = bytes.endIndex, newlines = 0
    while index > bytes.startIndex {
        let previous = bytes.index(before: index)
        if bytes[previous] == UInt8(ascii: "\n") {
            newlines += 1
            if newlines == count { return String(text[index...]) }
        }
        index = previous
    }
    return text
}
