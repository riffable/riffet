import XCTest
import RiffetKit
@testable import Riffet

@MainActor
final class ConfigurationSelectionTests: XCTestCase {
    private func catalog(available: Bool = true, profiles: [NativeBackendProfile] = [NativeBackendProfile(id: "new-profile", backendId: .cursor, name: "Gateway", description: nil, isDefault: nil, agentId: nil)]) -> NativeBackendCatalogEntry {
        NativeBackendCatalogEntry(backendId: .cursor, label: "Cursor", available: available, cliMissing: nil, reason: nil, profiles: profiles,
            capabilities: NativeBackendCapabilities(backendId: .cursor, label: "Cursor", modes: [NativeBackendOption(id: "plan", label: "Plan", shortLabel: nil, description: nil, tone: nil), NativeBackendOption(id: "agent", label: "Agent", shortLabel: nil, description: nil, tone: nil)], permissions: [NativeBackendOption(id: "allowlist", label: "Allowlist", shortLabel: nil, description: nil, tone: nil), NativeBackendOption(id: "auto-review", label: "Auto review", shortLabel: nil, description: nil, tone: nil)], defaultMode: nil, defaultPermission: nil, interactionTransport: .terminal,
                supportsResume: true, supportsInterrupt: true, supportsHistory: true, supportsModelSelection: true,
                supportsModeSelection: false, supportsPermissionSelection: false, supportsTerminal: nil, requiresLiveTerminal: nil, supportsPrewarm: nil,
                supportsInitialPromptArgs: nil, slashCommands: nil, compactCommand: nil, inlineSkills: nil, supportsSteer: false, steerCapabilities: nil, supportsRecovery: nil, supportsTargetedStop: nil, consumesProtocols: nil, agentId: nil, supportsSessionReferences: nil, supportsRiffetTools: false, extensionToggles: nil, supportsStandingMember: nil, profileFields: nil, supportsDiscussion: nil, supportsUsage: nil, supportsMcpQuery: nil, slashPolicy: nil),
            models: [ModelInfo(value: "model-one", name: "Model One", configOptions: [], nativeVariants: nil, contextWindow: nil, aliases: nil, costMultiplier: nil)], defaultModel: "model-one", needsLogin: nil, agentId: nil, continuations: [])
    }
    private func status(approval: String? = nil, permission: String? = nil) -> NativeStatus {
        NativeStatus(phase: .idle, profilePending: nil, model: nil, modelFallback: nil, permission: permission, approval: approval, transcript: nil, notice: nil, noticeLevel: nil, interaction: nil, outputRate: nil, activeTurnId: nil, activeTurn: nil, connection: nil, history: nil, activity: nil, runtimeControl: nil, queue: nil, requiredAction: nil, turnProgress: nil, modeFallback: nil, approvalWarning: nil)
    }
    func testCreationDefaultsMatchTheDisplayedModeAndValidSavedPermission() {
        func resolve(_ draft: NewSessionDraft = NewSessionDraft(profileId: nil, model: nil, mode: nil, approval: nil), approval: String? = nil) -> NewSessionChoice {
            draft.resolve(catalog: catalog(), saved: NativeBackendDefaults(profileId: nil, model: nil, mode: nil, approval: approval, profileModels: nil), cursorModel: nil, listed: nil)
        }
        XCTAssertEqual(resolve().mode, "agent")
        XCTAssertEqual(resolve(NewSessionDraft(profileId: nil, model: nil, mode: "plan", approval: nil)).mode, "plan")
        XCTAssertEqual(resolve(approval: "auto-review").approval, "auto-review")
        XCTAssertEqual(resolve(approval: "removed").approval, "allowlist")
        XCTAssertEqual(resolve(NewSessionDraft(profileId: nil, model: nil, mode: nil, approval: "allowlist"), approval: "auto-review").approval, "allowlist")
    }
    func testSessionApprovalWinsAndCursorPermissionFallbackDoesNotAffectOtherAgents() {
        XCTAssertEqual(NativeConfigurationSummary.approval(status: status(approval: "auto-review"), agent: "cursor", sessionApproval: "allowlist"), "allowlist")
        XCTAssertEqual(NativeConfigurationSummary.approval(status: status(approval: "auto-review", permission: "Run Everything"), agent: "cursor", sessionApproval: nil), "auto-review")
        XCTAssertEqual(NativeConfigurationSummary.approval(status: status(permission: "Run Everything"), agent: "cursor", sessionApproval: nil), "unrestricted")
        XCTAssertEqual(NativeConfigurationSummary.approval(status: status(permission: "Auto review"), agent: "cursor", sessionApproval: nil), "auto-review")
        XCTAssertEqual(NativeConfigurationSummary.approval(status: status(permission: "YOLO"), agent: "codex", sessionApproval: "read-only"), "read-only")
    }
    func testSavedModelAndPermissionBelongOnlyToTheirProvider() {
        let saved = NativeBackendDefaults(profileId: "new-profile", model: "saved-model?reasoning=high", mode: nil, approval: "auto-review", profileModels: nil)
        func model(_ profile: String?, saved: NativeBackendDefaults?, cursor: String?) -> String {
            let catalog = catalog(profiles: [NativeBackendProfile(id: "new-profile", backendId: .cursor, name: "Gateway", description: nil, isDefault: KotlinBoolean(bool: true), agentId: nil),
                                             NativeBackendProfile(id: "another-profile", backendId: .cursor, name: "Other", description: nil, isDefault: nil, agentId: nil)])
            return NewSessionDraft(profileId: profile, model: nil, mode: nil, approval: nil).resolve(catalog: catalog, saved: saved, cursorModel: cursor, listed: nil).model
        }
        XCTAssertEqual(model("new-profile", saved: saved, cursor: "legacy-cursor"), "saved-model?reasoning=high")
        XCTAssertEqual(model("another-profile", saved: saved, cursor: "legacy-cursor"), "model-one")
        XCTAssertEqual(model(nil, saved: nil, cursor: ""), "model-one")
    }
    func testNewTaskDraftFollowsProjectAndProjectlessServerAcrossReopen() {
        let namespace = "draft-test-" + UUID().uuidString
        defer {
            for key in AppStateDefaults.store.dictionaryRepresentation().keys where key.hasPrefix("riffet.ios.\(namespace).") {
                AppStateDefaults.remove(key)
            }
        }
        let store = DraftStore(server: namespace)
        let original = store.draft("new")
        original.projectID = "one"
        original.text = "first"
        store.selectNewTarget("two")
        XCTAssertFalse(store.newTask.hasContent)
        store.newTask.text = "second"
        store.selectNewTarget("", server: "peer")
        store.newTask.text = "remote"
        store.flush()

        let restored = DraftStore(server: namespace)
        XCTAssertEqual(restored.newTaskServer, "peer")
        XCTAssertEqual(restored.newTask.text, "remote")
        restored.selectNewTarget("")
        XCTAssertTrue(restored.newTask.text.isEmpty)
        restored.selectNewTarget("one")
        XCTAssertEqual(restored.newTask.text, "first")
        restored.selectNewTarget("two")
        XCTAssertEqual(restored.newTask.text, "second")
        restored.newTask.pendingCreationID = "pending"
        XCTAssertFalse(restored.canSelectNewTarget)
        XCTAssertFalse(restored.selectNewTarget("one"))
        XCTAssertEqual(restored.newTask.projectID, "two")
        restored.flush()
    }

    func testNewTaskRecoveryUsesTheDraftTarget() {
        let storageKey = "test-draft-" + UUID().uuidString
        let draft = MessageDraft(key: storageKey)
        draft.projectID = ""
        draft.text = "prompt"
        defer {
            draft.save()
            AppStateDefaults.remove(storageKey)
        }
        let message = NativeMessageInput(commandId: "command", text: "prompt", attachments: nil, context: nil,
                                         expectedConfigRevision: nil, stop: nil, references: nil, agents: nil)
        func request(_ key: String?, server: String? = "peer", project: String? = nil) -> PendingSessionCreation {
            let body = NativeSessionCreateInput(clientSessionId: "session", projectId: project, projectless: nil, kind: "native",
                backendId: .codex, backendProfileId: nil, title: nil, model: nil, mode: nil, approval: nil, toolGroups: nil,
                initialMessage: message, agentId: nil, extensionsOff: nil, agentMemberId: nil)
            return PendingSessionCreation(serverUrl: "http://localhost", body: body, createdAt: "", targetServerId: server, draftId: key)
        }
        func belongs(_ request: PendingSessionCreation, key: String = "new.global.peer", serverID: String = "peer",
                     hasPointer: Bool = false) -> Bool {
            PendingTaskRecovery.belongs(request, to: draft, key: key, serverID: serverID, hasPointer: hasPointer)
        }
        XCTAssertTrue(belongs(request("new.global.peer")))
        XCTAssertFalse(belongs(request("new.global.peer", server: "other")))
        XCTAssertFalse(belongs(request("new.global.other")))
        XCTAssertFalse(belongs(request(nil, project: "other-project")))
        XCTAssertTrue(belongs(request("new"), key: "new", serverID: "", hasPointer: true))
        XCTAssertFalse(belongs(request("new"), key: "new", serverID: ""))
        draft.projectID = "p"
        let local = request("new.project.p", server: nil, project: "p")
        XCTAssertTrue(belongs(local, key: "new.project.p", serverID: ""))
        XCTAssertFalse(belongs(local, key: "new.project.p", serverID: "peer", hasPointer: true))
    }

    func testModelChoiceCarriesProviderAndRejectsStaleProjectBackendOrUnknownModels() {
        let namespace = "configuration-test-" + UUID().uuidString
        defer {
            for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("riffet.ios.\(namespace).") { UserDefaults.standard.removeObject(forKey: key) }
        }
        let draft = DraftStore(server: namespace).draft("new")
        draft.projectID = "project-1"; draft.backendName = AgentID.wire(.cursor)
        draft.profileID = "old-profile"; draft.model = "previous-model"
        XCTAssertFalse(NativeConfigurationSummary.chooseModel(catalog: catalog(), projectID: "project-2", profileID: "new-profile", value: "model-one", draft: draft))
        XCTAssertFalse(NativeConfigurationSummary.chooseModel(catalog: catalog(available: false), projectID: "project-1", profileID: "new-profile", value: "model-one", draft: draft))
        XCTAssertFalse(NativeConfigurationSummary.chooseModel(catalog: catalog(), projectID: "project-1", profileID: "new-profile", value: "missing-model", draft: draft))
        XCTAssertEqual(draft.profileID, "old-profile"); XCTAssertEqual(draft.model, "previous-model")
        draft.backendName = AgentID.wire(.codex)
        XCTAssertFalse(NativeConfigurationSummary.chooseModel(catalog: catalog(), projectID: "project-1", profileID: "new-profile", value: "model-one", draft: draft))
        draft.backendName = AgentID.wire(.cursor)
        XCTAssertTrue(NativeConfigurationSummary.chooseModel(catalog: catalog(), projectID: "project-1", profileID: "new-profile", value: "model-one", draft: draft))
        XCTAssertEqual(draft.profileID, "new-profile"); XCTAssertEqual(draft.model, "model-one")
    }
}
