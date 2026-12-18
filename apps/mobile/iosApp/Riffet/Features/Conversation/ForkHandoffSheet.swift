import SwiftUI
import RiffetKit

/// Fork vs handoff from the conversation details panel (Android `ForkHandoffMode` / `ForkHandoffSheet`).
enum ForkHandoffMode: String, CaseIterable, Identifiable {
    case fork
    case handoff
    var id: String { rawValue }

    var title: String {
        switch self {
        case .fork: return String(localized: "另开会话", bundle: .riffet)
        case .handoff: return String(localized: "交接会话", bundle: .riffet)
        }
    }
}

/// Target Agent + optional model, and for handoff the generated brief preview. Mirrors web's HandoffDialog:
/// another Agent is the default for handoff, the source Agent for a fork.
struct ForkHandoffSheet: View {
    let workbench: Workbench
    let session: Session
    let mode: ForkHandoffMode
    /// A turn in flight keeps changing what the brief describes; the server refuses the launch too.
    let working: Bool
    let onDismiss: () -> Void
    let onLaunched: (Session) -> Void

    @Environment(\.palette) private var palette
    @State private var backends: [NativeBackendCatalogEntry]?
    @State private var loadError: String?
    @State private var target: String?
    @State private var model: String?
    @State private var goal = ""
    @State private var draft: HandoffDraft?
    @State private var draftText = ""
    @State private var generating = false
    @State private var busy = false
    @State private var error: String?
    @State private var showingModels = false
    @State private var clientSessionID = UUID().uuidString
    @State private var commandID = UUID().uuidString
    @State private var generationTask: Task<Void, Never>?
    @State private var generationToken = 0

    private var serverID: String { workbench.serverOf(session.id) }
    private var api: RiffetApi? { workbench.apiForServer(serverID) }
    private var sourceBackend: String { session.agentID }
    private var targetEntry: NativeBackendCatalogEntry? { backends?.first { $0.agent == target } }
    private var targetReady: Bool { targetEntry?.available == true }
    private var hasDraft: Bool { draft != nil }
    private var canGenerate: Bool { mode == .handoff && targetReady && !busy && !working }
    private var canSubmit: Bool {
        targetReady && !generating && !busy && !working
            && (mode == .fork || (hasDraft && !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
    }

    private var sourceLabel: String { workbench.agentLabel(session.agentID, serverID: serverID) }
    private var workingHint: String {
        switch mode {
        case .fork: return String(localized: "\(sourceLabel) 还在运行，先停止当前任务再另开。", bundle: .riffet)
        case .handoff: return String(localized: "\(sourceLabel) 还在运行，先停止当前任务再交接。", bundle: .riffet)
        }
    }
    private var busyHint: String {
        switch mode {
        case .fork: return String(localized: "先停止当前任务再另开", bundle: .riffet)
        case .handoff: return String(localized: "先停止当前任务再交接", bundle: .riffet)
        }
    }
    private var draftFailed: String { String(localized: "无法生成交接摘要", bundle: .riffet) }
    private var launchFailed: String {
        switch mode {
        case .fork: return String(localized: "无法另开会话", bundle: .riffet)
        case .handoff: return String(localized: "无法交接会话", bundle: .riffet)
        }
    }
    private var handoffDoneMessage: String? {
        (targetEntry?.label).flatMap { $0.isEmpty ? nil : String(localized: "已交接给 \($0)", bundle: .riffet) }
    }

    var body: some View {
        NavigationStack {
            RiffetList(inSheet: true) {
                Section {
                    backendRows
                }
                if let entry = targetEntry, !entry.models.isEmpty {
                    Section {
                        Button { showingModels = true } label: {
                            HStack {
                                Text(String(localized: "模型", bundle: .riffet)).riffetFont(.body).foregroundStyle(palette.fg)
                                Spacer(minLength: RiffetMetrics.floatingGap)
                                Text(modelDisplay(entry)).riffetFont(.body).foregroundStyle(palette.fg3)
                                Image(systemName: "chevron.right").riffetFont(.caption).foregroundStyle(palette.fg3)
                            }
                        }
                        .buttonStyle(.plain)
                        .disabled(!targetReady || busy || generating)
                    }
                }
                if mode == .handoff {
                    Section(header: Text(String(localized: "后续任务", bundle: .riffet)).riffetFont(.caption)) {
                        editor(text: $goal, placeholder: String(localized: "先确认现状和未完成的部分，然后继续完成它", bundle: .riffet), height: 76)
                    }
                    if let draft {
                        Section(header: Text(String(localized: "交接摘要", bundle: .riffet)).riffetFont(.caption),
                                footer: Text(originText(draft)).riffetFont(.caption).foregroundStyle(palette.fg3)) {
                            editor(text: $draftText, placeholder: "", height: 220)
                        }
                    }
                }
                if working {
                    Section { RiffetNotice(kind: .warning, message: workingHint) }
                }
                if let error {
                    Section { RiffetNotice(kind: .error, message: error) }
                }
            }
            .navigationTitle(mode.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "取消", bundle: .riffet)) { onDismiss() }
                        .disabled(busy)
                }
            }
            .safeAreaInset(edge: .bottom) { footer }
            .navigationDestination(isPresented: $showingModels) {
                if let entry = targetEntry { modelList(entry) }
            }
        }
        .presentationDetents(mode == .handoff ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: session.id) { await loadBackends() }
        .onDisappear { generationTask?.cancel() }
    }

    // MARK: Targets

    @ViewBuilder private var backendRows: some View {
        if let backends {
            if backends.isEmpty {
                Text(String(localized: "没有可用的 Agent", bundle: .riffet))
                    .riffetFont(.body).foregroundStyle(palette.fg3)
            } else {
                ForEach(backends, id: \.agent) { entry in
                    backendRow(entry)
                }
            }
        } else {
            HStack(spacing: RiffetMetrics.groupGap) {
                ProgressView()
                Text(String(localized: "正在读取可用 Agent…", bundle: .riffet))
                    .riffetFont(.body).foregroundStyle(palette.fg3)
            }
        }
        if let loadError {
            Text(loadError).riffetFont(.caption).foregroundStyle(palette.danger)
        }
    }

    private func backendRow(_ entry: NativeBackendCatalogEntry) -> some View {
        let selected = entry.agent == target
        return Button {
            if target != entry.agent { model = nil }
            target = entry.agent
            error = nil
        } label: {
            HStack(spacing: RiffetMetrics.groupGap) {
                AgentGlyph(agent: entry.agent, size: 20)
                    .environment(\.agentServer, serverID)
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.label).riffetFont(.body).foregroundStyle(entry.available ? palette.fg : palette.fg3)
                    if !entry.available, let reason = entry.reason, !reason.isEmpty {
                        Text(reason).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(2)
                    }
                }
                Spacer(minLength: RiffetMetrics.floatingGap)
                if selected {
                    Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!entry.available || busy || generating)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func modelDisplay(_ entry: NativeBackendCatalogEntry) -> String {
        let selected = model ?? (entry.agent == sourceBackend ? session.model : nil)
        guard let model = selected, !model.isEmpty else { return String(localized: "默认", bundle: .riffet) }
        return modelLabel(catalog: entry.models, value: model).emptyIfBlank ?? model
    }

    @ViewBuilder private func modelList(_ entry: NativeBackendCatalogEntry) -> some View {
        RiffetList(inSheet: true) {
            Section {
                modelRow(title: String(localized: "默认", bundle: .riffet), selected: model == nil) { model = nil }
                ForEach(entry.models, id: \.value) { info in
                    modelRow(title: info.name.isEmpty ? info.value : info.name, selected: model == info.value) {
                        model = info.value
                        showingModels = false
                    }
                }
            }
        }
        .navigationTitle(String(localized: "模型", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func modelRow(title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(title).riffetFont(.body).foregroundStyle(palette.fg)
                Spacer(minLength: RiffetMetrics.floatingGap)
                if selected {
                    Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: Editor + footer

    private func editor(text: Binding<String>, placeholder: String, height: CGFloat) -> some View {
        ZStack(alignment: .topLeading) {
            if text.wrappedValue.isEmpty && !placeholder.isEmpty {
                Text(placeholder).riffetFont(.body).foregroundStyle(palette.fg3)
                    .padding(.top, RiffetMetrics.floatingGap).padding(.leading, RiffetMetrics.floatingGap / 2)
            }
            TextEditor(text: text)
                .riffetFont(.body).foregroundStyle(palette.fg).tint(palette.accent)
                .scrollContentBackground(.hidden)
        }
        .frame(height: height)
        .disabled(busy || generating)
    }

    private var footer: some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            if generating || busy { ProgressView() }
            Spacer(minLength: 0)
            footerActions
        }
        .padding(.horizontal, RiffetMetrics.pageInset)
        .padding(.vertical, RiffetMetrics.groupGap)
        .background(palette.bg)
    }

    @ViewBuilder private var footerActions: some View {
        switch mode {
        case .fork:
            primaryButton(String(localized: "另开", bundle: .riffet), disabled: !canSubmit) { Task { await launch() } }
        case .handoff:
            if hasDraft {
                Button(String(localized: "重新生成", bundle: .riffet)) { Task { await generateDraft() } }
                    .buttonStyle(.bordered).disabled(!canGenerate)
                primaryButton(String(localized: "交接", bundle: .riffet), disabled: !canSubmit) { Task { await launch() } }
            } else {
                primaryButton(String(localized: "生成", bundle: .riffet), disabled: !canGenerate) { Task { await generateDraft() } }
            }
        }
    }

    private func primaryButton(_ title: String, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) { Text(title).riffetFont(.label) }
            .buttonStyle(.borderedProminent).tint(palette.primary).foregroundStyle(palette.primaryFg)
            .disabled(disabled)
    }

    // MARK: Data

    private func loadBackends() async {
        let cached = workbench.backends(for: serverID)
        if !cached.isEmpty { backends = cached }
        guard let api else {
            backends = []
            loadError = String(localized: "无法读取 Agent 列表", bundle: .riffet)
            return
        }
        do {
            let fetched = try await api.backends()
            backends = fetched
            if target == nil {
                let available = fetched.filter(\.available)
                let preferred: NativeBackendCatalogEntry? = switch mode {
                case .handoff:
                    available.first { $0.agent != sourceBackend } ?? available.first
                case .fork:
                    available.first { $0.agent == sourceBackend } ?? available.first
                }
                target = preferred?.agent
            }
        } catch {
            loadError = error.riffetMessage
        }
    }

    private func makeTarget(_ entry: NativeBackendCatalogEntry) -> LaunchTarget {
        let source = entry.agent == sourceBackend ? session : nil
        return LaunchTarget(backendId: entry.backendId, backendProfileId: source?.backendProfileId,
                            model: model ?? source?.model, mode: source?.mode, approval: source?.approval,
                            agentId: entry.agentId)
    }

    private func generateDraft() async {
        guard let api, let entry = targetEntry, canGenerate else { return }
        generationTask?.cancel()
        generationToken += 1
        let token = generationToken
        error = nil
        generating = true
        generationTask = Task {
            do {
                let goalText = goal.trimmingCharacters(in: .whitespacesAndNewlines)
                let result = try await api.handoffDraft(sessionId: session.id, target: makeTarget(entry),
                                                         goal: goalText.isEmpty ? nil : goalText)
                if Task.isCancelled || token != generationToken { return }
                draft = result
                draftText = result.text
            } catch {
                if Task.isCancelled || token != generationToken { return }
                self.error = failureText(error, fallback: draftFailed)
            }
            if token == generationToken { generating = false }
        }
        await generationTask?.value
    }

    private func launch() async {
        guard let api, let entry = targetEntry, canSubmit else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            if mode == .handoff {
                let result = try await api.handoffSession(
                    sessionId: session.id, clientSessionId: clientSessionID, commandId: commandID,
                    target: makeTarget(entry), note: nil, text: draftText)
                if let message = handoffDoneMessage { RiffetToastCenter.shared.show(message, kind: .success) }
                guard workbench.visibleSessionID == session.id else { return }
                workbench.store.applySession(session: result.session)
                onLaunched(result.session)
            } else {
                let result = try await api.forkSession(
                    sessionId: session.id, clientSessionId: clientSessionID, commandId: commandID,
                    runId: nil, target: entry.agent == sourceBackend && model == nil ? nil : makeTarget(entry),
                    isolate: false, note: nil)
                guard workbench.visibleSessionID == session.id else { return }
                workbench.store.applySession(session: result.session)
                onLaunched(result.session)
            }
        } catch {
            self.error = failureText(error, fallback: launchFailed)
        }
    }

    private func failureText(_ error: Error, fallback: String) -> String {
        if let http = (error as NSError).userInfo["KotlinException"] as? RiffetHttpException,
           http.code == "SESSION_BUSY" {
            return busyHint
        }
        let message = error.riffetMessage
        return message.isEmpty ? fallback : message
    }

    private func originText(_ draft: HandoffDraft) -> String {
        if let by = draft.generatedBy {
            return String(localized: "由 \(by.profileName) · \(by.model) 生成", bundle: .riffet)
        }
        if let reason = draft.fallbackReason, !reason.isEmpty {
            return String(localized: "摘要模型不可用，已改用对话记录：\(reason)", bundle: .riffet)
        }
        return String(localized: "由对话记录拼成", bundle: .riffet)
    }
}

private extension String {
    var emptyIfBlank: String? { isEmpty ? nil : self }
}
