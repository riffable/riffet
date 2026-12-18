import GameController
import Observation
import os
import SwiftTerm
import SwiftUI
import RiffetKit
import UniformTypeIdentifiers

private enum TerminalOsc52Policy: String {
    case ask, allow, deny

    static let key = "riffet.ios.terminal-osc52-policy"
    static var current: Self {
        UserDefaults.standard.string(forKey: key).flatMap(Self.init(rawValue:)) ?? .ask
    }
}

struct TerminalPage: View {
    let workbench: Workbench
    let projectID: String
    var sessionID: String? = nil
    var terminalID: String? = nil
    @Environment(\.scenePhase) private var phase
    @Environment(\.palette) private var palette
    @AppStorage(TerminalOsc52Policy.key) private var terminalOsc52Policy = TerminalOsc52Policy.ask
    @State private var controller = IOSTerminalController()
    @State private var terminals: [TerminalInfo] = []
    private enum Panel: String, Identifiable {
        case history, processes
        var id: String { rawValue }
    }
    @State private var panel: Panel?
    @State private var selectedID: String?
    @State private var error: String?
    @State private var busy = false
    @State private var agentWritableBusy = false
    @State private var terminate = false
    @State private var backgroundGraceTask: Task<Void, Never>?
    @State private var backgroundTaskID: UIBackgroundTaskIdentifier = .invalid

    private var selected: TerminalInfo? { terminals.first { $0.id == selectedID } }

    var body: some View {
        VStack(spacing: 0) {
            if selectedID != nil {
                statusNotice
                if controller.pasting || (controller.live && !controller.hasFailure) {
                    HStack {
                        if controller.pasting { ProgressView().controlSize(.small) }
                        Spacer()
                        if controller.live { Text(controller.hasControl ? "由此 iPhone 控制" : "输入会接管终端").riffetFont(.caption).foregroundStyle(palette.fg3) }
                    }.padding(.horizontal, RiffetMetrics.pageInset).padding(.vertical, 8)
                }
            } else if let error {
                RiffetNotice(kind: .error, message: error, boxed: true).padding(RiffetMetrics.pageInset)
            }
            if let id = selectedID {
                IOSTerminalSurface(controller: controller, terminalID: id).id(id)
                    // The terminal's own background runs on under the home indicator, so no band of the page shows.
                    .background { if let background = controller.background { Color(uiColor: background).ignoresSafeArea(edges: .bottom) } }
                    .overlay(alignment: .bottomTrailing) {
                        if !controller.atBottom {
                            JumpToLatestButton(label: String(localized: "回到最新输出", bundle: .riffet)) {
                                controller.scrollToLatest()
                            }
                            .padding(.trailing, RiffetMetrics.floatingGap)
                            .padding(.bottom, RiffetMetrics.terminalInset)
                            .transition(.opacity)
                        }
                    }
                    .animation(RiffetMotion.effects, value: controller.atBottom)
            } else if busy { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
            else if let sessionID {
                ContentUnavailableView {
                    Label("没有终端", systemImage: "terminal")
                } actions: {
                    Button("重新打开 Agent") { Task { await reopen(sessionID) } }
                        .disabled(busy || workbench.api == nil || workbench.listedSession(sessionID)?.archivedAt != nil)
                }
            } else {
                ContentUnavailableView {
                    Label("没有终端", systemImage: "terminal")
                } description: { Text("Shell 在 Mac 上运行。离开此页面后进程继续运行。") } actions: {
                    Button("新建 Shell") { Task { await create() } }.disabled(busy)
                }
            }
        }
        .navigationTitle(selected?.title.isEmpty == false ? selected!.title : String(localized: "终端", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
        .toolbarTitleMenu {
            // Switching is only a choice with a second terminal to switch to.
            if sessionID == nil, terminals.count > 1 {
                Picker("终端", selection: $selectedID) {
                    ForEach(terminals, id: \.id) { terminal in Text(terminal.title.isEmpty ? (terminal.kind == .shell ? "Shell" : String(localized: "Agent 终端", bundle: .riffet)) : terminal.title).tag(Optional(terminal.id)) }
                }
            }
        }
        .toolbar(.hidden, for: .bottomBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if selectedID != nil {
                    if controller.live {
                        Button(controller.hasControl ? "释放控制权" : "接管终端", systemImage: controller.hasControl ? "hand.raised.slash" : "hand.raised") { controller.control() }
                    }
                    Button("键盘", systemImage: "keyboard") { controller.toggleKeyboard() }.disabled(!controller.live)
                }
                Menu {
                    Section {
                        if sessionID == nil { Button("新建 Shell", systemImage: "plus") { Task { await create() } }.disabled(busy) }
                        Button("刷新终端列表", systemImage: "arrow.clockwise") { Task { await load() } }
                    }
                    if selectedID != nil {
                        Section {
                            if !controller.live, !controller.exited { Button("重新连接", systemImage: "arrow.triangle.2.circlepath") { reconnect() } }
                            if controller.live { Button("中断当前命令 (Ctrl+C)", systemImage: "stop.circle") { Task { await sendInterrupt() } } }
                        }
                        if selected?.kind == .shell && selected?.sessionId == nil {
                            Section {
                                Button(String(localized: "搜索与命令历史", bundle: .riffet), systemImage: "magnifyingglass") { panel = .history }
                                Button(String(localized: "终端进程", bundle: .riffet), systemImage: "waveform.path.ecg") { panel = .processes }
                                Toggle(isOn: Binding(
                                    get: { selected?.agentWritable?.boolValue ?? false },
                                    set: { newValue in Task { await setAgentWritable(newValue) } }
                                )) {
                                    Text(String(localized: "允许 Agent 写入", bundle: .riffet))
                                }
                                .tint(palette.primary)
                                .disabled(agentWritableBusy)
                            }
                        }
                        if selected?.kind == .shell && selected?.state != .exited {
                            Section { Button("结束这个 Shell", systemImage: "xmark.circle", role: .destructive) { terminate = true } }
                        }
                    }
                    Picker("终端写入剪贴板", selection: $terminalOsc52Policy) {
                        Text("每次询问").tag(TerminalOsc52Policy.ask)
                        Text("允许").tag(TerminalOsc52Policy.allow)
                        Text("拒绝").tag(TerminalOsc52Policy.deny)
                    }
                } label: { Label("终端操作", systemImage: "ellipsis.circle") }
            }
        }
        .sheet(item: $panel) { active in
            if let selectedID, let api = try? terminalAPI() {
                switch active {
                case .history: TerminalHistorySheet(api: api, terminalID: selectedID).riffetTypeBoundary()
                case .processes: TerminalProcessesSheet(api: api, terminalID: selectedID).riffetTypeBoundary()
                }
            }
        }
        .task(id: [projectID, sessionID, terminalID]) {
            selectedID = nil
            await load()
            if let selectedID, phase == .active { controller.start(workbench: workbench, terminalID: selectedID) }
        }
        .onChange(of: controller.exited) { _, exited in
            if exited, sessionID != nil { selectedID = nil }
        }
        .onChange(of: selectedID) { _, id in
            panel = nil
            cancelBackgroundGrace()
            controller.stop()
            if let id, phase == .active { controller.start(workbench: workbench, terminalID: id) }
        }
        .onChange(of: phase) { _, phase in
            if phase == .active {
                cancelBackgroundGrace()
                // Keep the live socket across brief Control Center pulls or app switches (< 20 s).
                if controller.connection == nil { reconnect() }
            } else {
                controller.clipboardRequest = nil
                beginBackgroundGrace()
            }
        }
        .onDisappear {
            cancelBackgroundGrace()
            controller.stop()
        }
        .confirmationDialog("结束这个 Shell？", isPresented: $terminate, titleVisibility: .visible) {
            Button("结束 Shell", role: .destructive) { Task { await close() } }
        } message: { Text("Shell 及其中运行的进程会结束。") }
        .alert("允许终端写入剪贴板？", isPresented: Binding(
            get: { controller.clipboardRequest != nil },
            set: { if !$0 { controller.clipboardRequest = nil } }
        ), presenting: controller.clipboardRequest) { request in
            Button("写入") { controller.confirmClipboardWrite(request) }
            Button("取消", role: .cancel) {}
        } message: { request in
            Text(verbatim: TerminalConnectionKt.terminalClipboardPreview(write: request.write))
        }
    }

    /// One notice for the bar: a failure outranks the connection's own status; a live terminal says nothing.
    @ViewBuilder private var statusNotice: some View {
        if let error {
            RiffetNotice(kind: .error, message: error, boxed: true).padding(RiffetMetrics.pageInset)
        } else if controller.hasFailure || controller.notice != nil {
            RiffetNotice(kind: .error, message: controller.notice ?? controller.status, boxed: true).padding(RiffetMetrics.pageInset)
        } else if !controller.live {
            let retry = !controller.exited && controller.reconnectable
            RiffetNotice(kind: .info, message: controller.status,
                         actionTitle: retry ? String(localized: "重试", bundle: .riffet) : nil,
                         action: retry ? { reconnect() } : nil, boxed: true)
                .padding(RiffetMetrics.pageInset)
        }
    }

    private func reconnect() {
        guard let selectedID, phase == .active else { return }
        controller.stop()
        controller.start(workbench: workbench, terminalID: selectedID)
    }

    /// Hold the socket open for 20 seconds when backgrounded so short interruptions do not flash
    /// or reseed the screen; tear down cleanly once the grace window or OS budget expires.
    private func beginBackgroundGrace() {
        guard backgroundGraceTask == nil, controller.connection != nil else { return }
        let app = UIApplication.shared
        var taskID: UIBackgroundTaskIdentifier = .invalid
        taskID = app.beginBackgroundTask(withName: "riffet.terminal.grace") { [controller] in
            let expiring = taskID
            taskID = .invalid
            Task { @MainActor in
                controller.stop()
            }
            if expiring != .invalid {
                app.endBackgroundTask(expiring)
            }
        }
        backgroundTaskID = taskID
        backgroundGraceTask = Task {
            try? await Task.sleep(for: .seconds(20))
            guard !Task.isCancelled else { return }
            controller.stop()
            endBackgroundTask()
            backgroundGraceTask = nil
        }
    }

    private func cancelBackgroundGrace() {
        backgroundGraceTask?.cancel()
        backgroundGraceTask = nil
        endBackgroundTask()
    }

    private func endBackgroundTask() {
        guard backgroundTaskID != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTaskID)
        backgroundTaskID = .invalid
    }
    static func liveTerminals(_ list: [TerminalInfo], projectID: String, sessionID: String?, boundID: String?) -> [TerminalInfo] {
        list.filter { pane in
            guard pane.projectId == projectID, pane.state != .exited else { return false }
            guard let sessionID else { return true }
            return pane.sessionId == sessionID && pane.id == boundID
        }
    }

    private func terminalAPI() throws -> RiffetApi {
        let serverID = workbench.serverOf(projectID)
        guard let api = workbench.apiForServer(serverID) ?? workbench.api else { throw InspectorFailure.disconnected }
        return api
    }

    private func load(boundID: String? = nil) async {
        do {
            let api = try terminalAPI()
            let binding = boundID ?? terminalID
            let list: [TerminalInfo]
            if sessionID != nil {
                if let binding { list = [try await api.terminal(id: binding)] } else { list = [] }
            } else {
                list = try await api.terminals()
            }
            try Task.checkCancellation()
            terminals = Self.liveTerminals(list, projectID: projectID, sessionID: sessionID, boundID: binding)
            let preferred = selectedID ?? terminalID
            selectedID = sessionID == nil
                ? (preferred.flatMap { id in terminals.contains(where: { $0.id == id }) ? id : nil } ?? terminals.first?.id)
                : terminals.first?.id
            error = nil
        } catch {
            guard !Task.isCancelled else { return }
            if sessionID != nil { selectedID = nil }
            self.error = error.riffetMessage
        }
    }

    private func reopen(_ sessionID: String) async {
        guard let api = workbench.api, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await api.startSession(id: sessionID)
            if let session = result.session, session.id == sessionID { workbench.store.applySession(session: session) }
            let boundID = result.session?.id == sessionID ? result.session?.terminalId : result.terminal?.id
            guard let boundID else { throw ClientFailure(String(localized: "Agent 未返回会话，请重新读取后重试", bundle: .riffet)) }
            await load(boundID: boundID)
        } catch { self.error = error.riffetMessage }
    }
    private func create() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let api = try terminalAPI()
            let shell = try await api.createShellTerminal(projectId: projectID, title: nil)
            terminals.append(shell)
            selectedID = shell.id
            error = nil
        } catch { self.error = error.riffetMessage }
    }
    private func close() async {
        guard let selectedID, selected?.kind == .shell, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let api = try terminalAPI()
            _ = try await api.closeTerminal(id: selectedID)
            controller.stop()
            terminals.removeAll { $0.id == selectedID }
            self.selectedID = terminals.first?.id
            error = nil
        } catch { self.error = error.riffetMessage }
    }
    private func sendInterrupt() async {
        do {
            guard let selectedID else { throw InspectorFailure.disconnected }
            let api = try terminalAPI()
            _ = try await api.interruptTerminal(id: selectedID)
            error = nil
        } catch { self.error = error.riffetMessage }
    }

    /// Authorizes the Agent to type and run commands in this standalone shell. Revoked by toggling back;
    /// the server rejects agent writes while `agentWritable` is false.
    private func setAgentWritable(_ value: Bool) async {
        guard let selectedID, !agentWritableBusy else { return }
        agentWritableBusy = true
        defer { agentWritableBusy = false }
        do {
            let api = try terminalAPI()
            let updated = try await api.patchTerminal(
                id: selectedID,
                title: nil,
                clearTitle: false,
                agentWritable: KotlinBoolean(bool: value)
            )
            if let index = terminals.firstIndex(where: { $0.id == updated.id }) {
                terminals[index] = updated
            }
            error = nil
        } catch {
            self.error = error.riffetMessage
        }
    }
}

@MainActor @Observable
final class IOSTerminalController {
    private(set) var status = String(localized: "未连接", bundle: .riffet)
    private(set) var notice: String?
    var hasFailure: Bool {
        if notice != nil { return true }
        guard let link = connection?.link.value else { return false }
        if case .unauthenticated = onEnum(of: link) { return true }
        return false
    }
    private(set) var live = false
    private(set) var hasControl = false { didSet { container?.fitsToWidth = !hasControl } }
    private(set) var exited = false
    /// No link is trying on its own: paused, or the service was unreachable.
    private(set) var reconnectable = false
    private(set) var pasting = false
    private(set) var atBottom = true
    struct ClipboardRequest {
        let write: TerminalClipboardWrite
        let generation: Int
    }
    var clipboardRequest: ClipboardRequest?
    @ObservationIgnored var connection: TerminalConnection?
    @ObservationIgnored private var readingLiveOutput = false
    @ObservationIgnored weak var view: RemoteTerminalView?
    @ObservationIgnored weak var container: RemoteTerminalContainer?
    @ObservationIgnored private var tint: TerminalRetint?
    @ObservationIgnored private var originalOutput: String? = ""
    @ObservationIgnored private var originalBytes = 0
    @ObservationIgnored private var appearanceKey = ""
    @ObservationIgnored private var appearanceConfiguration: (theme: ThemeEntry, dark: Bool)?
    @ObservationIgnored private var launchAppearance: TerminalAppearance?
    /// What the terminal paints behind its text, for the page around it.
    private(set) var background: UIColor?
    @ObservationIgnored private let subscriptions = FlowSubscriptions()
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var pending: [(String, Bool, Int, Int)] = []
    @ObservationIgnored private var terminalID: String?
    @ObservationIgnored private var attachedTerminalID: String?

    private static var clientID: String {
        let key = "riffet.iphone.terminal-client"
        if let id = AppStateDefaults.string(forKey: key) { return id }
        let id = "iphone-" + UUID().uuidString.lowercased()
        AppStateDefaults.store.set(id, forKey: key)
        return id
    }

    func start(workbench: Workbench, terminalID: String) {
        guard connection == nil else { return }
        notice = nil
        reconnectable = false
        self.terminalID = terminalID
        generation += 1
        let token = generation
        let inbox = TerminalOutputInbox { [weak self] data, fresh, cols, rows in
            guard let self, self.generation == token else { return }
            self.output(data, fresh: fresh, cols: cols, rows: rows)
        }
        connection = workbench.host.openTerminalForStore(
            store: workbench.store, terminalId: terminalID, clientId: Self.clientID,
            maxScrollbackRows: BudgetsKt.TERMINAL_KEPT_ROWS_PHONE,
            onClipboardWrite: { [weak self] write in
                MainActor.assumeIsolated {
                    guard let self, self.generation == token else { return }
                    self.receiveClipboardWrite(write)
                }
            }
        ) { data, fresh, cols, rows in
            inbox.append(data, fresh: fresh.boolValue, cols: cols.intValue, rows: rows.intValue)
        }
        guard let connection else { status = String(localized: "服务器未连接", bundle: .riffet); reconnectable = true; return }
        subscriptions.observe(connection.link) { [weak self] link in
            guard let self else { return }
            switch onEnum(of: link) {
            case .connecting: status = String(localized: "正在连接…", bundle: .riffet); live = false; exited = false
            case .live: status = String(localized: "已连接", bundle: .riffet); live = true; exited = false
            case .reconnecting: status = String(localized: "正在重新连接", bundle: .riffet); live = false
            case let .exited(exit): status = exit.exitCode.map { String(localized: "进程已退出（\($0.int64Value)）", bundle: .riffet) } ?? String(localized: "进程已退出", bundle: .riffet); live = false; exited = true
            case .unauthenticated: status = String(localized: "授权已失效，请重新配对", bundle: .riffet); live = false
            }
            view?.inputAllowed = live
            if !live { _ = view?.resignFirstResponder() }
        }
        subscriptions.observe(connection.info) { [weak self] info in
            guard let self else { return }
            hasControl = connection.hasControl
            if launchAppearance?.foreground != info?.appearance?.foreground || launchAppearance?.background != info?.appearance?.background {
                launchAppearance = info?.appearance
                if let config = appearanceConfiguration { applyAppearance(theme: config.theme, dark: config.dark) }
            }
        }
        subscriptions.observe(connection.notice) { [weak self] notice in self?.notice = notice }
    }

    func attach(_ container: RemoteTerminalContainer, terminalID: String) {
        self.container = container
        container.fitsToWidth = !hasControl
        appearanceKey = ""
        let view = container.terminal
        self.view = view
        container.onViewportSize = { [weak self] cols, rows in self?.connection?.requestSize(cols: Int32(cols), rows: Int32(rows)) }
        attachedTerminalID = terminalID
        view.inputAllowed = live && terminalID == self.terminalID
        view.onAttachmentPaste = { [weak self] in
            guard let self else { return false }
            let board = UIPasteboard.general
            let urls = board.urls?.filter(\.isFileURL) ?? []
            let image = urls.isEmpty ? board.image?.pngData() : nil
            guard !urls.isEmpty || image != nil else { return false }
            pasteAttachments(text: image == nil ? nil : board.string) {
                try await Task.detached(priority: .userInitiated) {
                    if !urls.isEmpty {
                        var files: [ImportedAttachment] = []
                        do {
                            for url in urls { files.append(try AttachmentImporter.importFile(url)) }
                            return files
                        } catch { files.forEach { $0.removeLocalCopy() }; throw error }
                    }
                    return try image.map { [try AttachmentImporter.importImage($0)] } ?? []
                }.value
            }
            return true
        }
        view.onDrop = { [weak self] providers in
            self?.pasteAttachments {
                var files: [ImportedAttachment] = []
                do {
                    for provider in providers {
                        guard let type = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .data) == true }) else { continue }
                        let file: ImportedAttachment = try await withCheckedThrowingContinuation { continuation in
                            provider.loadFileRepresentation(forTypeIdentifier: type) { url, error in
                                if let error { continuation.resume(throwing: error); return }
                                guard let url else { continuation.resume(throwing: AttachmentImportError.unavailable); return }
                                do { continuation.resume(returning: try AttachmentImporter.importFile(url, preferredName: provider.suggestedName)) }
                                catch { continuation.resume(throwing: error) }
                            }
                        }
                        files.append(file)
                    }
                    return files
                } catch { files.forEach { $0.removeLocalCopy() }; throw error }
            }
        }
        view.onReply = { [weak self] in self?.connection?.sendReply(data: $0) }
        view.onTextPaste = { [weak self] text in
            guard let self, live else { return }
            connection?.paste(text: text)
        }
        if terminalID == self.terminalID {
            for (data, fresh, cols, rows) in pending { output(data, fresh: fresh, cols: cols, rows: rows) }
            pending = []

        }
    }

    private func pasteAttachments(text: String? = nil, prepare: @escaping () async throws -> [ImportedAttachment]) {
        guard live, !pasting, let connection else { return }
        pasting = true
        notice = nil
        let token = generation
        Task { [weak self] in
            guard let self else { return }
            defer { if token == generation { pasting = false } }
            do {
                let epoch = try await connection.acquirePasteLease()
                let files = try await prepare()
                defer { files.forEach { $0.removeLocalCopy() } }
                guard token == generation, self.connection === connection else { return }
                let uploads = try await Task.detached(priority: .userInitiated) { try files.map(NativeUpload.init) }.value
                guard token == generation, self.connection === connection else { return }
                let result = try await connection.pasteAttachments(files: uploads, requestId: UUID().uuidString.lowercased(), expectedLease: epoch, text: text)
                guard token == generation else { return }
                if result.status != "completed" { notice = String(localized: "粘贴结果未知，请检查终端后再操作", bundle: .riffet) }
            } catch {
                guard token == generation else { return }
                notice = error.riffetMessage
            }
        }
    }

    func stop() {
        generation += 1
        subscriptions.cancelAll()
        connection?.close()
        connection = nil
        live = false
        hasControl = false
        notice = nil
        reconnectable = true
        status = String(localized: "连接已暂停", bundle: .riffet)
        _ = view?.resignFirstResponder()
        view?.inputAllowed = false
        pending = []
        pasting = false
        clipboardRequest = nil
        originalOutput = ""
        originalBytes = 0
        atBottom = true
    }

    func output(_ data: String, fresh: Bool, cols: Int, rows: Int) {
        guard let view, attachedTerminalID == terminalID else {
            if fresh { pending = [] }
            pending.append((data, fresh, cols, rows))
            return
        }
        if fresh {
            container?.setGrid(cols: cols, rows: rows)
            originalOutput = ""
            originalBytes = 0
            view.resetToInitialState()
            tint?.reset()
            atBottom = true
        }
        if originalOutput != nil {
            originalBytes += data.utf8.count
            if originalBytes <= 2 * 1024 * 1024 { originalOutput?.append(data) }
            else { originalOutput = nil }
        }
        readingLiveOutput = !fresh
        defer { readingLiveOutput = false }
        view.feed(text: tint?.transform(data: data) ?? data)
    }

    func receiveEmulatorClipboardWrite(from source: SwiftTerm.TerminalView, text: String) {
        guard readingLiveOutput, source === view else { return }
        connection?.receiveEmulatorClipboardWrite(text: text)
    }

    private func receiveClipboardWrite(_ write: TerminalClipboardWrite) {
        guard UIApplication.shared.applicationState == .active else { return }
        switch TerminalOsc52Policy.current {
        case .deny: return
        case .allow: UIPasteboard.general.string = write.text
        case .ask:
            if clipboardRequest == nil { clipboardRequest = ClipboardRequest(write: write, generation: generation) }
        }
    }

    func confirmClipboardWrite(_ request: ClipboardRequest) {
        guard request.generation == generation, UIApplication.shared.applicationState == .active,
              TerminalOsc52Policy.current != .deny else { return }
        UIPasteboard.general.string = request.write.text
    }

    func applyAppearance(theme: ThemeEntry, dark appDark: Bool) {
        let changed = appearanceConfiguration.map { $0.theme.id != theme.id || $0.dark != appDark } ?? false
        appearanceConfiguration = (theme, appDark)
        // The app's theme changed under an open terminal: ask the server to recolour the pane now, as
        // Android does, instead of waiting for the next state frame. On the next turn, once the app has
        // put the new colours on the API (`TerminalLaunchAppearance`).
        if changed { DispatchQueue.main.async { [weak self] in self?.connection?.followAppearance() } }
        guard let view else { return }
        // Without a recorded appearance the pane keeps riffet-mux's default colours, painted with this theme.
        let page = appDark ? theme.values.dark : theme.values.light
        let appearance = launchAppearance ?? TerminalAppearance(foreground: String(page.fg.hex.prefix(7)), background: String(page.bg.hex.prefix(7)))
        let key = "\(theme.id)|\(appearance.foreground)|\(appearance.background)"
        guard key != appearanceKey else { return }
        appearanceKey = key
        tint = IOSTerminalColors.apply(view, theme: theme, appearance: appearance)
        background = view.nativeBackgroundColor
        if let originalOutput {
            view.replay(tint?.transform(data: originalOutput) ?? originalOutput)
        } else {
            // A bounded replay cannot represent an arbitrarily old screen; reconnect for a snapshot.
            connection?.close()
            connection?.start()
        }
        if hasControl { view.notifyColorScheme() }
    }

    func control() {
        guard let connection else { return }
        if hasControl { connection.release(); _ = view?.resignFirstResponder() }
        else { connection.takeOver(); _ = view?.becomeFirstResponder() }
    }
    func toggleKeyboard() {
        guard let view else { return }
        if view.isFirstResponder { _ = view.resignFirstResponder() } else { _ = view.becomeFirstResponder() }
    }
    func noteScrolled(atBottom value: Bool) {
        if atBottom != value { atBottom = value }
    }
    func scrollToLatest() {
        guard let view else { return }
        let maxY = max(-view.adjustedContentInset.top, view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
        view.setContentOffset(CGPoint(x: view.contentOffset.x, y: maxY), animated: false)
        atBottom = true
    }
}

/// Parser replies bypass the user's delegate, so a DSR/DA response never takes the input lease.
final class RemoteTerminalView: SwiftTerm.TerminalView, UIDropInteractionDelegate {
    private nonisolated let suppressReplies = OSAllocatedUnfairLock(initialState: false)
    var onAttachmentPaste: (() -> Bool)?
    /// Pasted text goes to the server, which applies bracketed paste; it never passes through `send`.
    var onTextPaste: ((String) -> Void)?
    var onDrop: (([NSItemProvider]) -> Void)?
    private var softwareAccessory: UIView?

    override init(frame: CGRect) {
        super.init(frame: frame)
        softwareAccessory = inputAccessoryView
        addInteraction(UIDropInteraction(delegate: self))
        let notifications = NotificationCenter.default
        notifications.addObserver(self, selector: #selector(updateKeyboardTools), name: .GCKeyboardDidConnect, object: nil)
        notifications.addObserver(self, selector: #selector(updateKeyboardTools), name: .GCKeyboardDidDisconnect, object: nil)
        updateKeyboardTools()
    }

    @objc private func updateKeyboardTools() {
        let accessory = GCKeyboard.coalesced == nil ? softwareAccessory : nil
        guard inputAccessoryView !== accessory else { return }
        inputAccessoryView = accessory
        if isFirstResponder { reloadInputViews() }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override func paste(_ sender: Any?) {
        guard inputAllowed else { return }
        if onAttachmentPaste?() == true { return }
        if let text = UIPasteboard.general.string, !text.isEmpty { onTextPaste?(text) }
    }
    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
        inputAllowed && session.items.contains { $0.itemProvider.hasItemConformingToTypeIdentifier(UTType.data.identifier) }
    }
    func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal { UIDropProposal(operation: inputAllowed ? .copy : .cancel) }
    func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
        guard inputAllowed else { return }
        onDrop?(session.items.map(\.itemProvider))
    }
    var onReply: ((String) -> Void)?
    var inputAllowed = false
    override var canBecomeFirstResponder: Bool { inputAllowed }
    func replay(_ text: String) {
        suppressReplies.withLock { $0 = true }
        defer { suppressReplies.withLock { $0 = false } }
        resetToInitialState()
        feed(text: text)
    }
    nonisolated override func send(source: SwiftTerm.Terminal, data: ArraySlice<UInt8>) {
        guard !suppressReplies.withLock({ $0 }) else { return }
        let text = String(decoding: data, as: UTF8.self)
        DispatchQueue.main.async { [weak self] in self?.onReply?(text) }
    }
}

@MainActor
final class RemoteTerminalContainer: UIScrollView {
    let terminal = RemoteTerminalView(frame: .zero)
    var onViewportSize: ((Int, Int) -> Void)?
    private var grid: (cols: Int, rows: Int)?
    private var proposed: CGSize = .zero
    override init(frame: CGRect) {
        super.init(frame: frame)
        addSubview(terminal)
        alwaysBounceVertical = false
        alwaysBounceHorizontal = false
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    /// Only viewing a pane another client sized: a wider grid is scaled down to the screen's width, to
    /// a floor, and scrolls sideways beyond it. Holding control, the pane is sized to fit instead.
    var fitsToWidth = false { didSet { if fitsToWidth != oldValue { setNeedsLayout() } } }
    func setGrid(cols: Int, rows: Int) {
        guard cols > 0, rows > 0 else { return }
        grid = (cols, rows)
        if terminal.terminalDimensions.cols != cols || terminal.terminalDimensions.rows != rows { terminal.resize(cols: cols, rows: rows) }
        setNeedsLayout()
    }
    override func layoutSubviews() {
        super.layoutSubviews()
        let inset = RiffetMetrics.terminalInset
        let dimensions = terminal.terminalDimensions
        let optimal = terminal.getOptimalFrameSize().size
        let cell = CGSize(width: max(1, optimal.width / CGFloat(max(1, dimensions.cols))), height: max(1, optimal.height / CGFloat(max(1, dimensions.rows))))
        let available = CGSize(width: max(0, bounds.width - 2 * inset), height: bounds.height)
        if bounds.size != proposed, bounds.width > 0, bounds.height > 0 {
            proposed = bounds.size
            onViewportSize?(max(20, Int(available.width / cell.width)), max(5, Int(available.height / cell.height)))
        }
        guard let grid else { return }
        // A hair over the grid: SwiftTerm divides its own size by the cell again, and a quotient of
        // 52.9999 would drop a column and reflow the screen.
        let size = CGSize(width: CGFloat(grid.cols) * cell.width + RiffetMetrics.terminalSlack,
                          height: CGFloat(grid.rows) * cell.height + RiffetMetrics.terminalSlack)
        let scale = fitsToWidth && size.width > available.width ? max(RiffetMetrics.terminalMinScale, available.width / size.width) : 1
        // Scaled rather than set in a smaller font: a font change makes SwiftTerm resize the grid to its frame.
        if terminal.bounds.size != size { terminal.bounds.size = size }
        if terminal.transform.a != scale { terminal.transform = CGAffineTransform(scaleX: scale, y: scale) }
        let contentsScale = traitCollection.displayScale / scale
        if terminal.layer.contentsScale != contentsScale { terminal.layer.contentsScale = contentsScale; terminal.setNeedsDisplay() }
        let shown = CGSize(width: size.width * scale, height: size.height * scale)
        // Centred when narrower than the screen, so what is left over is split between the two sides.
        let x = max(inset, (bounds.width - shown.width) / 2)
        terminal.center = CGPoint(x: x + shown.width / 2, y: shown.height / 2)
        contentSize = CGSize(width: max(bounds.width, shown.width + 2 * inset), height: shown.height)
    }
}

private struct IOSTerminalSurface: UIViewRepresentable {
    let controller: IOSTerminalController
    let terminalID: String
    @Environment(\.colorScheme) private var colorScheme
    @Environment(ThemeStore.self) private var themeStore
    func makeCoordinator() -> Coordinator { Coordinator(controller: controller) }
    func makeUIView(context: Context) -> RemoteTerminalContainer {
        let container = RemoteTerminalContainer(frame: .zero)
        let view = container.terminal
        view.font = .monospacedSystemFont(ofSize: 12.5, weight: .regular)
        view.changeScrollback(Int(BudgetsKt.TERMINAL_KEPT_ROWS_PHONE))
        view.terminalDelegate = context.coordinator
        view.accessibilityLabel = String(localized: "远程终端", bundle: .riffet)
        controller.attach(container, terminalID: terminalID)
        controller.applyAppearance(theme: themeStore.entry, dark: colorScheme == .dark)
        return container
    }
    func updateUIView(_ view: RemoteTerminalContainer, context: Context) { controller.applyAppearance(theme: themeStore.entry, dark: colorScheme == .dark) }
    @MainActor final class Coordinator: NSObject, TerminalViewDelegate {
        let controller: IOSTerminalController
        init(controller: IOSTerminalController) { self.controller = controller }
        func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) {}
        func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) {
            guard controller.live else { return }
            controller.connection?.sendInput(data: String(decoding: data, as: UTF8.self))
        }
        func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {}
        func scrolled(source: SwiftTerm.TerminalView, position: Double) {
            let maxOffset = max(0, source.contentSize.height - source.bounds.height + source.adjustedContentInset.bottom)
            controller.noteScrolled(atBottom: maxOffset <= 8 || source.contentOffset.y >= maxOffset - 8)
        }
        func requestOpenLink(source: SwiftTerm.TerminalView, link: String, params: [String: String]) {
            guard let url = URL(string: link), ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") else { return }
            UIApplication.shared.open(url)
        }
        func bell(source: SwiftTerm.TerminalView) { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) {
            guard let text = String(data: content, encoding: .utf8) else { return }
            controller.receiveEmulatorClipboardWrite(from: source, text: text)
        }
        func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}
    }
}

/// The terminal uses the app theme and the configured foreground-only correction.
@MainActor
private enum IOSTerminalColors {
    static func apply(_ view: SwiftTerm.TerminalView, theme: ThemeEntry, appearance: TerminalAppearance) -> TerminalRetint {
        let dark = appearance.dark
        let foreground = RiffetRGBA(hex: appearance.foreground) ?? theme.values.dark.fg
        let background = RiffetRGBA(hex: appearance.background) ?? theme.values.dark.bg
        let palette = dark ? theme.values.dark : theme.values.light
        let ansi = dark ? theme.values.ansi.dark : theme.values.ansi.light
        func native(_ color: RiffetRGBA) -> UIColor { UIColor(red: color.red, green: color.green, blue: color.blue, alpha: color.alpha) }
        func argb(_ color: RiffetRGBA) -> Int32 {
            Int32(bitPattern: 0xFF000000 | UInt32((color.red * 255).rounded()) << 16 | UInt32((color.green * 255).rounded()) << 8 | UInt32((color.blue * 255).rounded()))
        }
        let colors = KotlinIntArray(size: 16)
        for (index, color) in ansi.enumerated() { colors.set(index: Int32(index), value: argb(color)) }
        view.superview?.backgroundColor = native(background)
        view.nativeBackgroundColor = native(background)
        view.nativeForegroundColor = native(foreground)
        view.caretColor = native(foreground)
        view.caretTextColor = native(background)
        view.selectedTextBackgroundColor = native(palette.accent).withAlphaComponent(dark ? 0.3 : 0.18)
        view.ansi256PaletteStrategy = .xterm
        view.installColors(ansi.map { color in
            SwiftTerm.Color(red: UInt16((color.red * 255).rounded()) * 257, green: UInt16((color.green * 255).rounded()) * 257, blue: UInt16((color.blue * 255).rounded()) * 257)
        })
        view.updateColorScheme(dark ? .dark : .light, notify: false)
        let tint = TerminalRetint { KotlinDouble(value: 0) }
        tint.configure(foreground: argb(foreground), background: argb(background), ansi: colors)
        return tint
    }
}
