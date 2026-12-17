import AppKit
import Foundation
import Observation
import RiffetKit

/// Mirrors the shared KMP `InboxStore` and `PluginHub.allApprovals` for the macOS menu bar and
/// Dock badge. Views read these `@Observable` values; only this controller collects Kotlin flows
/// (via `FlowSubscriptions`). The projection to `InboxSnapshot` stays the shared Kotlin one.
@MainActor
@Observable
final class InboxController {
    @ObservationIgnored private let subscriptions = FlowSubscriptions()
    @ObservationIgnored private var storeSubscriptions = FlowSubscriptions()
    @ObservationIgnored private var hubSubscriptions = FlowSubscriptions()
    @ObservationIgnored private var store: InboxStore?
    @ObservationIgnored private var hub: PluginHub?
    @ObservationIgnored private var approvalServers: Set<String> = []

    private(set) var state = InboxState(
        questions: [],
        notices: [],
        loaded: false,
        loading: false,
        error: nil,
        answeringQuestionIds: [],
        busyNoticeIds: []
    )

    /// Every open plugin approval across servers this controller has asked for, oldest first.
    private(set) var approvals: [ServerApproval] = []
    /// Per-server approval store state (`deciding` ids and the last outcome).
    private(set) var approvalStates: [String: PluginApprovalsState] = [:]

    /// Fired after any mirrored value changes; the notification bridge diffs arrivals and the badge.
    @ObservationIgnored var onUpdate: (() -> Void)?

    init(host: MacHost) {
        subscriptions.observe(host.inbox) { [weak self] store in self?.attach(store) }
    }

    func close() {
        subscriptions.cancelAll()
        storeSubscriptions.cancelAll()
        hubSubscriptions.cancelAll()
        store = nil
        hub = nil
        approvalServers.removeAll()
    }

    // MARK: Store attachment

    private func attach(_ store: InboxStore?) {
        storeSubscriptions.cancelAll()
        hubSubscriptions.cancelAll()
        approvalServers.removeAll()
        self.store = store
        // `MacHost.install` sets `plugins` before publishing `inbox`, so the hub is current here.
        let hub = store == nil ? nil : AppModel.shared.host.plugins
        self.hub = hub
        approvals = []
        approvalStates = [:]
        guard let store else {
            state = InboxState(
                questions: [], notices: [], loaded: false, loading: false, error: nil,
                answeringQuestionIds: [], busyNoticeIds: []
            )
            onUpdate?()
            return
        }
        storeSubscriptions.observe(store.state) { [weak self] next in
            self?.state = next
            self?.onUpdate?()
        }
        if let hub {
            hubSubscriptions.observe(hub.allApprovals) { [weak self] next in
                self?.approvals = next
                self?.onUpdate?()
            }
            watchApprovals("")
        }
        store.ensureLoaded()
    }

    /// Reads approvals on every server the list names (the entry server plus usable linked ones).
    func syncApprovalServers(_ serverIDs: [String]) {
        guard hub != nil else { return }
        for id in serverIDs { watchApprovals(id) }
    }

    private func watchApprovals(_ serverID: String) {
        guard let hub, approvalServers.insert(serverID).inserted else { return }
        let approvalStore = hub.server(serverId: serverID).approvals
        hubSubscriptions.observe(approvalStore.state) { [weak self] next in
            self?.approvalStates[serverID] = next
            self?.onUpdate?()
        }
        approvalStore.ensureLoaded()
    }

    // MARK: Projection

    func snapshot(list: SessionListState, filter: InboxFilter = .pending, query: String = "") -> InboxSnapshot {
        InboxStoreKt.buildInboxSnapshot(
            list: list,
            inbox: state,
            approvals: approvals,
            filter: filter,
            query: query,
            nowMillis: Int64(Date().timeIntervalSince1970 * 1000)
        )
    }

    // MARK: Questions and notices

    func ensureLoaded() { store?.ensureLoaded() }
    func refresh() { store?.refresh() }
    func answerQuestion(id: String, text: String) { store?.answerQuestion(id: id, text: text) }
    func dismissQuestion(id: String) { store?.dismissQuestion(id: id) }
    func markNoticeRead(id: String) { store?.markNoticeRead(id: id) }
    func markSessionNoticesRead(sessionID: String) { store?.markSessionNoticesRead(sessionId: sessionID) }
    func markAllNoticesRead() { store?.markAllNoticesRead() }
    func deleteNotice(id: String) { store?.deleteNotice(id: id) }
    func clearError() { store?.clearError() }

    // MARK: Plugin approvals

    func decideApproval(serverID: String, approval: PluginApproval, actionID: String) {
        hub?.decide(serverId: serverID, approval: approval, actionId: actionID)
    }

    /// Menu-bar and notification approval actions share the Touch ID gate and the store call.
    func submitApproval(_ entry: ServerApproval, actionID: String) {
        Task {
            if QuickApproval.requiresTouchID {
                NSApp.activate()
                guard await TouchID.confirm(String(localized: "批准 Agent 的操作")) else { return }
            }
            decideApproval(serverID: entry.serverId, approval: entry.approval, actionID: actionID)
        }
    }

    func consumeApprovalOutcome(serverID: String) {
        hub?.server(serverId: serverID).approvals.consumeOutcome()
    }

    /// Whether one approval's decision is in flight, for the row's loading state.
    func isDeciding(_ entry: ServerApproval) -> Bool {
        approvalStates[entry.serverId]?.deciding.contains(entry.approval.key) ?? false
    }

    /// The last failed decision for one approval, if any; the row keeps it until the next attempt.
    func approvalError(_ entry: ServerApproval) -> String? {
        guard let outcome = approvalStates[entry.serverId]?.outcome,
              outcome.key == entry.approval.key, outcome.failed else { return nil }
        return outcome.message
    }
}
