import SwiftUI
import RiffetKit

/// A picker sheet of the conversation's prompts (mobile.md §2.5): reads full `/outline` turns when
/// available so long sessions can jump across windows, falling back to the resident window's turns.
struct ConversationOutlineSheet: View {
    let fullTurns: [TurnOutlineV3]
    let fallbackTurns: [TurnTick]
    @Binding var query: String
    let onPickFull: (TurnOutlineV3) -> Void
    let onPickFallback: (TurnTick) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matchedFull = fullTurns.filter { turn in
            guard !needle.isEmpty else { return true }
            return (turn.preview ?? "").localizedCaseInsensitiveContains(needle)
        }
        let fallback = fallbackTurns.filter { needle.isEmpty || $0.preview.localizedCaseInsensitiveContains(needle) }
        NavigationStack {
            RiffetList {
                if !fullTurns.isEmpty {
                    ForEach(matchedFull, id: \.turnId) { turn in
                        let label = (turn.preview?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "未命名轮次", bundle: .riffet)
                        Button { onPickFull(turn) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(label).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                                if let date = ServerTime.date(turn.at) {
                                    Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale))).riffetFont(.caption).foregroundStyle(palette.fg3)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    ForEach(fallback, id: \.rowKey) { turn in
                        Button { onPickFallback(turn) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(turn.preview).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                                if let time = turn.time, let date = ServerTime.date(time) {
                                    Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale))).riffetFont(.caption).foregroundStyle(palette.fg3)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .overlay {
                if (fullTurns.isEmpty ? fallback.isEmpty : matchedFull.isEmpty) && !needle.isEmpty {
                    ContentUnavailableView.search(text: query)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: String(localized: "搜索本次会话的提问", bundle: .riffet))
            .navigationTitle(String(localized: "会话目录", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

/// Builds the workbench-local `/` command list and failed-run retry payload for `ConversationView`.
enum ConversationWorkbenchCommands {
    @MainActor
    static func retryFailedRunHandler(for session: Session, workbench: Workbench, beforeSend: @escaping () -> Void) -> ((Run) -> Void)? {
        guard session.archivedAt == nil, session.terminalHold == nil,
              workbench.serverBadge(for: session.id)?.offline != true,
              workbench.isConnected else { return nil }
        return { failedRun in
            guard failedRun.sessionId == session.id, workbench.visibleSessionID == session.id,
                  TimelineFormatKt.canRerunFailedTask(run: failedRun),
                  let payload = retryPayload(for: failedRun) else { return }
            beforeSend()
            Task { _ = await workbench.send(payload.prompt, attachments: payload.attachments, context: payload.context) }
        }
    }

    static func slashItems(
        supportsPlan: Bool,
        hasContext: Bool,
        supportsDiff: Bool,
        supportsTerminal: Bool
    ) -> [NativeSlashItem] {
        var items: [NativeSlashItem] = [
            NativeSlashItem(name: "model", description: String(localized: "切换模型与参数", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil),
            NativeSlashItem(name: "status", description: String(localized: "查看会话详情", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil),
            NativeSlashItem(name: "rename", description: String(localized: "重命名当前会话", bundle: .riffet), hint: String(localized: "新标题", bundle: .riffet), kind: "command", path: nil, result: nil, goal: nil),
        ]
        if supportsPlan {
            items.append(NativeSlashItem(name: "plan", description: String(localized: "切换规划模式", bundle: .riffet), hint: "off", kind: "command", path: nil, result: nil, goal: nil))
        }
        if hasContext {
            items.append(NativeSlashItem(name: "context", description: String(localized: "查看上下文用量", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil))
        }
        if supportsDiff {
            items.append(NativeSlashItem(name: "diff", description: String(localized: "查看项目变更", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil))
        }
        if supportsTerminal {
            items.append(NativeSlashItem(name: "terminal", description: String(localized: "打开会话终端", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil))
        }
        return items
    }

    static func retryPayload(for failedRun: Run) -> (prompt: String, attachments: [Attachment], context: [PromptContextReference])? {
        let prompt = failedRun.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = failedRun.native?.input
        let attachments = (input?.attachmentIds ?? []).map {
            Attachment(id: $0, name: $0, mimeType: "application/octet-stream", size: 0, path: "", width: nil, height: nil)
        }
        guard !prompt.isEmpty || !attachments.isEmpty else { return nil }
        let files: [PromptContextReference] = (input?.context ?? []).map {
            PromptContextReference(path: $0.path, line: $0.line, kind: nil, sessionId: nil, fromRunId: nil, title: nil)
        }
        let refs: [PromptContextReference] = (input?.references ?? []).map {
            PromptContextReference(path: "", line: nil, kind: "session", sessionId: $0.sessionId, fromRunId: $0.fromRunId, title: nil)
        }
        return (prompt, attachments, files + refs)
    }

    @MainActor
    static func workingFooterLabel(
        workbench: Workbench,
        sessionID: String,
        session: Session?,
        catalog: NativeBackendCatalogEntry?,
        resuming: Bool,
        liveInteraction: NativeInteraction?
    ) -> String? {
        guard workbench.selected?.id == sessionID else { return nil }
        let control = workbench.connection is RiffetConnectionStateLive ? workbench.control : nil
        let turn = control?.activeTurn
        if workbench.sendState.interrupting || turn?.phase == "stopping" {
            return String(localized: "停止中", bundle: .riffet)
        }
        let runs = workbench.runs
        let activeRun = runs.last { $0.state == .running || $0.state == .queued }
        let standing = activeRun?.native?.standing?.status
        if standing == .resuming || activeRun?.native?.stage == "resuming" || resuming {
            return String(localized: "正在恢复会话", bundle: .riffet)
        }
        if standing == .sending || activeRun?.native?.stage == "sending" {
            return String(localized: "正在发送", bundle: .riffet)
        }
        let compacting = workbench.status?.activity?.compacting == true || workbench.dock.compacting
        if compacting {
            let hasRow = (workbench.grouping?.items ?? []).contains { item in
                guard let activity = (item as? TimelineItemActivity)?.activity else { return false }
                return activity.kind == .compaction && (activity.status == .running || activity.status == .stopping)
            }
            return hasRow ? nil : String(localized: "正在压缩上下文", bundle: .riffet)
        }
        let busy = control == nil ? workbench.status?.phase == .busy : turn != nil && turn?.phase != "attention"
        guard busy, liveInteraction == nil else { return nil }
        let agent = catalog?.label ?? session.map { workbench.agentLabel($0.agentID, serverID: workbench.serverOf($0.id)) }
        return L10n.shared.turnProgressTitle(kind: turn?.progress?.kind, agent: agent) ?? String(localized: "正在处理", bundle: .riffet)
    }

    @MainActor
    static func handle(
        _ cmd: String,
        arg: String,
        session: Session,
        workbench: Workbench,
        catalog: NativeBackendCatalogEntry?,
        supportsDiff: Bool,
        supportsTerminal: Bool,
        openModel: () -> Void,
        openDetails: () -> Void,
        openDiff: () -> Void,
        openTerminal: () -> Void,
        openRename: () -> Void
    ) -> Bool {
        switch cmd {
        case "model":
            openModel(); return true
        case "plan":
            let modes = catalog?.capabilities.modes ?? []
            if arg.lowercased() == "off",
               let standard = modes.first(where: { $0.id.lowercased() != "plan" })?.id,
               let api = workbench.apiForServer(workbench.serverOf(session.id)) {
                Task { await workbench.perform { _ = try await api.nativeSetMode(id: session.id, mode: standard) } }
                return true
            }
            if arg.isEmpty,
               let plan = modes.first(where: { $0.id.lowercased() == "plan" })?.id,
               let api = workbench.apiForServer(workbench.serverOf(session.id)) {
                Task { await workbench.perform { _ = try await api.nativeSetMode(id: session.id, mode: plan) } }
                return true
            }
            openModel(); return true
        case "context", "status", "details":
            openDetails(); return true
        case "diff":
            guard supportsDiff else { return false }
            openDiff(); return true
        case "terminal":
            guard supportsTerminal else { return false }
            openTerminal(); return true
        case "rename":
            if !arg.isEmpty { Task { await workbench.update(session, title: arg) } } else { openRename() }
            return true
        default:
            return false
        }
    }
}

/// Toasts clear the composer; reading its height here keeps the page itself from re-running as it grows.
struct ComposerToastClearance: ViewModifier {
    let height: ConversationComposerHeight
    func body(content: Content) -> some View { content.riffetToastClearance(height.value) }
}

/// Leaves the page when its conversation is deleted. `dismiss` changes whenever the navigation around
/// the page does (keyboard, sheets, pushes); read here, those changes do not re-run the page.
struct DismissOnRemoval: ViewModifier {
    let workbench: Workbench
    let sessionID: String
    @Environment(\.dismiss) private var dismiss
    func body(content: Content) -> some View {
        content.onChange(of: workbench.removal) { _, removal in if removal?.ids.contains(sessionID) == true { dismiss() } }
    }
}

/// Whether the page is on screen, read after the update that showed it. Not observed.
final class PagePresence {
    var shown = false
}

    /// The rows of earlier `transcriptRows` passes, by id, plus a whole-pass cache keyed by every input
    /// that can affect row output. Unrelated UI state changes (opening sheets/menus, typing) return the
    /// cached rows in O(1) without re-running `ConversationRenderPlan.entries`.
    final class TranscriptRowCache {
        typealias Entry = (top: CGFloat, row: ConversationTranscriptList.Row)
        private var scope = ""
        private var rows: [String: Entry] = [:]
        private var lastFingerprint: Int?
        private(set) var cachedRows: [ConversationTranscriptList.Row] = []
        private(set) var cachedEntries: [ConversationRenderPlan.Entry] = []
        private(set) var token = 0

        func fingerprint(
            presentation: TimelinePresentation?,
            readingAbove: Bool,
            focusedRow: String?,
            expanded: [String: Bool],
            find: (key: String, value: ConversationFindHighlight)?,
            docked: String?,
            workingLabel: String?,
            working: Bool,
            agents: Int,
            workflows: Int,
            loadingNewer: Bool,
            newerError: String?,
            supportsTerminal: Bool,
            environment: AnyHashable,
            blockage: SessionBlockage?,
            records: [ConversationInteractionLedger.Record],
            disclosureVersion: Int = 0,
            toolRunVersion: Int = 0,
            marksRevision: Int = 0
        ) -> Int {
            var fp = Hasher()
            fp.combine(presentation.map { ObjectIdentifier($0) })
            fp.combine(presentation?.requestedRefreshRevision ?? -1)
            fp.combine(presentation?.criticalRefreshRevision ?? -1)
            fp.combine(readingAbove)
            fp.combine(focusedRow)
            fp.combine(expanded)
            fp.combine(disclosureVersion)
            fp.combine(toolRunVersion)
            fp.combine(marksRevision)
            fp.combine(find?.key); fp.combine(find?.value)
            fp.combine(docked)
            fp.combine(workingLabel)
            fp.combine(working)
            fp.combine(agents); fp.combine(workflows)
            fp.combine(loadingNewer)
            fp.combine(newerError)
            fp.combine(supportsTerminal)
            fp.combine(environment)
            fp.combine(blockage?.id); fp.combine(blockage?.reason); fp.combine(blockage?.operation); fp.combine(blockage?.deadline)
            fp.combine(blockage?.target?.runId); fp.combine(blockage?.target?.nativeTurnId)
            fp.combine(records.count)
            for r in records { fp.combine(r.id); fp.combine(r.interaction.revision); fp.combine(r.waiting); fp.combine(r.confirmed); fp.combine(r.result); fp.combine(r.afterRow) }
            return fp.finalize()
        }

        func hit(fingerprint: Int) -> [ConversationTranscriptList.Row]? {
            guard lastFingerprint == fingerprint, !cachedRows.isEmpty else { return nil }
            return cachedRows
        }

        func store(fingerprint: Int, rows: [ConversationTranscriptList.Row], entries: [ConversationRenderPlan.Entry]) {
            lastFingerprint = fingerprint
            cachedRows = rows
            cachedEntries = entries
            token &+= 1
        }

        func begin(scope: String) {
            guard scope != self.scope else { return }
            self.scope = scope
            rows.removeAll()
            lastFingerprint = nil
            cachedRows = []
            cachedEntries = []
        }
        func row(_ id: String) -> Entry? { rows[id] }
        func keep(_ id: String, _ entry: Entry) { rows[id] = entry }
        func end(keeping current: [ConversationTranscriptList.Row]) {
            guard rows.count > current.count + current.count / 4 + 16 else { return }
            let ids = Set(current.map(\.id))
            rows = rows.filter { ids.contains($0.key) }
        }
    }
