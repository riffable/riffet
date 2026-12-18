import SwiftUI
import RiffetKit

/// The current session's user-scheduled messages: list, reschedule and cancel.
///
/// Mirrors the web `useSessionFollowUps` / `FollowUpList` and the server's follow-up rules.
/// `api` already points at the server that owns `sessionID`; the caller routes by object
/// ownership, so this sheet never switches servers.
struct ScheduledMessagesSheet: View {
    let api: RiffetApi
    let sessionID: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    @State private var entries: [Entry] = []
    @State private var initialLoading = true
    @State private var refreshing = false
    @State private var errorText: String?
    @State private var busyID: String?
    @State private var cancelTarget: Automation?
    @State private var rescheduleTarget: Entry?

    struct Entry: Identifiable {
        let automation: Automation
        let date: Date
        var id: String { automation.id }
    }

    /// Chinese keys are merged into the app's `Localizable` catalog; read the picked language table.
    private func sm(_ key: String) -> String {
        Bundle.riffet.localizedString(forKey: key, value: key, table: nil)
    }

    private static let fractionalISO: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let plainISO: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static func parseISO(_ value: String) -> Date? {
        fractionalISO.date(from: value) ?? plainISO.date(from: value)
    }

    var body: some View {
        NavigationStack {
            RiffetList(inSheet: true) {
                Section {
                    RiffetActionRow(
                        verbatim: sm("刷新"),
                        symbol: "arrow.clockwise",
                        busy: refreshing,
                        enabled: !initialLoading && !refreshing && busyID == nil,
                        action: { Task { await refresh() } }
                    )
                }

                if let errorText, !entries.isEmpty {
                    Section { RiffetNotice(kind: .error, message: errorText) }
                }

                content
            }
            .navigationTitle(sm("定时消息"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(sm("关闭")) { dismiss() }
                }
            }
            .confirmationDialog(
                sm("取消这条定时消息？"),
                isPresented: Binding(
                    get: { cancelTarget != nil },
                    set: { presented in if !presented { cancelTarget = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button(sm("取消定时"), role: .destructive) {
                    let target = cancelTarget
                    cancelTarget = nil
                    if let target { Task { await cancel(target) } }
                }
                Button(sm("保留"), role: .cancel) { cancelTarget = nil }
            } message: {
                Text(sm("取消后无法恢复"))
            }
            .sheet(item: $rescheduleTarget) { entry in
                SendLaterTimeSheet(
                    initial: entry.date,
                    onCancel: { rescheduleTarget = nil },
                    onConfirm: { date in
                        let target = rescheduleTarget
                        rescheduleTarget = nil
                        if let target { Task { await reschedule(target, at: date) } }
                    }
                )
            }
            .task(id: sessionID) { await loadInitial() }
        }
    }

    @ViewBuilder private var content: some View {
        if initialLoading || (refreshing && entries.isEmpty()) {
            Section {
                HStack(spacing: RiffetMetrics.groupGap) {
                    ProgressView()
                    Text(sm("正在读取…"))
                        .riffetFont(.body)
                        .foregroundStyle(palette.fg3)
                }
                .padding(.vertical, RiffetMetrics.floatingGap)
            }
        } else if let errorText, entries.isEmpty {
            Section {
                RiffetNotice(kind: .error, message: errorText)
                RiffetActionRow(
                    verbatim: sm("重试"),
                    symbol: "arrow.clockwise",
                    action: { Task { await refresh() } }
                )
            }
        } else if entries.isEmpty {
            Section {
                VStack(spacing: RiffetMetrics.groupGap) {
                    Image(systemName: "clock")
                        .riffetFont(.label)
                        .foregroundStyle(palette.fg4)
                    Text(sm("暂无定时消息"))
                        .riffetFont(.body)
                        .foregroundStyle(palette.fg3)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, RiffetMetrics.groupInset + RiffetMetrics.groupGap)
            }
        } else {
            Section {
                ForEach(entries) { entry in
                    row(entry)
                }
            }
        }
    }

    private func row(_ entry: Entry) -> some View {
        let item = entry.automation
        let prompt = item.prompt.split(separator: "\n", maxSplits: 1).first.map(String.init)
            .flatMap { $0.isEmpty ? nil : $0 } ?? item.name
        let attachmentCount = item.input?.attachmentIds.count ?? 0
        var subtitle = SendLater.label(entry.date)
        if attachmentCount > 0 {
            subtitle += " · " + String(format: sm("附件 %1$d"), attachmentCount)
        }
        let busy = busyID == item.id

        return HStack(spacing: RiffetMetrics.groupGap) {
            Image(systemName: "clock")
                .riffetFont(.caption)
                .foregroundStyle(palette.fg3)
                .frame(width: RiffetMetrics.iconSlot, height: RiffetMetrics.iconSlot)

            VStack(alignment: .leading, spacing: 2) {
                Text(prompt)
                    .riffetFont(.body)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                Text(subtitle)
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
            }
            Spacer(minLength: RiffetMetrics.floatingGap)

            if busy {
                ProgressView()
                    .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
            } else {
                Button { rescheduleTarget = entry } label: {
                    Image(systemName: "pencil")
                        .riffetFont(.label)
                        .foregroundStyle(palette.fg2)
                        .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(sm("修改发送时间"))
                .disabled(busyID != nil || refreshing)

                Button { cancelTarget = item } label: {
                    Image(systemName: "trash")
                        .riffetFont(.label)
                        .foregroundStyle(palette.fg3)
                        .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(sm("取消定时"))
                .disabled(busyID != nil || refreshing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    // MARK: Data

    private func fetchEntries() async throws -> [Entry] {
        pendingMessages(try await api.automations())
    }

    private func pendingMessages(_ all: [Automation]) -> [Entry] {
        let now = Date()
        return all.compactMap { item -> Entry? in
            guard item.followUp?.sessionId == sessionID,
                  item.followUp?.by == "user",
                  item.enabled,
                  let nextRunAt = item.nextRunAt,
                  let date = Self.parseISO(nextRunAt),
                  date > now else { return nil }
            return Entry(automation: item, date: date)
        }
        .sorted { $0.date < $1.date }
    }

    private func loadInitial() async {
        initialLoading = true
        errorText = nil
        do {
            entries = try await fetchEntries()
        } catch is CancellationError {
            return
        } catch {
            errorText = error.riffetMessage
        }
        initialLoading = false
    }

    private func refresh() async {
        guard !refreshing, busyID == nil else { return }
        refreshing = true
        errorText = nil
        do {
            entries = try await fetchEntries()
        } catch is CancellationError {
            // The sheet or task was torn down; keep the previous list.
        } catch {
            errorText = error.riffetMessage
        }
        refreshing = false
    }

    private func cancel(_ automation: Automation) async {
        guard busyID == nil, !refreshing else { return }
        errorText = nil
        busyID = automation.id
        do {
            try await api.deleteAutomation(id: automation.id)
            entries.removeAll { $0.id == automation.id }
        } catch is CancellationError {
            // Superseded by a dismissal; nothing to reconcile.
        } catch {
            errorText = error.riffetMessage
        }
        busyID = nil
    }

    private func reschedule(_ entry: Entry, at date: Date) async {
        guard busyID == nil, !refreshing else { return }
        errorText = nil
        busyID = entry.automation.id
        do {
            let trigger = AutomationTrigger(
                kind: "once",
                at: SendLater.iso(date),
                cron: nil,
                timeZone: TimeZone.current.identifier
            )
            let updated = try await api.updateAutomation(
                id: entry.automation.id,
                name: nil,
                prompt: nil,
                target: nil,
                projectId: nil,
                isolate: nil,
                triggers: [trigger],
                delivery: nil,
                catchUp: nil,
                enabled: nil
            )
            entries = pendingMessages(entries.map { $0.id == updated.id ? updated : $0.automation })
        } catch is CancellationError {
            // Superseded by a dismissal; nothing to reconcile.
        } catch {
            errorText = error.riffetMessage
        }
        busyID = nil
    }
}
