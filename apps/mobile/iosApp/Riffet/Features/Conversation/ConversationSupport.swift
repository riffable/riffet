import SwiftUI
import UIKit
import RiffetKit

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

    @MainActor
    static func items(session: Session, catalog: NativeBackendCatalogEntry?, workbench: Workbench,
                      assistant: Bool, supportsTerminal: Bool) -> [NativeSlashItem] {
        let caps = catalog?.capabilities
        var items = slashItems(
            supportsPlan: caps?.modes.contains(where: { $0.id.lowercased() == "plan" }) == true,
            hasContext: workbench.context != nil,
            supportsDiff: session.agentID != AgentID.chat && !assistant && workbench.project(session.projectId) != nil,
            supportsTerminal: supportsTerminal,
            supportsPermissions: session.agentID != AgentID.chat
                && caps?.supportsPermissionSelection == true
                && !(caps?.permissions.isEmpty ?? true),
            supportsUsage: caps?.supportsUsage?.boolValue == true,
            supportsMcp: caps?.supportsMcpQuery?.boolValue == true
        )
        if let catalog, catalog.capabilities.supportsModelSelection,
           fastSelection(catalog: catalog.models, selection: session.model ?? catalog.defaultModel, args: "") != nil {
            items.append(NativeSlashItem(name: "fast", description: String(localized: "切换快速模式（用量更高）", bundle: .riffet),
                                         hint: "[on|off]", kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        if caps?.supportsDiscussion?.boolValue == true, session.origin?.kind != "discussion", !assistant {
            items.append(NativeSlashItem(name: "btw", description: String(localized: "针对最近的回答另开讨论", bundle: .riffet),
                                         hint: String(localized: "问题", bundle: .riffet), kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        return items
    }

    static func slashItems(
        supportsPlan: Bool,
        hasContext: Bool,
        supportsDiff: Bool,
        supportsTerminal: Bool,
        supportsPermissions: Bool = false,
        supportsUsage: Bool = false,
        supportsMcp: Bool = false
    ) -> [NativeSlashItem] {
        var items: [NativeSlashItem] = [
            NativeSlashItem(name: "model", description: String(localized: "切换模型与参数", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil),
            NativeSlashItem(name: "status", description: String(localized: "查看会话详情", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil),
            NativeSlashItem(name: "rename", description: String(localized: "重命名当前会话", bundle: .riffet), hint: String(localized: "新标题", bundle: .riffet), kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil),
        ]
        if supportsPlan {
            items.append(NativeSlashItem(name: "plan", description: String(localized: "切换规划模式", bundle: .riffet), hint: "off", kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        if supportsPermissions {
            items.append(NativeSlashItem(name: "permissions", description: String(localized: "权限模式", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        if hasContext {
            items.append(NativeSlashItem(name: "context", description: String(localized: "查看上下文用量", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        if supportsUsage {
            items.append(NativeSlashItem(name: "usage", description: String(localized: "账号额度", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        if supportsMcp {
            items.append(NativeSlashItem(name: "mcp", description: String(localized: "MCP 服务", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        items.append(NativeSlashItem(name: "skills", description: String(localized: "会话技能", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        items.append(NativeSlashItem(name: "help", description: String(localized: "可用命令", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        if supportsDiff {
            items.append(NativeSlashItem(name: "diff", description: String(localized: "查看项目变更", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
        }
        if supportsTerminal {
            items.append(NativeSlashItem(name: "terminal", description: String(localized: "打开会话终端", bundle: .riffet), hint: nil, kind: "command", path: nil, result: nil, goal: nil, autoCompact: nil))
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

    struct WorkingFooterState: Hashable {
        let label: String
        let startedAt: Date?
        let showSpeed: Bool
    }

    @MainActor
    static func workingFooter(
        workbench: Workbench,
        sessionID: String,
        session: Session?,
        catalog: NativeBackendCatalogEntry?,
        resuming: Bool,
        liveInteraction: NativeInteraction?
    ) -> WorkingFooterState? {
        guard workbench.selected?.id == sessionID else { return nil }
        let control = workbench.connection is RiffetConnectionStateLive ? workbench.control : nil
        let turn = control?.activeTurn
        if workbench.sendState.interrupting || turn?.phase == "stopping" {
            return WorkingFooterState(label: String(localized: "停止中", bundle: .riffet), startedAt: nil, showSpeed: false)
        }
        let runs = workbench.runs
        let activeRun = runs.last { $0.state == .running || $0.state == .queued }
        let startedAt = activeRun.flatMap { ServerTime.date($0.createdAt) ?? ServerTime.date($0.updatedAt) }
            ?? session?.activeSince.flatMap(ServerTime.date)
        let standing = activeRun?.native?.standing?.status
        if standing == .resuming || activeRun?.native?.stage == "resuming" || resuming {
            return WorkingFooterState(label: String(localized: "正在恢复会话", bundle: .riffet), startedAt: startedAt, showSpeed: false)
        }
        if standing == .sending || activeRun?.native?.stage == "sending" {
            return WorkingFooterState(label: String(localized: "正在发送", bundle: .riffet), startedAt: nil, showSpeed: false)
        }
        let compacting = workbench.status?.activity?.compacting == true || workbench.dock.compacting
        if compacting {
            let hasRow = (workbench.grouping?.items ?? []).contains { item in
                guard let activity = (item as? TimelineItemActivity)?.activity else { return false }
                return activity.kind == .compaction && (activity.status == .running || activity.status == .stopping)
            }
            return hasRow ? nil : WorkingFooterState(label: String(localized: "正在压缩上下文", bundle: .riffet), startedAt: startedAt, showSpeed: false)
        }
        // Cached rows may be on screen before Hello. Use the running state already shown
        // in the session list so the live progress label replaces a row of the same height.
        let openingRun = workbench.status == nil && session?.state == .running
            && (workbench.connection is RiffetConnectionStateConnecting || workbench.isConnected)
        let busy = control == nil ? (workbench.status?.phase == .busy || openingRun) : turn != nil && turn?.phase != "attention"
        guard busy, liveInteraction == nil else { return nil }
        let agent = catalog?.label ?? session.map { workbench.agentLabel($0.agentID, serverID: workbench.serverOf($0.id)) }
        let progressTitle = L10n.shared.turnProgressTitle(kind: turn?.progress?.kind, agent: agent)
        return WorkingFooterState(
            label: progressTitle ?? String(localized: "正在处理", bundle: .riffet),
            startedAt: startedAt,
            showSpeed: progressTitle == nil && workbench.connection is RiffetConnectionStateLive
        )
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
        workingFooter(
            workbench: workbench, sessionID: sessionID, session: session,
            catalog: catalog, resuming: resuming, liveInteraction: liveInteraction
        )?.label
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
        available: () -> [NativeSlashItem],
        openQuery: (ConversationSlashQuery) -> Void,
        openModel: () -> Void,
        openDetails: () -> Void,
        openDiff: () -> Void,
        openTerminal: () -> Void,
        openRename: () -> Void
    ) -> Bool {
        if let query = ConversationSlashQuery(rawValue: cmd), available().contains(where: { $0.name == cmd }) {
            openQuery(query)
            return true
        }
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

/// Toasts clear the persistent composer dock and any floating overlay above it; reading their heights
/// here keeps the page itself from re-running as either grows.
struct ComposerToastClearance: ViewModifier {
    let height: ConversationComposerHeight
    let floatingAbove: ConversationComposerHeight
    func body(content: Content) -> some View { content.riffetToastClearance(height.value + floatingAbove.value) }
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
            activeInteraction: String?,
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
            marksRevision: Int = 0,
            agentCallsRevision: Int = 0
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
            fp.combine(agentCallsRevision)
            fp.combine(find?.key); fp.combine(find?.value)
            fp.combine(activeInteraction)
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

/// Bottom-of-transcript working indicator unified with Web (`WorkingIndicator`) and Android
/// (`WorkingIndicator.kt`): pulsing accent liveness dot, status label, live elapsed clock, and
/// rolling `tok/s` output speed.
struct ConversationWorkingRow: View {
    let label: String
    let startedAt: Date?
    let speed: SpeedTag?
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulsing = false

    var body: some View {
        HStack(spacing: TranscriptRowMetrics.iconGap) {
            Circle()
                .fill(palette.accent)
                .frame(width: TranscriptRowMetrics.dotSize, height: TranscriptRowMetrics.dotSize)
                .opacity(reduceMotion ? 1 : (pulsing ? 0.35 : 1))
                .frame(width: TranscriptRowMetrics.iconSlot)
            HStack(spacing: 0) {
                Text(label)
                    .riffetFont(.label, weight: .medium)
                    .foregroundStyle(palette.fg2)
                    .lineLimit(1)
                if let startedAt {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        let seconds = max(0, Int64(context.date.timeIntervalSince(startedAt)))
                        if seconds > 0 {
                            Text(" · " + formatElapsed(seconds: seconds))
                                .riffetFont(.caption)
                                .monospacedDigit()
                                .foregroundStyle(palette.fg4)
                        }
                    }
                }
                if let speed {
                    Text(" · " + speed.label)
                        .riffetFont(.caption)
                        .monospacedDigit()
                        .foregroundStyle(palette.fg4)
                }
            }
            .lineLimit(1)
            Spacer(minLength: 0)
        }
        .frame(minHeight: TranscriptRowMetrics.rowHeight)
        .onAppear {
            guard !reduceMotion else { return }
            // perf-rules: allow 仅在活跃运行底行渲染，回合结束即卸载
            withAnimation(.easeInOut(duration: 1.05).repeatForever(autoreverses: true)) {
                pulsing = true
            }
        }
        .onDisappear { pulsing = false }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityIdentifier("conversationWorking")
    }
}

// MARK: - Local slash queries (/help /skills /mcp /usage /permissions)

enum ConversationSlashQuery: String, Identifiable {
    case help, skills, mcp, usage, permissions
    var id: String { rawValue }
}

/// The workbench-local query sheets, ported from web `ConversationQueries.tsx`. Each reads the
/// session's owning server (`Workbench.apiForServer(serverOf:)`), never the entry API.
struct ConversationSlashQuerySheet: View {
    let kind: ConversationSlashQuery
    let session: Session
    let workbench: Workbench
    let catalog: NativeBackendCatalogEntry?
    let extraCommands: [NativeSlashItem]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                switch kind {
                case .help:
                    SlashQueryDirectory(skills: false, session: session, workbench: workbench, extraCommands: extraCommands)
                case .skills:
                    SlashQueryDirectory(skills: true, session: session, workbench: workbench, extraCommands: [])
                case .mcp:
                    SlashMcpDirectory(session: session, workbench: workbench)
                case .usage:
                    SlashUsageView(session: session, workbench: workbench, modelCatalog: catalog?.models ?? [])
                case .permissions:
                    SlashPermissionsView(session: session, workbench: workbench, catalog: catalog)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel(String(localized: "关闭", bundle: .riffet))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private var title: String {
        switch kind {
        case .help: String(localized: "可用命令", bundle: .riffet)
        case .skills: String(localized: "会话技能", bundle: .riffet)
        case .mcp: String(localized: "MCP 服务", bundle: .riffet)
        case .usage: String(localized: "账号额度", bundle: .riffet)
        case .permissions: String(localized: "权限模式", bundle: .riffet)
        }
    }
}

private struct SlashQueryRow: Identifiable {
    let name: String
    var detail: String?
    var meta: String?
    var copy: String?
    var id: String { name }
}

private struct SlashQueryRowView: View {
    let row: SlashQueryRow
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: RiffetMetrics.floatingGap) {
            VStack(alignment: .leading, spacing: 2) {
                Text(row.name).riffetFont(.monoSmall).foregroundStyle(palette.fg).lineLimit(1)
                if let detail = row.detail, !detail.isEmpty {
                    Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let meta = row.meta, !meta.isEmpty {
                Text(meta).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
            }
            if row.copy != nil {
                Button { copy() } label: {
                    Image(systemName: "doc.on.doc")
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "复制", bundle: .riffet))
            }
        }
        .padding(.vertical, RiffetMetrics.floatingGap / 4)
    }

    private func copy() {
        UIPasteboard.general.string = row.copy ?? row.name
        RiffetToastCenter.shared.show(String(localized: "已复制", bundle: .riffet), kind: .success)
    }
}

private struct SlashQueryStatusOverlay: View {
    let loading: Bool
    let error: String?
    let emptyMessage: String
    let onRetry: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if loading {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let error {
                VStack(spacing: 10) {
                    Text(error).riffetFont(.caption).foregroundStyle(palette.danger).multilineTextAlignment(.center)
                    Button(String(localized: "重试", bundle: .riffet)) { onRetry() }
                        .buttonStyle(.bordered)
                }
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView(emptyMessage, systemImage: "list.bullet")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(palette.bg)
    }
}

private struct SlashQueryDirectory: View {
    let skills: Bool
    let session: Session
    let workbench: Workbench
    let extraCommands: [NativeSlashItem]
    @State private var catalog: NativeSlashCatalog?
    @State private var loadError: String?
    @State private var loading = true
    @State private var retry = 0
    @State private var query = ""
    @Environment(\.palette) private var palette

    private var api: RiffetApi? { workbench.apiForServer(workbench.serverOf(session.id)) }

    private var rows: [SlashQueryRow] {
        if skills {
            return (catalog?.items ?? []).filter { $0.isSkill }.map { item in
                let disabled = session.extensionsOff?.contains("skill:\(item.name)") ?? false
                return SlashQueryRow(
                    name: "/\(item.name)",
                    detail: item.description,
                    meta: disabled ? String(localized: "已停用", bundle: .riffet) : item.hint,
                    copy: "/\(item.name)"
                )
            }
        }
        let local = extraCommands.filter { isLocalSlash(name: $0.name, args: "", catalog: catalog) }
        let localNames = Set(local.map { $0.name.lowercased() })
        let provider = (catalog?.items ?? []).filter { !$0.isSkill && !localNames.contains($0.name.lowercased()) }
        return local.map { SlashQueryRow(name: "/\($0.name)", detail: $0.description, meta: $0.hint, copy: "/\($0.name)") }
            + provider.map { SlashQueryRow(name: "/\($0.name)", detail: $0.description, meta: $0.hint, copy: "/\($0.name)") }
    }

    private var visible: [SlashQueryRow] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !needle.isEmpty else { return rows }
        return rows.filter { row in
            [row.name, row.detail ?? "", row.meta ?? ""].contains { $0.lowercased().contains(needle) }
        }
    }

    var body: some View {
        RiffetList {
            if let reason = catalog?.reason, !reason.isEmpty {
                Section {
                    Text(String(localized: "命令目录未完整加载", bundle: .riffet))
                        .riffetFont(.caption).foregroundStyle(palette.fg3)
                }
            }
            ForEach(visible) { row in SlashQueryRowView(row: row) }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                    prompt: String(localized: "搜索", bundle: .riffet))
        .overlay {
            if rows.isEmpty {
                SlashQueryStatusOverlay(
                    loading: loading,
                    error: loadError,
                    emptyMessage: skills
                        ? String(localized: "当前会话没有可用技能", bundle: .riffet)
                        : String(localized: "没有可用命令", bundle: .riffet),
                    onRetry: { retry += 1 }
                )
            }
        }
        .task(id: retry) { await load() }
    }

    private func load() async {
        guard let api else {
            loadError = String(localized: "未连接服务器", bundle: .riffet)
            loading = false
            return
        }
        loading = true
        loadError = nil
        do {
            let result = try await api.agentSlashCatalog(
                agentId: session.agentID, projectId: nil, profileId: nil, sessionId: session.id, global: false)
            try Task.checkCancellation()
            catalog = result
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { loadError = error.riffetMessage }
        }
        loading = false
    }
}

private struct SlashMcpDirectory: View {
    let session: Session
    let workbench: Workbench
    @State private var extensions: LoadedExtensions?
    @State private var loadError: String?
    @State private var loading = true
    @State private var retry = 0
    @State private var query = ""
    @Environment(\.palette) private var palette

    private var api: RiffetApi? { workbench.apiForServer(workbench.serverOf(session.id)) }

    private var rows: [SlashQueryRow] {
        guard let data = extensions else { return [] }
        let disabled = String(localized: "已停用", bundle: .riffet)
        let toolsText = { (count: Int?) -> String? in
            guard let count, count > 0 else { return nil }
            return String(localized: "\(count) 个工具", bundle: .riffet)
        }
        if let runtime = data.runtimeMcp {
            return runtime.map { item in
                let state: String
                switch item.state.lowercased() {
                case "loaded", "connected", "ready", "active": state = String(localized: "已连接", bundle: .riffet)
                case "error", "failed": state = String(localized: "连接异常", bundle: .riffet)
                case "pending", "connecting": state = String(localized: "待连接", bundle: .riffet)
                default: state = String(localized: "状态未知", bundle: .riffet)
                }
                return SlashQueryRow(
                    name: item.name,
                    detail: item.enabled?.boolValue == false ? disabled : state,
                    meta: toolsText(item.tools?.intValue)
                )
            }
        }
        return data.mcp.map { item in
            let off = session.extensionsOff?.contains("mcp:\(item.name)") ?? false
            return SlashQueryRow(name: item.name, detail: off ? disabled : nil, meta: toolsText(item.tools?.intValue))
        }
    }

    private var visible: [SlashQueryRow] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !needle.isEmpty else { return rows }
        return rows.filter { row in
            [row.name, row.detail ?? "", row.meta ?? ""].contains { $0.lowercased().contains(needle) }
        }
    }

    var body: some View {
        RiffetList {
            if let data = extensions {
                Section {
                    Text(note(data))
                        .riffetFont(.caption).foregroundStyle(palette.fg3)
                }
            }
            ForEach(visible) { row in SlashQueryRowView(row: row) }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                    prompt: String(localized: "搜索", bundle: .riffet))
        .overlay {
            if rows.isEmpty {
                SlashQueryStatusOverlay(
                    loading: loading,
                    error: loadError,
                    emptyMessage: String(localized: "没有 MCP 服务", bundle: .riffet),
                    onRetry: { retry += 1 }
                )
            }
        }
        .task(id: retry) { await load() }
    }

    private func note(_ data: LoadedExtensions) -> String {
        let scope = data.runtimeMcp != nil
            ? String(localized: "当前会话", bundle: .riffet)
            : String(localized: "启动配置", bundle: .riffet)
        guard let date = ServerTime.date(data.checkedAt) else { return scope }
        let when = date.formatted(.relative(presentation: .named))
        return "\(scope) · \(when)"
    }

    private func load() async {
        guard let api else {
            loadError = String(localized: "未连接服务器", bundle: .riffet)
            loading = false
            return
        }
        loading = true
        loadError = nil
        do {
            let result = try await api.loadedSessionExtensions(
                agentId: session.agentID, profileId: session.backendProfileId, sessionId: session.id)
            try Task.checkCancellation()
            extensions = result
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { loadError = error.riffetMessage }
        }
        loading = false
    }
}

private struct SlashUsageView: View {
    let session: Session
    let workbench: Workbench
    let modelCatalog: [ModelInfo]
    @State private var usage: NativeBackendUsage?
    @State private var loadError: String?
    @State private var loading = true
    @State private var retry = 0
    @Environment(\.palette) private var palette

    private var api: RiffetApi? { workbench.apiForServer(workbench.serverOf(session.id)) }

    var body: some View {
        Group {
            if loading && usage == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let loadError, usage == nil {
                VStack(spacing: 10) {
                    Text(loadError).riffetFont(.caption).foregroundStyle(palette.danger)
                    Button(String(localized: "重试", bundle: .riffet)) { retry += 1 }.buttonStyle(.bordered)
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let usage {
                RiffetList {
                    if let account = usage.account {
                        Section { ModelAccountUsageSummary(account: account) }
                    }
                    let modelKeys = usage.models.keys.sorted()
                    if !modelKeys.isEmpty {
                        Section(String(localized: "模型", bundle: .riffet)) {
                            ForEach(modelKeys, id: \.self) { key in
                                let status = usage.models[key]
                                HStack(spacing: RiffetMetrics.floatingGap) {
                                    Text(modelName(key)).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                                    Spacer(minLength: 8)
                                    if let label = modelUsageLabel(status), !label.isEmpty {
                                        Text(label).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                                    }
                                }
                            }
                        }
                    }
                    if usage.account == nil && modelKeys.isEmpty {
                        Section {
                            Text(String(localized: "暂无额度数据", bundle: .riffet))
                                .riffetFont(.caption).foregroundStyle(palette.fg3)
                        }
                    }
                }
            } else {
                ContentUnavailableView(String(localized: "暂无额度数据", bundle: .riffet), systemImage: "gauge")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: retry) { await load() }
    }

    private func modelName(_ key: String) -> String {
        modelCatalog.first { $0.value == key }?.name ?? key
    }

    private func load() async {
        guard let api else {
            loadError = String(localized: "未连接服务器", bundle: .riffet)
            loading = false
            return
        }
        loading = true
        loadError = nil
        do {
            let profileId = session.backendProfileId
            // Matches web ProviderUsage: a profile-scoped read is global account quota; otherwise pin the session.
            let result: NativeBackendUsage
            if let profileId {
                result = try await api.agentUsage(
                    agentId: session.agentID, projectId: nil, profileId: profileId, sessionId: nil, global: true)
            } else {
                result = try await api.agentUsage(
                    agentId: session.agentID, projectId: nil, profileId: nil, sessionId: session.id, global: false)
            }
            try Task.checkCancellation()
            usage = result
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { loadError = error.riffetMessage }
        }
        loading = false
    }
}

private struct SlashPermissionsView: View {
    let session: Session
    let workbench: Workbench
    let catalog: NativeBackendCatalogEntry?
    @State private var selected: String?
    @State private var pending = false
    @State private var error: String?
    @Environment(\.palette) private var palette

    private var api: RiffetApi? { workbench.apiForServer(workbench.serverOf(session.id)) }
    private var options: [NativeBackendOption] { catalog?.capabilities.permissions ?? [] }
    private var current: String? {
        selected ?? NativeConfigurationSummary.approval(
            status: workbench.status, agent: session.agentID, sessionApproval: session.approval)
    }

    var body: some View {
        RiffetList {
            ForEach(options, id: \.id) { option in
                Button { Task { await choose(option.id) } } label: {
                    HStack(spacing: RiffetMetrics.floatingGap) {
                        Text(NativeConfigurationSummary.permissionTitle(option.id, agent: session.agentID, label: option.label))
                            .riffetFont(.body).foregroundStyle(palette.fg)
                        Spacer(minLength: 8)
                        if current == option.id {
                            Image(systemName: "checkmark").foregroundStyle(palette.accent)
                        }
                        if pending && selected == option.id { ProgressView() }
                    }
                }
                .buttonStyle(.plain)
                .disabled(pending)
            }
            if let error {
                Section { Text(error).riffetFont(.caption).foregroundStyle(palette.danger) }
            }
        }
        .overlay {
            if options.isEmpty {
                ContentUnavailableView(String(localized: "当前会话不支持切换权限模式", bundle: .riffet), systemImage: "checkmark.shield")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func choose(_ id: String) async {
        guard let api, !pending else { return }
        pending = true
        error = nil
        do {
            _ = try await api.nativeSetApproval(id: session.id, approval: id)
            selected = id
        } catch let caught {
            if !Task.isCancelled { error = caught.riffetMessage }
        }
        pending = false
    }
}
