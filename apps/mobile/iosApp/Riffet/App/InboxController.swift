import Foundation
import Observation
import RiffetKit

/// Mirrors the shared KMP `InboxStore` for SwiftUI views without triggering root redraws.
@MainActor @Observable
final class InboxController {
    @ObservationIgnored private let subscriptions = FlowSubscriptions()
    @ObservationIgnored private var storeSubscriptions = FlowSubscriptions()
    @ObservationIgnored private var store: InboxStore?

    private(set) var state = InboxState(
        questions: [],
        notices: [],
        loaded: false,
        loading: false,
        error: nil,
        answeringQuestionIds: [],
        busyNoticeIds: []
    )

    init(host: IOSHost) {
        subscriptions.observe(host.inbox) { [weak self] store in self?.attach(store) }
    }

    func close() {
        subscriptions.cancelAll()
        storeSubscriptions.cancelAll()
        store = nil
    }

    private func attach(_ store: InboxStore?) {
        storeSubscriptions.cancelAll()
        storeSubscriptions = FlowSubscriptions()
        self.store = store
        guard let store else {
            state = InboxState(questions: [], notices: [], loaded: false, loading: false, error: nil, answeringQuestionIds: [], busyNoticeIds: [])
            return
        }
        storeSubscriptions.observe(store.state) { [weak self] next in self?.state = next }
        store.ensureLoaded()
    }

    func ensureLoaded() { store?.ensureLoaded() }
    func refresh() { store?.refresh() }
    func answerQuestion(id: String, text: String) { store?.answerQuestion(id: id, text: text) }
    func dismissQuestion(id: String) { store?.dismissQuestion(id: id) }
    func markNoticeRead(id: String) { store?.markNoticeRead(id: id) }
    func markSessionNoticesRead(sessionID: String) { store?.markSessionNoticesRead(sessionId: sessionID) }
    func markAllNoticesRead() { store?.markAllNoticesRead() }
    func deleteNotice(id: String) { store?.deleteNotice(id: id) }
    func clearError() { store?.clearError() }
}
