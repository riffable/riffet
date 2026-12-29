import AppKit
import UniformTypeIdentifiers
import SwiftUI
import RiffetKit

/// A terminal tab of the side panel: a shell of the project, or the conversation's own terminal (the
/// CLI's own TUI). Rendered behind [TerminalSurface] over `WS /api/terminals/:id/ws`. Control and resize
/// follow the phone's `TerminalConnection`: this Mac watches until it types, and only the controlling
/// client resizes the pane.
struct TerminalTabPane: View {
    let workbench: Workbench
    let projectId: String
    let terminalId: String
    let title: String
    /// A shell of the project: closing its tab ends it. The conversation's terminal only leaves the panel.
    let isShell: Bool
    let end: () -> Void
    @Environment(\.palette) private var palette

    private var dock: TerminalDock { workbench.terminalDock }

    var body: some View {
        if workbench.showsTerminalPage, terminalId == workbench.selected?.terminalId {
            // The conversation's terminal page shows this terminal: one surface cannot sit in two hosts.
            ContentUnavailableView {
                Label("终端在对话页中显示", icon: "terminal")
            } actions: {
                Button("返回对话") { workbench.showsTerminalPage = false }.buttonStyle(SolidButtonStyle(kind: .secondary))
            }
        } else {
            TerminalSurface(
                workbench: workbench, terminalId: terminalId, title: title,
                onNew: { Task { await dock.openShell(projectId: projectId, createNew: true) } },
                onTerminate: isShell ? end : nil,
                onPopOut: { workbench.closeInspectorTab(.terminal(terminalId)) }
            )
            .id(terminalId)
            // Only an explicit request takes the keys: a new shell, ⌃`, the reader picking the tab.
            .task(id: dock.focusTarget) {
                guard dock.focusTarget == terminalId else { return }
                dock.focusTarget = nil
                await Task.yield()
                dock.controller(for: terminalId).focus()
            }
        }
    }
}

/// One title row: the menu manages the terminal, search and a window of its own. Ending a shell is
/// the tab's close; the agent's terminal has no end, keeping the session running.
struct TerminalSurface<Accessory: View>: View {
    let workbench: Workbench
    let terminalId: String
    var title = String(localized: "Agent 终端")
    var options: [(id: String, title: String)] = []
    var onSelect: ((String) -> Void)?
    var onNew: (() -> Void)?
    var onTerminate: (() -> Void)?
    /// Runs before the terminal opens in a window of its own, to take it out of the panel.
    var onPopOut: (() -> Void)?
    var allowPopOut = true
    var clientIdOverride: String?
    var controllerOverride: TerminalController?
    @ViewBuilder var accessory: Accessory
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.inspectorPanelVisible) private var panelVisible
    @State private var confirmInterrupt = false
    @State private var processesOpen = false
    @State private var renaming = false
    @State private var renameDraft = ""
    @State private var recordingStatus: TerminalRecordingStatus?
    @State private var actionBusy = false
    @State private var statusNotice: String?
    @State private var statusNoticeTask: Task<Void, Never>?
    @State private var error: String?
    @State private var menuAnchor = MenuAnchor()
    @State private var searchQuery = ""
    @State private var searchCaseSensitive = false
    @State private var searchRegex = false
    @State private var searchSummary: (index: Int, total: Int) = (0, 0)
    @FocusState private var searchFieldFocused: Bool

    private var controller: TerminalController { controllerOverride ?? workbench.terminalDock.controller(for: terminalId) }
    private var resolvedClientId: String { clientIdOverride ?? workbench.terminalClientId }
    private var displayTitle: String { controller.displayTitle(fallback: title) }
    private var isShell: Bool {
        if let kind = controller.info?.kind ?? workbench.terminalDock.terminals[terminalId]?.kind {
            return kind == .shell && (controller.info?.sessionId ?? workbench.terminalDock.terminals[terminalId]?.sessionId) == nil
        }
        return onTerminate != nil
    }
    private var recordingActive: Bool { controller.recording || recordingStatus?.active == true }
    private var canQuoteToChat: Bool { workbench.page == nil }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: Space.sm) {
                Button { showMenu() } label: {
                    HStack(spacing: Space.xs + Space.xxs) {
                        if controller.passwordInput {
                            Image(icon: "lock").foregroundStyle(palette.warning)
                        } else {
                            Image(icon: "terminal")
                        }
                        Text(displayTitle).lineLimit(1)
                        Image(icon: "ellipsis").font(RiffetFont.footnote)
                    }
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                }
                .buttonStyle(ChipButtonStyle())
                .background(MenuAnchorView(anchor: menuAnchor))
                .tip(controller.cwd.map { "\($0) · \(controller.status)" } ?? "终端菜单 · \(controller.status)")
                .accessibilityLabel("\(displayTitle)菜单")
                if controller.passwordInput {
                    Image(icon: "lock")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.warning)
                        .tip("密码输入中")
                        .accessibilityLabel("密码输入中")
                }
                if recordingActive {
                    Button { Task { await toggleRecording() } } label: {
                        HStack(spacing: Space.xs) {
                            Circle()
                                .fill(palette.danger)
                                .frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                            Text("录制中")
                                .font(RiffetFont.footnote)
                                .foregroundStyle(palette.fg2)
                        }
                    }
                    .buttonStyle(ChipButtonStyle())
                    .disabled(actionBusy)
                    .tip("停止录制")
                    .accessibilityLabel("停止录制")
                }
                if let code = controller.lastExitCode, code != 0 {
                    Text("\(code)")
                        .font(RiffetFont.codeSmall.monospacedDigit())
                        .foregroundStyle(palette.danger)
                        .padding(.horizontal, Space.xs)
                        .padding(.vertical, Space.xxs)
                        .background(palette.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                        .tip("上一条命令退出码")
                }
                if !controller.live { Text(controller.status).font(RiffetFont.footnote).foregroundStyle(palette.fg4).lineLimit(1) }
                if controller.pasting || actionBusy { Spinner(size: .small) }
                Spacer(minLength: Space.sm)
                if controller.hasSelection, !controller.passwordInput, canQuoteToChat {
                    Button { quoteSelectionToChat() } label: {
                        Label("引用", icon: "text.quote")
                    }
                    .buttonStyle(ChipButtonStyle())
                    .tip("引用选区到会话")
                    .accessibilityLabel("引用选区到会话")
                }
                if !allowPopOut, let firstPort = controller.listeningPorts.first {
                    Button { processesOpen = true } label: {
                        Text(verbatim: ":\(firstPort.port)")
                            .font(RiffetFont.codeSmall.monospacedDigit())
                    }
                    .buttonStyle(ChipButtonStyle())
                    .tip("进程与端口")
                    .accessibilityLabel(String(localized: "查看端口 \(Int(firstPort.port)) 与进程"))
                }
                Button { processesOpen = true } label: {
                    Image(icon: "waveform.path.ecg").font(RiffetFont.caption)
                }
                .buttonStyle(IconButtonStyle())
                .tip("进程与端口")
                .accessibilityLabel("进程与端口")
                Button { toggleSearch() } label: {
                    Image(icon: "magnifyingglass").font(RiffetFont.caption)
                }
                .buttonStyle(IconButtonStyle())
                .tip("在终端中查找 (⌘F)")
                .accessibilityLabel("在终端中查找")
                if allowPopOut {
                    Button { popOutWindow() } label: {
                        Image(icon: "macwindow.badge.plus").font(RiffetFont.caption)
                    }
                    .buttonStyle(IconButtonStyle())
                    .tip("在新窗口中打开")
                    .accessibilityLabel("在新窗口中打开")
                }
                accessory
            }
            .padding(.leading, Space.md)
            .padding(.trailing, Space.sm)
            .frame(height: InspectorMetrics.headerHeight)
            if controller.searchOpen { searchBar }
            if let error { Text(error).font(RiffetFont.caption).foregroundStyle(palette.danger).padding(Space.xs + Space.xxs) }
            if let notice = controller.pasteNotice { Text(notice).font(RiffetFont.caption).foregroundStyle(palette.danger).padding(Space.xs + Space.xxs) }
            if let statusNotice {
                Text(verbatim: statusNotice)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg2)
                    .padding(.horizontal, Space.md)
                    .padding(.vertical, Space.xs)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.bgSubtle)
            }
            ZStack(alignment: .bottomTrailing) {
                TerminalHost(
                    controller: controller, theme: ThemeStore.shared.entry,
                    dark: colorScheme == .dark,
                    visible: panelVisible,
                    fontFamily: DisplayPreferences.shared.terminalFontFamily,
                    fontSize: CGFloat(DisplayPreferences.shared.terminalFontSize),
                    fontWeight: DisplayPreferences.shared.terminalFontWeight,
                    fonts: AppearanceStore.shared.fonts.key,
                    cursorStyle: DisplayPreferences.shared.terminalCursorStyle,
                    cursorBlink: DisplayPreferences.shared.terminalCursorBlink,
                    optionAsMeta: DisplayPreferences.shared.terminalOptionAsMeta,
                    copyOnSelect: DisplayPreferences.shared.terminalCopyOnSelect,
                    rightClick: DisplayPreferences.shared.terminalRightClick,
                    scrollOnInput: DisplayPreferences.shared.terminalScrollOnInput,
                    scrollOnOutput: DisplayPreferences.shared.terminalScrollOnOutput,
                    scrollSensitivity: DisplayPreferences.shared.terminalScrollSensitivity
                )
                .padding(.horizontal, CGFloat(DisplayPreferences.shared.terminalHorizontalPadding))
                .padding(.vertical, CGFloat(DisplayPreferences.shared.terminalVerticalPadding))
                .overlay {
                    if controller.bellFlash {
                        Rectangle()
                            .strokeBorder(palette.accent, lineWidth: 2)
                            .allowsHitTesting(false)
                    }
                }
                if !controller.hasOutput, !controller.live, !controller.exited {
                    // Until the first snapshot arrives the surface is blank: say why.
                    VStack(spacing: Space.sm) {
                        if !controller.failed { Spinner(size: .small) }
                        Text(controller.failed ? controller.status : String(localized: "正在连接终端…"))
                            .font(RiffetFont.caption).foregroundStyle(palette.fg3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .allowsHitTesting(false)
                }
                if !controller.atBottom {
                    Button {
                        controller.backend?.scrollToLive()
                        controller.focus()
                    } label: {
                        Label("回到实时", icon: "arrow.down")
                            .font(RiffetFont.footnote)
                    }
                    .buttonStyle(ChipButtonStyle())
                    .padding(Space.sm)
                }
            }
        }
        .background(palette.bg)
        .onAppear { controller.start(host: workbench.host, terminalId: terminalId, clientId: resolvedClientId) }
        .task(id: "\(terminalId)|\(controller.recording)") { await loadRecordingStatus() }
        .onDisappear { statusNoticeTask?.cancel() }
        .onChange(of: controller.searchOpen) { _, open in
            if open { searchFieldFocused = true; runSearch(forward: true) }
        }
        .onChange(of: searchQuery) { _, _ in if controller.searchOpen { runSearch(forward: true) } }
        .onChange(of: searchCaseSensitive) { _, _ in if controller.searchOpen { runSearch(forward: true) } }
        .onChange(of: searchRegex) { _, _ in if controller.searchOpen { runSearch(forward: true) } }
        .confirmSheet(
            "中断当前进程？",
            isPresented: $confirmInterrupt,
            message: Text("会向终端发送 Ctrl+C。Agent 会停止当前任务，并可能接着发送它自己排队的消息。"),
            action: SheetAction("中断", kind: .danger) { Task { await interrupt() } }
        )
        .sheet(isPresented: $processesOpen) {
            TerminalProcessesSheet(workbench: workbench, terminalId: terminalId, title: displayTitle)
        }
        .promptSheet(
            "重命名终端",
            isPresented: $renaming,
            text: $renameDraft,
            placeholder: "终端名称",
            action: SheetAction("重命名") { Task { await commitRename() } }
        )
    }

    private var searchBar: some View {
        HStack(spacing: Space.xs) {
            Image(icon: "magnifyingglass")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg4)
            TextField("查找", text: $searchQuery)
                .textFieldStyle(.plain)
                .font(RiffetFont.caption)
                .focused($searchFieldFocused)
                .onSubmit { runSearch(forward: true) }
                .onExitCommand { closeSearch() }
            if !searchQuery.isEmpty {
                Text("\(searchSummary.index)/\(searchSummary.total)")
                    .font(RiffetFont.codeSmall)
                    .foregroundStyle(searchSummary.total == 0 ? palette.danger : palette.fg3)
            }
            Button { searchCaseSensitive.toggle() } label: {
                Text(verbatim: "Aa").font(RiffetFont.codeSmall)
                    .foregroundStyle(searchCaseSensitive ? palette.accent : palette.fg3)
            }
            .buttonStyle(IconButtonStyle(size: 22))
            .tip("区分大小写")
            .accessibilityLabel("区分大小写")
            .accessibilityAddTraits(searchCaseSensitive ? .isSelected : [])
            Button { searchRegex.toggle() } label: {
                Text(verbatim: ".*").font(RiffetFont.codeSmall)
                    .foregroundStyle(searchRegex ? palette.accent : palette.fg3)
            }
            .buttonStyle(IconButtonStyle(size: 22))
            .tip("正则表达式")
            .accessibilityLabel("正则表达式")
            .accessibilityAddTraits(searchRegex ? .isSelected : [])
            Button { runSearch(forward: false) } label: {
                Image(icon: "arrow.up").font(RiffetFont.caption)
            }
            .buttonStyle(IconButtonStyle(size: 22))
            .disabled(searchQuery.isEmpty)
            .tip("上一个匹配")
            .accessibilityLabel("上一个匹配")
            Button { runSearch(forward: true) } label: {
                Image(icon: "arrow.down").font(RiffetFont.caption)
            }
            .buttonStyle(IconButtonStyle(size: 22))
            .disabled(searchQuery.isEmpty)
            .tip("下一个匹配")
            .accessibilityLabel("下一个匹配")
            Button { closeSearch() } label: {
                Image(icon: "xmark").font(RiffetFont.caption)
            }
            .buttonStyle(IconButtonStyle(size: 22))
            .tip("关闭查找")
            .accessibilityLabel("关闭查找")
        }
        .padding(.horizontal, Space.md)
        .frame(height: InspectorMetrics.headerHeight)
        .background(palette.bgElevated)
    }

    private func toggleSearch() {
        if controller.searchOpen { closeSearch() }
        else { controller.searchOpen = true; searchFieldFocused = true }
    }

    private func popOutWindow() {
        onPopOut?()
        WindowRouter.shared.openTerminal(terminalId)
    }

    private func closeSearch() {
        controller.searchOpen = false
        controller.backend?.clearSearch()
        searchSummary = (0, 0)
        controller.focus()
    }

    private func runSearch(forward: Bool) {
        guard let backend = controller.backend else { return }
        if searchQuery.isEmpty {
            backend.clearSearch()
            searchSummary = (0, 0)
            return
        }
        if forward { _ = backend.findNext(searchQuery, caseSensitive: searchCaseSensitive, regex: searchRegex) }
        else { _ = backend.findPrevious(searchQuery, caseSensitive: searchCaseSensitive, regex: searchRegex) }
        searchSummary = backend.searchMatchSummary(searchQuery, caseSensitive: searchCaseSensitive, regex: searchRegex)
    }

    /// Connection updates leave this snapshot alone. Actions run after tracking ends so selecting
    /// another terminal cannot destroy the menu's hosting view while AppKit still uses it.
    private func showMenu() {
        let menu = NSMenu()
        menu.autoenablesItems = false
        var selected: (() -> Void)?
        @discardableResult
        func add(_ title: String, _ action: @escaping () -> Void) -> NSMenuItem {
            let item = MenuAction.item(title) { selected = action }
            menu.addItem(item)
            return item
        }
        if let onSelect {
            for option in options {
                let item = add(option.title) { if option.id != terminalId { onSelect(option.id) } }
                item.state = option.id == terminalId ? .on : .off
            }
        }
        if let onNew {
            add(String(localized: "新建 Shell")) { if !workbench.terminalDock.openingShell { onNew() } }.isEnabled = !workbench.terminalDock.openingShell
        }
        menu.addItem(.separator())
        let status = NSMenuItem(title: controller.status, action: nil, keyEquivalent: "")
        status.isEnabled = false
        menu.addItem(status)
        if controller.live {
            if controller.hasControl {
                add(String(localized: "释放控制权")) {
                    if controller.live, controller.hasControl { controller.connection?.release() }
                }
            } else {
                add(String(localized: "接管终端")) {
                    if controller.live, !controller.hasControl { controller.connection?.takeOver(); controller.focus() }
                }
            }
        }
        if !controller.atBottom {
            add(String(localized: "返回实时终端")) { controller.backend?.scrollToLive() }
        }
        menu.addItem(.separator())
        if isShell {
            add(String(localized: "重命名…")) {
                renameDraft = displayTitle
                renaming = true
            }.isEnabled = !actionBusy
        }
        if canQuoteToChat {
            if controller.hasSelection {
                add(String(localized: "引用选区到会话")) { quoteSelectionToChat() }
                    .isEnabled = !actionBusy && !controller.passwordInput
            } else {
                add(String(localized: "引用最近输出到会话")) { Task { await quoteRecentOutputToChat() } }
                    .isEnabled = !actionBusy && !controller.passwordInput
            }
        }
        add(String(localized: "复制最近输出")) { Task { await copyRecentOutput() } }
            .isEnabled = !actionBusy && !controller.passwordInput
        add(String(localized: "进程与端口")) { processesOpen = true }
        menu.addItem(.separator())
        if isShell {
            let writableItem = add(String(localized: "允许 Agent 写入")) { Task { await toggleAgentWritable() } }
            writableItem.state = controller.agentWritable ? .on : .off
            writableItem.isEnabled = !actionBusy
        }
        add(recordingActive ? String(localized: "停止录制") : String(localized: "开始录制")) {
            Task { await toggleRecording() }
        }.isEnabled = !actionBusy && (!controller.passwordInput || recordingActive)
        if let fileName = recordingStatus?.fileName, !fileName.isEmpty {
            add(String(localized: "下载录制")) { Task { await downloadRecording(fileName: fileName) } }
                .isEnabled = !actionBusy
        }
        add(String(localized: "保存画面快照")) { Task { await saveSnapshot() } }
            .isEnabled = !actionBusy && !controller.passwordInput
        menu.addItem(.separator())
        add(String(localized: "在终端中查找…")) { controller.searchOpen = true; searchFieldFocused = true }
        if allowPopOut {
            add(String(localized: "在新窗口中打开")) { popOutWindow() }
        }
        if controller.backend?.hasPromptMarkers == true {
            add(String(localized: "跳到上一条命令")) { controller.backend?.jumpToPreviousPrompt() }
            add(String(localized: "跳到下一条命令")) { controller.backend?.jumpToNextPrompt() }
        }
        if controller.running { add(String(localized: "中断当前命令 (Ctrl+C)")) { if controller.running { confirmInterrupt = true } } }
        if !controller.live, !controller.exited {
            add(String(localized: "重新连接")) {
                if !controller.live, !controller.exited { controller.reconnect(host: workbench.host, terminalId: terminalId, clientId: resolvedClientId) }
            }
        }
        if onTerminate != nil {
            menu.addItem(.separator())
            add(String(localized: "关闭当前 Shell")) { onTerminate?() }
        }
        if menuAnchor.popUp(menu) { selected?() }
    }

    private func interrupt() async {
        do {
            _ = try await workbench.host.api?.interruptTerminal(id: terminalId)
            error = nil
        } catch {
            self.error = error.riffetMessage
        }
    }

    private func showNotice(_ message: String) {
        statusNoticeTask?.cancel()
        statusNotice = message
        statusNoticeTask = Task {
            try? await Task.sleep(for: .milliseconds(2800))
            if !Task.isCancelled { statusNotice = nil }
        }
    }

    private func runAction(_ work: (RiffetApi) async throws -> Void) async {
        guard !actionBusy else { return }
        guard let api = workbench.host.api else {
            error = String(localized: "服务器未连接，请稍后重试")
            return
        }
        actionBusy = true
        error = nil
        defer { actionBusy = false }
        do {
            try await work(api)
        } catch {
            self.error = error.riffetStatus == 404
                ? String(localized: "此服务器没有提供该终端操作")
                : error.riffetMessage
        }
    }

    private func loadRecordingStatus() async {
        guard let api = workbench.host.api else { return }
        if let status = try? await api.terminalRecording(id: terminalId) {
            recordingStatus = status
        }
    }

    private func commitRename() async {
        let trimmed = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        await runAction { api in
            let updated = try await api.patchTerminal(
                id: terminalId,
                title: trimmed.isEmpty ? nil : trimmed,
                clearTitle: trimmed.isEmpty,
                agentWritable: nil
            )
            controller.applyInfo(updated)
        }
    }

    private func toggleAgentWritable() async {
        let next = !controller.agentWritable
        await runAction { api in
            let updated = try await api.patchTerminal(
                id: terminalId,
                title: nil,
                clearTitle: false,
                agentWritable: KotlinBoolean(bool: next)
            )
            controller.applyInfo(updated)
        }
    }

    private func toggleRecording() async {
        let stopping = recordingActive
        guard !controller.passwordInput || stopping else { return }
        await runAction { api in
            let status = stopping
                ? try await api.stopTerminalRecording(id: terminalId)
                : try await api.startTerminalRecording(id: terminalId)
            recordingStatus = status
            controller.updateRecording(status.active)
            showNotice(status.active ? String(localized: "已开始终端录制") : String(localized: "已停止终端录制"))
        }
    }

    private func downloadRecording(fileName: String) async {
        await runAction { api in
            if try await TerminalActions.saveRecording(api: api, terminalId: terminalId, suggestedName: fileName) {
                showNotice(String(localized: "已保存录制文件"))
            }
        }
    }

    private func saveSnapshot() async {
        guard !controller.passwordInput else { return }
        await runAction { api in
            _ = try await api.saveTerminalSnapshot(id: terminalId)
            showNotice(String(localized: "已保存画面快照"))
        }
    }

    private func quoteSelectionToChat() {
        guard !controller.passwordInput, let selected = controller.backend?.selectedText() else { return }
        let formatted = TerminalActions.formatQuote(label: displayTitle, cwd: controller.cwd, text: selected)
        deliverQuote(formatted)
        controller.backend?.clearSelection()
    }

    private func quoteRecentOutputToChat() async {
        guard !controller.passwordInput else { return }
        await runAction { api in
            guard let recent = try await TerminalActions.fetchRecentOutput(
                api: api, terminalId: terminalId, isPasswordInput: { controller.passwordInput }
            ) else {
                showNotice(String(localized: "当前没有可用的最近输出"))
                return
            }
            let formatted = TerminalActions.formatQuote(
                label: displayTitle,
                cwd: recent.cwd ?? controller.cwd,
                text: recent.text,
                command: recent.command
            )
            deliverQuote(formatted)
        }
    }

    private func copyRecentOutput() async {
        guard !controller.passwordInput else { return }
        await runAction { api in
            guard let recent = try await TerminalActions.fetchRecentOutput(
                api: api, terminalId: terminalId, isPasswordInput: { controller.passwordInput }
            ) else {
                showNotice(String(localized: "当前没有可用的最近输出"))
                return
            }
            copyToPasteboard(recent.text)
            showNotice(String(localized: "已复制最近输出"))
        }
    }

    private func deliverQuote(_ formatted: String) {
        if workbench.showsTerminalPage { workbench.showsTerminalPage = false }
        NotificationCenter.default.post(
            name: .riffetQuoteToComposer,
            object: workbench,
            userInfo: ["text": formatted]
        )
    }
}

extension TerminalSurface where Accessory == EmptyView {
    init(workbench: Workbench, terminalId: String, title: String = String(localized: "Agent 终端"), options: [(id: String, title: String)] = [],
         onSelect: ((String) -> Void)? = nil, onNew: (() -> Void)? = nil, onTerminate: (() -> Void)? = nil,
         onPopOut: (() -> Void)? = nil, allowPopOut: Bool = true,
         clientIdOverride: String? = nil, controllerOverride: TerminalController? = nil) {
        self.init(workbench: workbench, terminalId: terminalId, title: title, options: options,
                  onSelect: onSelect, onNew: onNew, onTerminate: onTerminate, onPopOut: onPopOut,
                  allowPopOut: allowPopOut, clientIdOverride: clientIdOverride,
                  controllerOverride: controllerOverride, accessory: { EmptyView() })
    }
}

private struct TerminalHost: NSViewRepresentable {
    let controller: TerminalController
    let theme: ThemeEntry
    let dark: Bool
    let visible: Bool
    let fontFamily: String
    let fontSize: CGFloat
    let fontWeight: TerminalFontWeight
    /// The plugin fonts in effect; a change re-applies the surface.
    let fonts: String
    let cursorStyle: TerminalCursorShape
    let cursorBlink: Bool
    let optionAsMeta: Bool
    let copyOnSelect: Bool
    let rightClick: TerminalRightClickBehavior
    let scrollOnInput: Bool
    let scrollOnOutput: Bool
    let scrollSensitivity: Double
    var backendKind: TerminalBackendKind = .swiftTerm

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSView {
        if let existing = controller.backend {
            context.coordinator.backend = existing
            apply(coordinator: context.coordinator)
            existing.surfaceView.isHidden = !visible
            return existing.surfaceView
        }
        let backend = backendKind.makeSurface(frame: NSRect(x: 0, y: 0, width: 600, height: 400))
        context.coordinator.backend = backend
        controller.attach(backend)
        apply(coordinator: context.coordinator)
        backend.surfaceView.isHidden = !visible
        return backend.surfaceView
    }

    func updateNSView(_ view: NSView, context: Context) {
        apply(coordinator: context.coordinator)
        if view.isHidden != !visible {
            view.isHidden = !visible
            if !visible, let scroll = context.coordinator.backend as? TerminalScrollView,
               scroll.window?.firstResponder === scroll.live {
                scroll.window?.makeFirstResponder(nil)
            }
        }
    }

    /// The surface follows the app's palette and the ANSI set follows its theme (`terminal-theme.ts`).
    private func apply(coordinator: Coordinator) {
        let key = "\(theme.id)|\(theme.revision)|\(dark)|\(fontFamily)|\(fontSize)|\(fontWeight.rawValue)|\(fonts)|\(cursorStyle.rawValue)|\(cursorBlink)|\(optionAsMeta)|\(copyOnSelect)|\(rightClick.rawValue)|\(scrollOnInput)|\(scrollOnOutput)|\(scrollSensitivity)"
        guard coordinator.applied != key else { return }
        coordinator.applied = key
        controller.applyAppearance(theme: theme, dark: dark, fontSize: fontSize)
    }

    final class Coordinator {
        var applied = ""
        var backend: (any TerminalSurfaceBackend)?
    }
}
