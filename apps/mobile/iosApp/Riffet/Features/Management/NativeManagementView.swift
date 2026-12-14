import SwiftUI
import RiffetKit

let managementBackends: [NativeBackendId] = [.claude, .codex, .antigravity, .cursor, .pi, .traex, .droid, .dsh]

@MainActor func availableManagementBackends(_ workbench: Workbench) -> [NativeBackendId] {
    managementBackends.filter { $0 != .droid || workbench.backends.contains { $0.agent == "droid" } }
}

func managementSettingsPatch(defaultBackend: NativeBackendId? = nil, defaults: [NativeBackendId: NativeBackendDefaults]? = nil,
                             cursor: CursorCliSettingsUpdate? = nil, defaultModel: String? = nil,
                             composerRunningBehavior: String? = nil, idleReclaimMinutes: Int32? = nil,
                             maxAgentMemoryMb: Int32? = nil, editorCommand: String? = nil, allowOutsideRead: Bool? = nil) -> AppSettingsUpdate {
    AppSettingsUpdate(taskWorkspaceRoot: nil, editorCommand: editorCommand, defaultModel: defaultModel, defaultMode: nil, notifications: nil,
                      allowOutsideRead: allowOutsideRead.map { KotlinBoolean(bool: $0) }, defaultBackendId: defaultBackend, nativeBackendDefaults: defaults,
                      cursorCli: cursor, composerEnterBehavior: nil, composerRunningBehavior: composerRunningBehavior, composerSendLater: nil, sessionView: nil,
                      idleReclaimMinutes: idleReclaimMinutes.map { KotlinInt(int: $0) }, maxAgentMemoryMb: maxAgentMemoryMb.map { KotlinInt(int: $0) },
                      quickChat: nil, defaultAgentId: nil, agentDefaults: nil, sidebarPinned: nil)
}

/// An agent's display name: the server's label when it sent one. A plugin's Agent can run on a built-in backend and
/// carry its id (a pi-based Agent); its label is not the backend's.
@MainActor func managementBackendName(_ backend: NativeBackendId, _ workbench: Workbench) -> String {
    managementBackendEntry(backend, workbench)?.label ?? backend.name.capitalized
}

/// The built-in Agent's own catalog entry for a backend, not a plugin Agent's that runs on it.
@MainActor func managementBackendEntry(_ backend: NativeBackendId, _ workbench: Workbench) -> NativeBackendCatalogEntry? {
    workbench.backends.first { $0.backendId == backend && !AgentID.isPlugin($0.agent) }
        ?? workbench.backends.first { $0.backendId == backend }
}
