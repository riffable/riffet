import SwiftUI
import RiffetKit

// Plugin approvals (docs/design/plugin-clients.md §4.5): listed with the conversations that wait for the reader and
// counted in the same badge. The host does not know what a plugin's buttons do, so they only appear in the detail,
// after the full text, never on a row, a notification or the lock screen.

extension PluginState {
    /// Open approvals, counted with the conversations that wait for the reader (plugin-clients.md §5.2).
    var waitingApprovals: Int { allApprovals.count }
    /// The approvals the task list shows when [shown] (全部 or 待处理, in no project or tag scope: they belong to no
    /// conversation), matching [query] by title or plugin.
    func listedApprovals(query: String, shown: Bool) -> [ServerApproval] {
        guard shown else { return [] }
        return allApprovals.filter {
            query.isEmpty || "\($0.approval.title) \(pluginTitle($0.approval, serverID: $0.serverId))".localizedCaseInsensitiveContains(query)
        }
    }
    /// The installed plugin behind an approval; only the entry server's directory is read.
    func plugin(of approval: PluginApproval, serverID: String) -> PluginDescriptor? {
        serverID.isEmpty ? directory.plugins.first { $0.id == approval.pluginId } : nil
    }
    /// The plugin's localized title, else the name the approval carries.
    func pluginTitle(_ approval: PluginApproval, serverID: String) -> String {
        plugin(of: approval, serverID: serverID)?.shownTitle ?? approval.pluginLabel(locale: AppLocalization.shared.language)
    }
}

/// An approval in the task list's 待处理 group: the plugin's mark where a conversation has its Agent's; it opens the detail.
struct PluginApprovalRow: View {
    let entry: ServerApproval
    let open: () -> Void
    private var approval: PluginApproval { entry.approval }
    @Environment(\.pluginState) private var plugins
    @Environment(\.palette) private var palette

    var body: some View {
        let name = plugins?.pluginTitle(approval, serverID: entry.serverId) ?? approval.pluginLabel(locale: AppLocalization.shared.language)
        Button(action: open) {
            HStack(spacing: 12) {
                PluginGlyph(plugin: plugins?.plugin(of: approval, serverID: entry.serverId), name: name, size: SessionMark.size, serverID: entry.serverId)
                    .frame(width: SessionMark.size, height: SessionMark.size)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(approval.title).riffetFont(.rowTitle).foregroundStyle(palette.fg).lineLimit(1)
                        Spacer(minLength: 0)
                        Text(sessionRowTime(approval.createdAt)).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
                    }
                    (Text(String(localized: "等待你", bundle: .riffet)).fontWeight(.medium).foregroundStyle(palette.warning)
                        + Text(name.isEmpty ? "" : " · " + name))
                        .riffetFont(.rowDetail).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            // design-rules: allow the session row's insets (HomeView), so approvals line up with conversations
            .padding(.horizontal, 8).padding(.vertical, 4)
            .frame(maxWidth: .infinity, minHeight: RiffetMetrics.sessionRowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetRowPressStyle(radius: 10))
        .listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([approval.title, name, String(localized: "等待你", bundle: .riffet)].filter { !$0.isEmpty }.joined(separator: "，"))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("approval.\(entry.serverId).\(approval.key)")
        .task { plugins?.server?.plugins.ensureLoaded() }
        .onAppear { RiffetNotifications.shared.approvalsOnScreen += 1 }
        .onDisappear { RiffetNotifications.shared.approvalsOnScreen -= 1 }
    }
}

/// One approval: its title, the plugin and time, the whole Markdown body, then the plugin's buttons by tone.
/// Pages that decide go back on success; a refusal stays with its reason as a toast.
struct PluginApprovalView: View {
    let workbench: Workbench
    /// The server the approval came from (`""` the entry server).
    let serverID: String
    let key: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    /// Shown while the decision is out, so the page does not go blank when the list drops it.
    @State private var held: PluginApproval?

    private var plugins: PluginState { workbench.plugins }
    /// While a decision is out the page keeps the approval it showed, unless it has expired meanwhile.
    private var approval: PluginApproval? {
        plugins.approval(serverID: serverID, key: key) ?? held.flatMap { held in
            held.expiresAt.flatMap(ServerTime.date).map { $0 > Date() } ?? true ? held : nil
        }
    }
    private var store: PluginApprovalsState? { plugins.approvalState(serverID) }
    private var deciding: Bool { store?.deciding.contains(key) == true }

    var body: some View {
        Group {
            if let approval { page(approval) }
            else if store?.loaded != true || store?.loading == true { ProgressView() }
            else { ContentUnavailableView(String(localized: "这项审批已处理或已过期", bundle: .riffet), systemImage: "checkmark.shield") }
        }
        .background(palette.bg)
        .navigationTitle(String(localized: "审批", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { if deciding { ProgressView() } } }
        .task { plugins.watchApprovals(serverID); plugins.server?.plugins.ensureLoaded() }
        .onAppear { RiffetNotifications.shared.approvalsOnScreen += 1 }
        .onDisappear { RiffetNotifications.shared.approvalsOnScreen -= 1 }
        .onChange(of: store?.outcome?.key) { _, _ in consumeOutcome() }
    }

    private func page(_ approval: PluginApproval) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(approval.title).riffetFont(.barTitle).foregroundStyle(palette.fg)
                    .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
                Text(meta(approval)).riffetFont(.caption).foregroundStyle(palette.fg3)
                if !approval.body.isEmpty {
                    ConversationMarkdown(source: approval.body, workbench: workbench, projectID: "")
                }
                VStack(spacing: 8) {
                    ForEach(approval.actions, id: \.id) { action in button(approval, action) }
                }
                .padding(.top, 12) // design-rules: allow the gap between the body and its decisions
            }
            .padding(RiffetMetrics.pageInset)
            .frame(maxWidth: RiffetMetrics.readingWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .disabled(deciding)
    }

    /// `primary` is the page's one prominent button, `danger` destructive, the rest bordered.
    @ViewBuilder private func button(_ approval: PluginApproval, _ action: PluginApprovalAction) -> some View {
        let decide = { held = approval; plugins.decide(serverID: serverID, approval, action: action.id) }
        switch action.tone {
        case "primary":
            Button(action: decide) { label(action.label) }.buttonStyle(.borderedProminent).tint(palette.accent)
        case "danger":
            Button(role: .destructive, action: decide) { label(action.label) }.buttonStyle(.bordered).tint(palette.danger)
        default:
            Button(action: decide) { label(action.label) }.buttonStyle(.bordered).tint(palette.fg)
        }
    }
    private func label(_ text: String) -> some View {
        Text(text).riffetFont(.label).frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget - 12)
    }

    private func meta(_ approval: PluginApproval) -> String {
        var parts = [plugins.pluginTitle(approval, serverID: serverID), sessionRowTime(approval.createdAt)].filter { !$0.isEmpty }
        if let expires = approval.expiresAt.flatMap(ServerTime.date) {
            let when = expires.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale))
            parts.append(String(localized: "\(when) 过期", bundle: .riffet))
        }
        return parts.joined(separator: " · ")
    }

    private func consumeOutcome() {
        guard let outcome = store?.outcome, outcome.key == key else { return }
        plugins.consumeOutcome(serverID: serverID)
        if outcome.failed {
            held = nil
            RiffetToastCenter.shared.show(outcome.message ?? String(localized: "操作未完成", bundle: .riffet), kind: .error)
        } else {
            RiffetToastCenter.shared.show(outcome.message ?? String(localized: "已处理", bundle: .riffet), kind: .success)
            dismiss()
        }
    }
}
