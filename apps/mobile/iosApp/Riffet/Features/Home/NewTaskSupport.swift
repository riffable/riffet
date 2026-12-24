import SwiftUI
import RiffetKit

extension MessageDraft {
    /// Only an explicit rejection settles the request. Otherwise the pending draft already
    /// explains that retrying is safe, including when we could not decode the response.
    func handleCreationFailure(_ error: Error, store: SessionStore) {
        guard let response = (error as NSError).userInfo["KotlinException"] as? RiffetHttpException,
              let failure = TimelineFormatKt.presentCreationFailure(error: response), let id = pendingCreationID else { return }
        do {
            try store.discardPreparedCreation(id: id)
            pendingCreationID = nil
        } catch { /* Keep the durable request if it could not be removed. */ }
        showRejectedCreation(failure)
    }
}

/// Chip representing a staged/failed projectless attachment with retry and remove actions.
struct ProjectlessFileChip: View {
    let file: ImportedAttachment
    let uploading: Bool
    let onRetry: () -> Void
    let onRemove: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Menu {
            if !uploading {
                Button(String(localized: "重试上传", bundle: .riffet), action: onRetry)
            }
            Button(String(localized: "移除", bundle: .riffet), role: .destructive, action: onRemove)
        } label: {
            Label(file.name, systemImage: uploading ? "arrow.up.doc" : "exclamationmark.circle")
                .riffetFont(.caption).foregroundStyle(uploading ? palette.fg : palette.danger).lineLimit(1)
                .padding(.horizontal, RiffetMetrics.groupInset)
                .frame(minHeight: RiffetMetrics.hitTarget)
                .background { Capsule().fill(palette.press).frame(height: RiffetMetrics.chipHeight - 4) }
        }
    }
}

/// Caches decoded remembered tool groups per `(key, scope)` so `NewTaskView` skips JSON decoding on re-renders.
@MainActor final class RememberedToolsCache {
    var entry: (key: String, scope: String?, groups: [String])?

    func groups(for key: String, scope: String?) -> [String] {
        if let entry, entry.key == key, entry.scope == scope { return entry.groups }
        let kit = ToolGroups.shared
        let groups = kit.decode(raw: AppStateDefaults.string(forKey: key))
            + kit.decodeServers(raw: AppStateDefaults.store.string(forKey: key + ".servers"), scope: scope)
        entry = (key, scope, groups)
        return groups
    }
}

/// Restores a prepared request onto the draft that submitted it.
@MainActor
enum PendingTaskRecovery {
    static func recover(draft: MessageDraft, key: String, serverID: String, store: SessionStore) {
        guard !draft.creating else { return }
        do {
            let pending: PendingSessionCreation?
            if let id = draft.pendingCreationID {
                guard let saved = try store.pendingCreation(id: id),
                      belongs(saved, to: draft, key: key, serverID: serverID, hasPointer: true) else {
                    draft.error = String(localized: "任务可能已创建，请先查看会话列表", bundle: .riffet)
                    return
                }
                pending = saved
            } else {
                pending = try store.pendingCreations().first {
                    belongs($0, to: draft, key: key, serverID: serverID, hasPointer: false)
                }
            }
            draft.legacyCreationServer = key == "new" && pending?.body.projectId == nil ? pending?.targetServerId : nil
            if let pending, pending.body.projectId == nil, draft.projectID != "" { draft.projectID = "" }
            if draft.pendingCreationID != pending?.id { draft.pendingCreationID = pending?.id }
        } catch { draft.error = error.riffetMessage }
    }

    static func belongs(_ request: PendingSessionCreation, to draft: MessageDraft, key: String,
                        serverID: String, hasPointer: Bool) -> Bool {
        let projectID = draft.projectID.flatMap { $0.isEmpty ? nil : $0 }
        guard request.body.agentMemberId == nil, request.body.projectId == projectID else { return false }
        let legacyProjectless = projectID == nil && (request.draftId == nil || request.draftId == "new")
        if let owner = request.draftId, owner != key, !legacyProjectless { return false }

        // Older versions put the remote target of the global draft only in its saved request.
        if hasPointer, key == "new", legacyProjectless, draft.projectID != nil { return true }
        guard (request.targetServerId ?? "") == serverID else { return false }
        if projectID == nil && draft.projectID != "" { return false }
        if request.draftId == key { return true }

        // Old requests lacked a draft ID. An explicit pointer establishes ownership. To recover
        // without one, also require the original server and unsent text to match.
        if hasPointer { return true }
        return request.body.backendId != .chat && request.body.initialMessage?.text == draft.text
    }
}

/// Tracks in-flight shell discovery/creation from `NewTaskView` with automatic cancellation on page exit.
@MainActor @Observable
final class NewSessionShellState {
    var isPresented = false
    private(set) var opening = false
    private(set) var terminalID: String?
    @ObservationIgnored private var task: Task<Void, Never>?

    func start(workbench: Workbench, project: Project, serverID: String, stillMatches: @escaping @MainActor () -> Bool) {
        guard !opening else { return }
        task?.cancel()
        opening = true
        task = Task {
            defer { opening = false; task = nil }
            do {
                let id = try await NewSessionShellOpener.openShell(workbench: workbench, project: project, serverID: serverID)
                guard !Task.isCancelled, stillMatches() else { return }
                terminalID = id
                isPresented = true
            } catch is CancellationError {} catch {
                guard !Task.isCancelled else { return }
                RiffetToastCenter.shared.error(error.riffetMessage)
            }
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
        opening = false
    }
}

/// Finds an active shell terminal matching `(project.id, project.cwd)` on the target server or opens a new one
/// (matching Android `ProjectHome.kt` `openShell()`).
enum NewSessionShellOpener {
    @MainActor
    static func openShell(workbench: Workbench, project: Project, serverID: String) async throws -> String {
        guard let client = workbench.apiForServer(serverID) else {
            throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet))
        }
        let existing = try await client.terminals().first { pane in
            pane.kind == .shell && pane.state != .exited && pane.projectId == project.id && pane.cwd == project.cwd
        }
        if let existing { return existing.id }
        return try await client.createShellTerminal(projectId: project.id, title: nil).id
    }
}

/// The mark, the line with the card, and what hangs below, in a page at least one viewport tall. The
/// line and the card are centred on their own, so what is below them never moves them; the room
/// above holds the mark, up to 104pt, hidden when under 56pt or while folded away.
struct NewTaskLayout: Layout {
    var minHeight: CGFloat
    var markShown: Bool
    var tablet = false
    private func heights(_ width: CGFloat, _ subviews: Subviews) -> (anchor: CGFloat, below: CGFloat) {
        let proposal = ProposedViewSize(width: width, height: nil)
        return (subviews[1].sizeThatFits(proposal).height, subviews[2].sizeThatFits(proposal).height)
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 0
        let (anchor, below) = heights(width, subviews)
        let top = max(0, (minHeight - anchor) / 2)
        return CGSize(width: width, height: max(minHeight, top + anchor + below))
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (anchor, below) = heights(bounds.width, subviews)
        let top = max(0, (minHeight - anchor) / 2)
        let room = top - 24
        let side = markShown && room >= 56 ? min(104, room) : 0
        let markTop = tablet ? max(0, top - side - RiffetMetrics.groupGap) : (top - side) / 2
        subviews[0].place(at: CGPoint(x: bounds.midX, y: bounds.minY + markTop), anchor: .top,
                          proposal: ProposedViewSize(width: side, height: side))
        subviews[1].place(at: CGPoint(x: bounds.minX, y: bounds.minY + top), anchor: .topLeading,
                          proposal: ProposedViewSize(width: bounds.width, height: anchor))
        subviews[2].place(at: CGPoint(x: bounds.minX, y: bounds.minY + top + anchor), anchor: .topLeading,
                          proposal: ProposedViewSize(width: bounds.width, height: below))
    }
}
