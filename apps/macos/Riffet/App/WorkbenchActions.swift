import Foundation
import RiffetKit

/// What an async request was started for. Its result is dropped once the task is cancelled or
/// any part of that context has moved on: another conversation, a reconnect, new backends.
@MainActor
struct RequestContext {
    private let unchanged: @MainActor () -> Bool

    init<Key: Equatable>(_ key: @escaping @MainActor () -> Key) {
        let start = key()
        unchanged = { key() == start }
    }

    var isCurrent: Bool { !Task.isCancelled && unchanged() }
}

extension Workbench {
    // MARK: Writes

    @discardableResult
    func send(_ text: String, attachments: [Attachment], interrupt: Bool = false, enqueue: Bool = false, onStored: (() -> Void)? = nil) async -> Bool {
        do {
            let projectId = selected?.projectId
            let sessionId = selected?.id
            let cited = selected?.backendId == .chat || referencesProjectId != projectId ? [] : references
            let (cleanText, activeAgents) = prepareSendMentions(text: text, sessionId: sessionId)
            let transfer: (() -> Void)? = onStored.map { callback in { [self] in
                clearSubmittedReferences(cited, sessionId: sessionId, projectId: projectId)
                callback()
            } }
            let sent: Bool = if !activeAgents.isEmpty {
                try await store.sendMentioning(text: cleanText, attachments: attachments, context: cited, agents: activeAgents, interrupt: interrupt, enqueue: enqueue, onStored: transfer).boolValue
            } else {
                try await (enqueue ? store.enqueue(text: cleanText, attachments: attachments, context: cited, onStored: transfer) : store.send(text: cleanText, attachments: attachments, context: cited, interrupt: interrupt, onStored: transfer)).boolValue
            }
            if sent, onStored == nil { clearSubmittedReferences(cited, sessionId: sessionId, projectId: projectId) }
            return sent
        } catch {
            return false
        }
    }

    @discardableResult
    func steer(_ text: String, attachments: [Attachment], target: NativeTurnTarget) async -> Bool {
        do {
            let projectId = selected?.projectId
            let sessionId = selected?.id
            let cited = selected?.backendId == .chat || referencesProjectId != projectId ? [] : references
            let sent = try await store.steer(text: text, attachments: attachments, context: cited, target: target).boolValue
            if sent { clearSubmittedReferences(cited, sessionId: sessionId, projectId: projectId) }
            return sent
        } catch { return false }
    }

    /// Schedules the message, with its attachments and the cited references, as a later turn of the open conversation.
    struct SendLaterError: LocalizedError {
        static let notConnected = SendLaterError()
        var errorDescription: String? { String(localized: "尚未连接") }
    }

    /// [id] is made once per attempt so a retry is the same request.
    func sendLater(_ text: String, attachments: [Attachment], at date: Date, id: String) async throws {
        guard let api = host.api, let session = selected else { throw SendLaterError.notConnected }
        let cited = session.backendId == .chat || referencesProjectId != session.projectId ? [] : references
        _ = try await api.createFollowUp(sessionId: session.id, prompt: text, at: TimePreset.iso(date), timeZone: TimeZone.current.identifier, attachments: attachments, context: cited, id: id)
        clearSubmittedReferences(cited, sessionId: session.id, projectId: session.projectId)
    }

    /// Starts the CLI again for a conversation whose process is gone (`POST /api/sessions/:id/start`).
    func reopen(_ session: Session, restartBinding: SessionNativeRuntime? = nil) async -> String? {
        guard let api = host.api, !reopeningSessionIds.contains(session.id) else { return nil }
        let opened = store.openSession.value
        guard opened.sessionId == session.id else { return nil }
        let epoch = opened.epoch
        if selected?.id == session.id { recoveryError = nil }
        reopeningSessionIds.insert(session.id)
        defer { reopeningSessionIds.remove(session.id) }
        do {
            let result = if let restartBinding {
                try await api.restartSession(id: session.id, fingerprint: restartBinding.fingerprint, address: restartBinding.address)
            } else {
                try await api.startSession(id: session.id)
            }
            if let updated = result.session { store.applySession(session: updated) }
            let current = store.openSession.value
            if current.epoch == epoch, current.sessionId == session.id { store.retry() }
            return nil
        } catch {
            let message = error.riffetMessage
            let current = store.openSession.value
            if current.epoch == epoch, current.sessionId == session.id, current.status == nil || current.status?.phase == .offline {
                recoveryError = SessionNotice(sessionId: session.id, text: message)
            }
            return message
        }
    }

    var canStop: Bool {
        guard let selected, selected.archivedAt == nil, selected.terminalHold == nil,
              connection is RiffetConnectionStateLive, !sendState.interrupting else { return false }
        if let control {
            return (!sendState.sending || control.stops != nil) &&
                (canStopStartingRun || control.activeTurn?.canStop == true)
        }
        return !sendState.sending && working && status?.phase != .starting &&
            catalogs.cached(for: selected)?.capabilities.supportsInterrupt == true
    }

    func interrupt(sessionID: String) async {
        do {
            try await store.interrupt(sessionId: sessionID)
        } catch is CancellationError {} catch {
            if selected?.id == sessionID { configurationError = error.riffetMessage }
        }
    }

    /// Asks the server to stop a background task. The store marks it stopping at once and takes the mark
    /// back if the request fails; the server's later state is what the row finally shows.
    func stop(activity id: String) async -> Bool {
        guard let sessionId = selected?.id else { return false }
        let stopped = (try? await store.stopActivity(activityId: id))?.boolValue ?? false
        if !stopped, !Task.isCancelled, selected?.id == sessionId {
            actionToast = .error(String(localized: "未能停止后台任务，请重试"))
        }
        return stopped
    }

    func text(of blobRef: String) async -> String? {
        try? await store.activityText(blobRef: blobRef)
    }

    func expand(row key: String) async -> Bool {
        (try? await store.expandRow(key: key))?.boolValue ?? false
    }

    func respond(_ response: NativeInteractionResponse) async -> String? {
        do {
            let result = try await store.respondInteraction(response: response)
            return result.status == .uncertain ? (result.message ?? String(localized: "结果未确认")) : nil
        } catch {
            return error.riffetMessage
        }
    }

    func sendQueuedNow(_ run: Run) async { _ = try? await store.sendQueuedNow(run: run) }
    func cancelRun(_ run: Run) async { _ = try? await store.cancelRun(run: run) }
    func retryRun(_ run: Run) async { _ = try? await store.retryRun(run: run) }
    func checkRun(_ run: Run) async {
        if selected?.id == run.sessionId, let blockage = control?.blockage,
           blockage.operation == "release_input", blockage.target?.runId == run.id, blockage.deadline == nil,
           !blockage.actions.isEmpty, blockage.actions.allSatisfy({ $0.kind == "check-status" && !$0.token.isEmpty }),
           let action = blockage.actions.first {
            await runBlockageAction(action, blockage: blockage, for: run.sessionId)
            return
        }
        guard let result = try? await store.checkRun(run: run), result.canContinue else { return }
        let count = result.queuedRunIds.count
        let title = count == 0 ? String(localized: "继续对话") : String(localized: "继续发送 \(count) 条消息")
        guard DrawnDialog.confirm(title, message: String(localized: "上一条消息是否已执行仍无法确认"), action: title) else { return }
        _ = try? await store.continueRun(run: result.run, queuedRunIds: result.queuedRunIds)
    }

    func takeBack(_ run: Run) async -> QueuedDraft? {
        let request = RequestContext { self.store.openSession.value.epoch }
        let draft: QueuedDraft
        do {
            guard let restored = try await store.takeBackQueued(run: run) else { return nil }
            draft = restored
        } catch {
            if request.isCurrent, selected?.id == run.sessionId { actionToast = .error(error.riffetMessage) }
            return nil
        }
        if referencesSessionId == run.sessionId {
            references = mergeRestoredReferences(current: references, restored: draft.context)
        } else {
            let key = referencesStorageKey(sessionId: run.sessionId)
            let saved = AppStateDefaults.data(forKey: key).flatMap { try? JSONDecoder().decode(SavedPromptReferences.self, from: $0) }
            let merged = mergeRestoredReferences(current: saved?.references.map(\.value) ?? [], restored: draft.context)
            let next = SavedPromptReferences(projectId: saved?.projectId ?? session(id: run.sessionId)?.projectId, references: merged.map(SavedPromptReference.init))
            if let data = try? JSONEncoder().encode(next) { AppStateDefaults.set(data, forKey: key) }
        }
        return draft
    }

    func upload(_ file: PickedFile, projectId: String?, quickChat: Bool = false) async throws -> Attachment {
        if let source = file.source {
            if quickChat, source.size > BudgetsKt.FILE_BUDGET_INLINE_ATTACHMENT_BYTES {
                throw LocalPairing.Failure(message: String(localized: "附件超过 24 MiB"))
            }
            return try await source.upload(to: store, projectID: projectId, name: file.name, mimeType: file.mimeType, progress: file.progress)
        }
        return try await store.uploadAttachment(picked: file, projectId: projectId)
    }

    /// The quick-chat overlay keeps its existing creation path; Home uses the durable outbox below.
    func createSession(projectId: String, prompt: String, attachments: [Attachment], agent: String, profileId: String?, model: String?, mode: String?, approval: String?) async throws -> Session {
        let cited = agent == AgentDirectory.quickChat || referencesProjectId != projectId ? [] : references
        let referenceSessionId = referencesSessionId
        let intent = navigationIntent
        let revision = defaultsRevision
        let session = try await store.createSession(
            projectId: projectId, prompt: prompt, attachments: attachments, backendId: nil,
            backendProfileId: profileId, model: model, mode: mode, approval: approval, context: cited, agentId: agent
        )
        clearSubmittedReferences(cited, sessionId: referenceSessionId, projectId: projectId)
        SessionTabs.model(for: baseURL).launched(session.id)
        if navigationIntent == intent { open(session) }
        if !isRemoteSession(session), agent != AgentDirectory.quickChat, defaultsRevision == revision, let accepted = session.model ?? model {
            Task {
                guard defaultsRevision == revision else { return }
                await rememberDefaults(agent: agent, profileId: session.backendProfileId ?? profileId, model: accepted)
            }
        }
        return session
    }

    /// The shared outbox owns the frozen request; success may navigate only while its page is still open.
    func createPreparedSession(_ request: PendingSessionCreation, intent: Int, rememberSelection: Bool) async throws -> Session {
        let revision = defaultsRevision
        let session = try await store.createPreparedSession(request: request)
        let body = request.body
        let cited = body.initialMessage?.context ?? []
        let sessions = body.initialMessage?.references ?? []
        clearSubmittedReferences(cited, sessions: sessions, sessionId: nil, projectId: body.projectId)
        SessionTabs.model(for: baseURL).launched(session.id)
        if navigationIntent == intent {
            createdSession = session.id
            open(session)
        }
        if rememberSelection, request.targetServerId == nil, let agent = body.agentId ?? body.backendId.map(backendWire), agent != AgentDirectory.quickChat, defaultsRevision == revision, let accepted = session.model ?? body.model {
            Task {
                guard defaultsRevision == revision else { return }
                await rememberDefaults(agent: agent, profileId: session.backendProfileId ?? body.backendProfileId, model: accepted)
            }
        }
        return session
    }

    func promoteProject(_ project: Project, name: String) async throws {
        guard host.api != nil else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        _ = try await store.promoteProject(id: project.id, name: name)
        refresh()
    }

    func update(_ session: Session, title: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil, toolGroups: [String]? = nil, extensionsOff: [String]? = nil) async {
        do {
            _ = try await updateThrowing(session, title: title, tags: tags, archived: archived, pinned: pinned, toolGroups: toolGroups, extensionsOff: extensionsOff)
        } catch is CancellationError {
            return
        } catch {
            DrawnDialog.notice(session.shownTitle, message: error.riffetMessage)
        }
    }

    @discardableResult
    func updateThrowing(_ session: Session, title: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil, toolGroups: [String]? = nil, extensionsOff: [String]? = nil) async throws -> Session {
        let body = SessionUpdate(title: title, tags: tags, archived: archived.map { KotlinBoolean(bool: $0) }, pinned: pinned.map { KotlinBoolean(bool: $0) }, toolGroups: toolGroups, extensionsOff: extensionsOff)
        let updated = try await store.updateSession(id: session.id, body: body)
        // The window's own store has the answer; the main list follows its next poll unless told now.
        if role == .window { listStore.applySession(session: updated) }
        if archived == true, role == .main, selected?.id == session.id { showHome(projectId: session.projectId) }
        return updated
    }

    func reportConfigurationError(_ message: String?, for sessionId: String) {
        if selected?.id == sessionId { configurationError = message }
    }

    // MARK: Terminal conversations (docs/TERMINAL-SESSIONS.md)

    /// Binds the provider conversation to a Riffet one through the main store, which folds it into the list.
    func importExternalSession(_ item: ExternalSession) async throws -> ExternalSessionImport {
        let result = try await listStore.importExternalSession(backendId: item.backendId, backendProfileId: item.backendProfileId, nativeSessionId: item.nativeSessionId)
        if role == .window { store.applySession(session: result.session) }
        return result
    }

    /// Takes a terminal hold back; 409 `TERMINAL_STILL_RUNNING` unless [force].
    func releaseTerminalHold(_ session: Session, force: Bool) async throws {
        let released = try await listStore.releaseTerminalHold(id: session.id, force: force)
        if role == .window { store.applySession(session: released) }
    }

    // MARK: Deleting a conversation

    func requestDeletion(_ session: Session) async {
        guard deletionLoading == nil else { return }
        deletionLoading = session.id
        defer { deletionLoading = nil }
        do {
            let preview = try await listStore.deletionPreview(id: session.id)
            if let blocker = preview.blocker { deletionError = blocker.text }
            else { deletion = SessionDeletion(session: session, preview: preview) }
        } catch {
            if let http = (error as NSError).userInfo["KotlinException"] as? RiffetHttpException, http.status == 410, http.code == "SESSION_DELETED" {
                sessionsRemoved([session.id])
            } else {
                deletionError = error.riffetMessage
            }
        }
    }

    func confirmDeletion(_ request: SessionDeletion) async {
        guard !request.submitting else { return }
        request.submitting = true
        request.error = nil
        defer { request.submitting = false }
        do {
            _ = try await listStore.deleteSession(id: request.session.id, sessionIds: request.preview.sessionIds)
            if deletion === request { deletion = nil }
        } catch {
            let code = ((error as NSError).userInfo["KotlinException"] as? RiffetHttpException)?.code
            if code == "SESSION_DELETE_SCOPE_CHANGED", let fresh = try? await listStore.deletionPreview(id: request.session.id) {
                if let blocker = fresh.blocker { request.error = blocker.text }
                else { request.preview = fresh }
                return
            }
            request.error = error.riffetMessage
        }
    }

    /// Deleted here or on another device: the page, or the window, that shows one of them goes.
    func sessionsRemoved(_ ids: [String]) {
        let gone = Set(ids)
        callSplit.sessionsRemoved(gone)
        if deletion.map({ gone.contains($0.session.id) }) == true { deletion = nil }
        for id in gone { pageModels.sessionComposers.discard("session.\(id)") }
        if role == .main, let remembered = AppStateDefaults.string(forKey: lastSessionKey), gone.contains(remembered) {
            AppStateDefaults.set("home", forKey: lastSessionKey)
        }
        let shownId = selected?.id ?? lastShown?.id
        guard let shownId, gone.contains(shownId), selected == nil || gone.contains(selected?.id ?? "") else { return }
        switch role {
        case .main:
            // An attempt-group view only leaves when it showed the deleted conversation.
            if attemptGroupSelection == nil, !showingHome || page != nil {
                showHome(projectId: lastShown?.projectId)
            }
        case .window:
            WorkbenchWindows.window(of: self)?.close()
        }
    }

    func openDirectory(_ path: String, serverId: String? = nil) async throws -> Project {
        let intent = navigationIntent
        let project = try await listStore.openDirectory(path: path, serverId: serverId)
        guard intent == navigationIntent else { throw CancellationError() }
        homeProjectId = project.id
        return project
    }

    func loadOlder() { store.loadOlder() }

    // MARK: Owner (个人资料)

    /// A failed read keeps the last answer. A full read is the server's word, even with a lower revision (a restored
    /// backup, a fresh state directory).
    func refreshOwner() async {
        guard let api = host.api, let info = try? await api.owner() else { return }
        if info != owner { owner = info }
    }

    func setOwnerName(_ name: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.updateOwnerName(name: name))
    }

    func setOwnerAvatar(_ bytes: Data, type: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.uploadOwnerAvatar(bytes: byteArrayFromData(data: bytes), type: type))
    }

    /// The avatar styles the enabled plugins offer; a failed read gives none.
    func ownerAvatarStyles() async -> [OwnerAvatarStyle] {
        guard let api = host.api else { return [] }
        return (try? await api.ownerAvatarStyles()) ?? []
    }

    /// [ink] and [paper] are `#rrggbb` from the current theme.
    func generateOwnerAvatar(style: String, seed: String, ink: String, paper: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.generateOwnerAvatar(style: style, seed: seed, ink: ink, paper: paper))
    }

    func ownerAvatarPreviewUrl(style: String, seed: String, ink: String, paper: String) -> String? {
        host.api?.ownerAvatarPreviewUrl(style: style, seed: seed, ink: ink, paper: paper)
    }

    func removeOwnerAvatar() async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.removeOwnerAvatar())
    }

    func restoreOwnerAvatar(sha256: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.restoreOwnerAvatar(sha256: sha256))
    }

    func deleteOwnerAvatarHistory(sha256: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.deleteOwnerAvatarHistory(sha256: sha256))
    }

    /// A history picture's absolute URL, loaded through `ImageLoader` like the current one.
    func ownerAvatarUrl(_ avatar: RiffetKit.OwnerAvatar) -> String? {
        host.api?.ownerAvatarUrl(avatar: avatar)
    }

    /// A read that started before a newer change must not overwrite it.
    private func applyOwner(_ info: OwnerInfo) {
        if let current = owner, current.revision > info.revision { return }
        if info != owner { owner = info }
    }

    // MARK: Project & session configuration

    func updateProject(_ project: Project, name: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil) async -> String? {
        guard let api = host.api else { return String(localized: "尚未连接服务器") }
        do {
            if name == nil, tags == nil, archived == nil, let pinned {
                _ = try await listStore.setProjectPinned(id: project.id, pinned: pinned)
            } else {
                _ = try await api.updateProject(id: project.id, name: name, tags: tags, archived: archived.map { KotlinBoolean(bool: $0) }, pinned: pinned.map { KotlinBoolean(bool: $0) })
                listStore.refresh()
            }
            return nil
        } catch {
            return error.riffetMessage
        }
    }

    func deleteProject(_ project: Project) async -> String? {
        do {
            try await host.api?.deleteProject(id: project.id)
            if homeProjectId == project.id { homeProjectId = nil }
            if selected?.projectId == project.id { showHome() }
            listStore.refresh()
            return nil
        } catch {
            return error.riffetMessage
        }
    }

    var runtimeActionPending: Bool { runtimeActionPendingSession != nil && runtimeActionPendingSession == selected?.id }

    /// What the session's plugin shows beside its status; the plugin decides visibility and wording.
    var runtimeControl: NativeRuntimeControl? {
        guard connection is RiffetConnectionStateLive, let session = selected, session.archivedAt == nil else { return nil }
        return control?.blockage == nil ? status?.runtimeControl : nil
    }

    /// The store owns request identity, stale-action recovery and the current session guard.
    func runBlockageAction(_ action: SessionBlockageAction, blockage: SessionBlockage, for sessionId: String) async {
        guard selected?.id == sessionId, control?.blockage?.id == blockage.id else { return }
        let request = RequestContext { self.selected?.id }
        do {
            try await store.runBlockageAction(blockage: blockage, action: action)
            guard request.isCurrent else { return }
            configurationError = nil
        } catch {
            guard request.isCurrent else { return }
            configurationError = error.riffetMessage
        }
    }

    func runRuntimeAction(_ action: NativeRuntimeAction, for sessionId: String) async {
        guard selected?.id == sessionId, let control = runtimeControl, !runtimeActionPending, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        runtimeActionPendingSession = sessionId
        defer { if runtimeActionPendingSession == sessionId { runtimeActionPendingSession = nil } }
        do {
            try await api.nativeRuntimeAction(id: sessionId, action: action.id, revision: control.revision)
            guard request.isCurrent else { return }
            configurationError = nil
        } catch {
            guard request.isCurrent else { return }
            configurationError = error.riffetMessage
        }
    }

    func setModel(_ model: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSetModel(id: session.id, model: model)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
            // A quick chat's model belongs to that conversation; its default lives in settings.
            if !isRemoteSession(session), session.agentID != AgentDirectory.quickChat {
                // The native selection already succeeded; remembering defaults is a separate action.
                await rememberDefaults(agent: session.agentID, profileId: session.backendProfileId, model: updated.model ?? model)
            }
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "模型设置失败：\(error.riffetMessage)")
        }
    }

    /// Continues the open conversation on another provider with one of its models.
    func switchProfile(_ profileId: String, model: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSwitchProfile(id: session.id, backendProfileId: profileId, model: model)
            guard request.isCurrent else { return }
            // Read the new provider's catalog before the session moves, so the chip does not blink out.
            try? await catalogs.loadSessionCatalog(for: updated)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "模型设置失败：\(error.riffetMessage)")
        }
    }

    func rememberDefaults(agent: String, profileId: String? = nil, model: String? = nil, approval: String? = nil, makeDefault: Bool = false) async {
        try? await saveDefaults(agent: agent, profileId: profileId, model: model, approval: approval, makeDefault: makeDefault)
    }

    func saveDefaults(agent: String, profileId: String? = nil, model: String? = nil, approval: String? = nil, makeDefault: Bool = false) async throws {
        guard agent != AgentDirectory.quickChat else { return }
        if role == .window, let main = AppModel.shared.workbench, main !== self, main.baseURL == baseURL {
            try await main.saveDefaults(agent: agent, profileId: profileId, model: model, approval: approval, makeDefault: makeDefault)
            return
        }
        defaultsRevision += 1
        let revision = defaultsRevision
        let predecessor = defaultsSave
        let task = Task { @MainActor in
            _ = try? await predecessor?.value
            try await self.writeDefaults(agent: agent, profileId: profileId, model: model, approval: approval, makeDefault: makeDefault)
        }
        defaultsSave = task
        defer { if defaultsRevision == revision { defaultsSave = nil } }
        try await task.value
    }

    private func writeDefaults(agent: String, profileId: String?, model: String?, approval: String?, makeDefault: Bool) async throws {
        var map = agentDefaults(from: store.list.value.settings)
        let previous = map[agent]
        let nextModel: String?
        if let model {
            nextModel = model.isEmpty ? nil : model
        } else {
            nextModel = previous?.model
        }
        let nextApproval: String?
        if let approval {
            nextApproval = approval.isEmpty ? nil : approval
        } else {
            nextApproval = previous?.approval
        }
        map[agent] = NativeBackendDefaults(
            profileId: profileId ?? previous?.profileId,
            model: nextModel,
            mode: previous?.mode,
            approval: nextApproval,
            profileModels: nil
        )
        let patch = SettingsPatch.make(
            defaultAgentId: makeDefault ? agent : nil,
            agentDefaults: map
        )
        try await SettingsStore.save(self, patch)
        // The save is applied to this workbench's own store; a window reads settings from the main one.
        if role == .window { listStore.refresh() }
    }

    func setApproval(_ approval: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSetApproval(id: session.id, approval: approval)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "审批设置失败：\(error.riffetMessage)")
        }
    }

    func setMode(_ mode: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSetMode(id: session.id, mode: mode)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "模式设置失败：\(error.riffetMessage)")
        }
    }
}
