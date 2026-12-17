import AppKit
import UserNotifications
import RiffetKit

/// How a dialog is answered from outside the conversation (a notification button, the menu bar
/// panel). The same rule as the conversation's own card: with "批准前使用 Touch ID" on, a
/// permission dialog is answered only after Touch ID. Every failure comes back as a thrown message
/// for the caller to show; none is swallowed.
@MainActor
enum QuickApproval {
    static var requiresTouchID: Bool { UserDefaults.standard.bool(forKey: "riffet.touchid-approvals") }

    static func submit(workbench: Workbench, sessionId: String, interactionId: String, revision: String, permission: Bool, action: String, selectedIds: [String]?) async throws {
        if requiresTouchID, permission {
            // The sheet needs an app in front; a notification button leaves Riffet in the background.
            NSApp.activate()
            guard await TouchID.confirm(String(localized: "批准 Agent 的操作")) else {
                throw LocalPairing.Failure(message: String(localized: "没有通过 Touch ID 验证，Agent 仍在等待你的确认"))
            }
        }
        let result = try await workbench.store.respondFor(
            sessionId: sessionId, interactionId: interactionId, revision: revision,
            action: action, selectedIds: (selectedIds?.isEmpty ?? true) ? nil : selectedIds
        )
        workbench.host.poke()
        if result.status == .uncertain {
            throw LocalPairing.Failure(message: result.message ?? String(localized: "结果未确认，请打开会话查看"))
        }
    }
}

/// Session alerts as system notifications, with the same rules as Android's `RiffetNotifier`:
/// finished / failed / interrupted / waiting; a waiting alert carries the dialog's answers as
/// buttons when buttons can answer it honestly; a finished one carries a reply field. The session
/// the reader is looking at gets no notification. A notification is withdrawn once its session
/// stops waiting, wherever that was answered.
@MainActor
final class NotificationCenterBridge: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationCenterBridge()

    private weak var app: AppModel?
    private let center = UNUserNotificationCenter.current()
    private var authorized = false
    private var registeredCategories: [String: UNNotificationCategory] = [:]
    private var waiting: Set<String> = []

    /// Inbox arrival dedup, seeded from the first loaded snapshot so backlog does not notify on launch.
    private var knownQuestionIDs: Set<String> = []
    private var knownApprovalKeys: Set<String> = []
    private var primedApprovalServers: Set<String> = []
    private var questionsPrimed = false

    private static let finishedCategory = "riffet.finished"
    private static let waitingPrefix = "riffet.waiting."
    private static let questionCategory = "riffet.inbox.question"
    private static let approvalCategoryPrefix = "riffet.inbox.approval."
    private static let openAction = "riffet.open"
    private static let replyAction = "riffet.reply"
    private static let inboxAnswerAction = "riffet.inbox.answer"
    private static let approvalActionPrefix = "approval-action-"

    nonisolated static var enabled: Bool {
        get { UserDefaults.standard.object(forKey: "riffet.notifications") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "riffet.notifications") }
    }

    func attach(to app: AppModel) {
        self.app = app
        center.delegate = self
        // A new server connection starts a fresh inbox baseline: its backlog must not burst notifications.
        knownQuestionIDs = []
        knownApprovalKeys = []
        primedApprovalServers = []
        questionsPrimed = false
        FocusFilter.sync()
        let reply = UNTextInputNotificationAction(identifier: Self.replyAction, title: String(localized: "回复"), options: [], textInputButtonTitle: String(localized: "发送"), textInputPlaceholder: String(localized: "继续对话…"))
        register(UNNotificationCategory(identifier: Self.finishedCategory, actions: [reply], intentIdentifiers: []))
        let answer = UNTextInputNotificationAction(identifier: Self.inboxAnswerAction, title: String(localized: "回复"), options: [], textInputButtonTitle: String(localized: "发送"), textInputPlaceholder: String(localized: "回答问题…"))
        register(UNNotificationCategory(identifier: Self.questionCategory, actions: [answer], intentIdentifiers: []))
        // Only reads the permission: asking is the guide's notification page and 通知 in settings.
        Task { _ = await authorizationGranted() }
    }

    /// Shows the system's permission prompt (it appears once; later calls only report the answer).
    func requestAuthorization() async -> Bool {
        authorized = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        MacDeviceService.shared.permissionsChanged()
        return authorized
    }

    /// Whether the system lets Riffet post now, read from the system rather than from the first request's answer.
    func authorizationGranted() async -> Bool {
        let status = await center.notificationSettings().authorizationStatus
        authorized = status == .authorized || status == .provisional
        return authorized
    }

    /// A notification an agent asked this Mac to show. A click opens the session it came from, like a
    /// session alert; it carries no answers to a dialog.
    func postDevice(callId: String, sessionId: String, title: String?, body: String) async throws {
        let content = UNMutableNotificationContent()
        content.title = title ?? "Riffet"
        content.body = body
        content.sound = .default
        content.userInfo = ["sessionId": sessionId]
        try await center.add(UNNotificationRequest(identifier: "device." + callId, content: content, trigger: nil))
    }

    func handle(_ activity: SessionActivity) {
        let nowWaiting = Set(activity.sessions.filter { $0.state == .waiting && $0.archivedAt == nil }.map(\.id))
        for id in waiting.subtracting(nowWaiting) { withdraw(sessionId: id) }
        waiting = nowWaiting
        refreshBadge()
        guard Self.enabled, let workbench = app?.workbench else { return }
        for alert in activity.alerts {
            // A Focus filter (专注模式) may let only some kinds through; the badge above is unaffected.
            guard FocusFilter.allows(alert.kind) else { continue }
            let inMain = !workbench.showingHome && workbench.selected?.id == alert.session.id
            if NSApp.isActive, inMain || WorkbenchWindows.isVisiblyShowing(alert.session.id) {
                NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .now)
                continue
            }
            Task { await post(alert, workbench: workbench) }
        }
    }

    func withdraw(sessionId: String) {
        center.removeDeliveredNotifications(withIdentifiers: [sessionId])
        // Its buttons are gone with it: a category per waiting session must not outlive the wait.
        if registeredCategories.removeValue(forKey: Self.waitingPrefix + sessionId) != nil {
            center.setNotificationCategories(Set(registeredCategories.values))
        }
    }

    // MARK: Unified inbox badge and arrivals

    /// The Dock badge uses the shared inbox caliber: waiting sessions, questions, approvals, reviews
    /// and unread updates counted once by `InboxSnapshot.pendingCount`.
    func refreshBadge() {
        guard let workbench = app?.workbench else {
            NSApp.dockTile.badgeLabel = nil
            return
        }
        let count = Int(workbench.inbox.snapshot(list: workbench.list).pendingCount)
        NSApp.dockTile.badgeLabel = count > 0 ? "\(count)" : nil
    }

    /// Called whenever the mirrored inbox or approvals change. Seeds a baseline on first load, then
    /// notifies only items that newly appear; resolved items have their notifications withdrawn.
    func handleInboxUpdate(_ inbox: InboxController) {
        refreshBadge()
        guard let workbench = app?.workbench else { return }
        let snapshot = inbox.snapshot(list: workbench.list)
        if inbox.state.loaded && !questionsPrimed {
            knownQuestionIDs = Set(inbox.state.questions.map(\.id))
            questionsPrimed = true
        }
        // Prime each approval server from its raw loaded store: that list is the source the
        // aggregated `allApprovals` is projected from, so the seed cannot race the projection.
        for (serverID, state) in inbox.approvalStates where state.loaded && !primedApprovalServers.contains(serverID) {
            primedApprovalServers.insert(serverID)
            for approval in state.approvals {
                knownApprovalKeys.insert(Self.approvalKey(serverID: serverID, approvalKey: approval.key))
            }
        }

        let currentQuestionIDs = Set(inbox.state.questions.map(\.id))
        if questionsPrimed {
            for question in inbox.state.questions where !knownQuestionIDs.contains(question.id) {
                let label = snapshot.actionItems
                    .compactMap { $0 as? InboxEntryQuestion }
                    .first { $0.question.id == question.id }?.sourceLabel ?? ""
                Task { await postQuestion(question, sourceLabel: label) }
            }
            for id in knownQuestionIDs.subtracting(currentQuestionIDs) {
                center.removeDeliveredNotifications(withIdentifiers: [Self.questionIdentifier(id)])
            }
        }
        knownQuestionIDs = currentQuestionIDs

        let currentApprovalKeys = Set(inbox.approvals.map { Self.approvalKey(serverID: $0.serverId, approvalKey: $0.approval.key) })
        for entry in inbox.approvals where !knownApprovalKeys.contains(Self.approvalKey(serverID: entry.serverId, approvalKey: entry.approval.key)) {
            // A server still seeding its baseline owns these keys; skip until primed.
            guard primedApprovalServers.contains(entry.serverId) else { continue }
            Task { await postApproval(entry) }
        }
        for key in knownApprovalKeys.subtracting(currentApprovalKeys) {
            let categoryID = Self.approvalCategory(key)
            center.removeDeliveredNotifications(withIdentifiers: [Self.approvalIdentifier(key)])
            if registeredCategories.removeValue(forKey: categoryID) != nil {
                center.setNotificationCategories(Set(registeredCategories.values))
            }
        }
        knownApprovalKeys = currentApprovalKeys
    }

    private static func approvalKey(serverID: String, approvalKey: String) -> String {
        serverID + "/" + approvalKey
    }

    private static func sanitize(_ value: String) -> String {
        value.map { $0.isLetter || $0.isNumber ? $0 : "-" }.joined()
    }

    private static func questionIdentifier(_ id: String) -> String { "inbox-question-" + id }
    private static func approvalIdentifier(_ key: String) -> String { "inbox-approval-" + sanitize(key) }
    private static func approvalCategory(_ key: String) -> String { approvalCategoryPrefix + sanitize(key) }

    private func postQuestion(_ question: SessionQuestion, sourceLabel: String) async {
        guard Self.enabled, FocusFilter.allows(.waiting) else { return }
        // The reader looking at the asking conversation, or at the open menu panel, already sees it.
        if NSApp.isActive, WorkbenchWindows.isVisiblyShowing(question.sessionId) { return }
        if MenuBarController.shared.isShown { return }
        let content = UNMutableNotificationContent()
        content.title = sourceLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? String(localized: "有新的提问") : sourceLabel
        content.body = question.text
        content.categoryIdentifier = Self.questionCategory
        content.interruptionLevel = .timeSensitive
        content.sound = .default
        content.userInfo = ["inboxKind": "question", "questionId": question.id, "sessionId": question.sessionId]
        try? await center.add(UNNotificationRequest(identifier: Self.questionIdentifier(question.id), content: content, trigger: nil))
    }

    private func postApproval(_ entry: ServerApproval) async {
        guard Self.enabled, FocusFilter.allows(.waiting) else { return }
        let approval = entry.approval
        if let sessionID = approval.sessionId, NSApp.isActive, WorkbenchWindows.isVisiblyShowing(sessionID) { return }
        if MenuBarController.shared.isShown { return }
        let key = Self.approvalKey(serverID: entry.serverId, approvalKey: approval.key)
        let content = UNMutableNotificationContent()
        content.title = approval.title.isEmpty ? String(localized: "有新的插件审批") : approval.title
        content.subtitle = approval.pluginLabel(locale: AppLanguage.running.rawValue)
        content.body = approval.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? String(localized: "等待你确认") : approval.body
        content.interruptionLevel = .timeSensitive
        content.sound = .default
        let categoryID = Self.approvalCategory(key)
        let actions = approval.actions.enumerated().map { index, action in
            UNNotificationAction(
                identifier: Self.approvalActionPrefix + index,
                title: action.label,
                options: action.tone == "danger" ? [.destructive] : []
            )
        }
        register(UNNotificationCategory(identifier: categoryID, actions: actions, intentIdentifiers: []))
        content.categoryIdentifier = categoryID
        content.userInfo = [
            "inboxKind": "approval",
            "serverId": entry.serverId,
            "pluginId": approval.pluginId,
            "approvalId": approval.id,
            "sessionId": approval.sessionId ?? "",
            "actionIds": approval.actions.map(\.id),
        ]
        try? await center.add(UNNotificationRequest(identifier: Self.approvalIdentifier(key), content: content, trigger: nil))
    }

    // MARK: - Inbox notification responses

    private func respondInbox(kind: String, action: String, typed: String?, info: [AnyHashable: Any]) {
        if kind == "question" {
            let questionID = info["questionId"] as? String ?? ""
            let sessionID = info["sessionId"] as? String
            if action == Self.inboxAnswerAction, let typed {
                let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { return }
                app?.whenReady { $0.inbox.answerQuestion(id: questionID, text: text) }
                return
            }
            NSApp.activate()
            WindowRouter.shared.showMain()
            if let sessionID, !sessionID.isEmpty {
                app?.whenReady { $0.open(sessionId: sessionID) }
            }
            return
        }
        if kind == "approval" {
            let serverID = info["serverId"] as? String ?? ""
            let pluginID = info["pluginId"] as? String ?? ""
            let approvalID = info["approvalId"] as? String ?? ""
            if action.hasPrefix(Self.approvalActionPrefix),
               let index = Int(action.dropFirst(Self.approvalActionPrefix.count)),
               let actionIDs = info["actionIds"] as? [String], index < actionIDs.count {
                let actionID = actionIDs[index]
                app?.whenReady { workbench in
                    guard let entry = workbench.inbox.approvals.first(where: {
                        $0.serverId == serverID && $0.approval.pluginId == pluginID && $0.approval.id == approvalID
                    }) else { return }
                    workbench.inbox.submitApproval(entry, actionID: actionID)
                }
                return
            }
            let sessionID = info["sessionId"] as? String ?? ""
            NSApp.activate()
            WindowRouter.shared.showMain()
            if !sessionID.isEmpty { app?.whenReady { $0.open(sessionId: sessionID) } }
        }
    }

    private func post(_ alert: SessionAlert, workbench: Workbench) async {
        let session = alert.session
        let content = UNMutableNotificationContent()
        content.title = session.shownTitle.isEmpty ? "Riffet" : session.shownTitle
        content.threadIdentifier = session.projectId
        content.userInfo = ["sessionId": session.id]
        if let project = workbench.project(session.projectId) { content.subtitle = project.name }
        switch alert.kind {
        case .finished:
            content.body = (try? await workbench.store.latestReply(session: session)) ?? String(localized: "已完成")
            content.categoryIdentifier = Self.finishedCategory
            content.sound = .default
        case .failed:
            content.body = session.error ?? String(localized: "运行失败")
            content.sound = .default
        case .interrupted:
            content.body = String(localized: "已中断")
        case .waiting:
            let interaction = try? await workbench.store.currentInteraction(sessionId: session.id)
            // It may have been answered while the dialog was being read.
            guard waiting.contains(session.id) else { return }
            content.body = interaction.map { [$0.title, $0.message].compactMap { $0 }.joined(separator: " · ") } ?? String(localized: "等待你确认")
            content.interruptionLevel = .timeSensitive
            content.sound = .default
            if let interaction {
                let choices = interactionChoices(interaction: interaction, limit: 3)
                if !choices.isEmpty {
                    let category = Self.waitingPrefix + session.id
                    let actions = choices.enumerated().map { index, choice in
                        UNNotificationAction(identifier: "choice.\(index)", title: choice.label, options: [])
                    }
                    register(UNNotificationCategory(identifier: category, actions: actions, intentIdentifiers: []))
                    content.categoryIdentifier = category
                    content.userInfo["interactionId"] = interaction.id
                    content.userInfo["revision"] = interaction.revision
                    content.userInfo["permission"] = interaction.kind == .permission
                    content.userInfo["choices"] = choices.map { ["action": $0.action, "selected": $0.selectedIds ?? []] }
                }
            }
        }
        let request = UNNotificationRequest(identifier: session.id, content: content, trigger: nil)
        try? await center.add(request)
    }

    private func register(_ category: UNNotificationCategory) {
        registeredCategories[category.identifier] = category
        center.setNotificationCategories(Set(registeredCategories.values))
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        let action = response.actionIdentifier
        let typed = (response as? UNTextInputNotificationResponse)?.userText
        let interactionId = info["interactionId"] as? String
        let revision = info["revision"] as? String
        let choices = info["choices"] as? [[String: Any]]
        // Notifications posted before the flag existed ask for Touch ID too.
        let permission = info["permission"] as? Bool ?? true
        let inboxKind = info["inboxKind"] as? String
        await MainActor.run {
            if let inboxKind {
                self.respondInbox(kind: inboxKind, action: action, typed: typed, info: info)
                return
            }
            guard let sessionId = info["sessionId"] as? String else { return }
            self.respond(sessionId: sessionId, action: action, typed: typed, interactionId: interactionId, revision: revision, permission: permission, choices: choices)
        }
    }

    private func respond(sessionId: String, action: String, typed: String?, interactionId: String?, revision: String?, permission: Bool, choices: [[String: Any]]?) {
        if action == Self.replyAction, let typed {
            app?.whenReady { workbench in
                Task {
                    do { try await workbench.store.replyFor(sessionId: sessionId, text: typed) } catch {
                        self.reportFailure(sessionId: sessionId, title: String(localized: "回复没有发出"), reason: error.riffetMessage)
                    }
                }
            }
            return
        }
        if action.hasPrefix("choice."), let index = Int(action.dropFirst(7)), let choices, index < choices.count,
           let interactionId, let revision, let choiceAction = choices[index]["action"] as? String {
            let selected = choices[index]["selected"] as? [String]
            app?.whenReady { workbench in
                Task {
                    do {
                        try await QuickApproval.submit(
                            workbench: workbench, sessionId: sessionId, interactionId: interactionId, revision: revision,
                            permission: permission, action: choiceAction, selectedIds: selected
                        )
                    } catch {
                        self.reportFailure(sessionId: sessionId, title: String(localized: "操作未完成"), reason: error.riffetMessage)
                    }
                }
            }
            return
        }
        NSApp.activate()
        WindowRouter.shared.showMain()
        app?.whenReady { $0.open(sessionId: sessionId) }
    }

    /// A button pressed in a notification has nowhere to show an error: say so in another one,
    /// which opens the conversation when clicked.
    private func reportFailure(sessionId: String, title: String, reason: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = reason
        content.sound = .default
        content.userInfo = ["sessionId": sessionId]
        Task { try? await center.add(UNNotificationRequest(identifier: "failure." + sessionId, content: content, trigger: nil)) }
    }
}
