import AppKit
import UniformTypeIdentifiers
import SwiftUI
import RiffetKit

@MainActor
@Observable
final class TerminalController {
    private(set) var status = String(localized: "正在连接…")
    private(set) var live = false
    private(set) var exited = false
    private(set) var running = false
    private(set) var hasControl = false
    private(set) var atBottom = true
    /// The first snapshot (or output) has reached the screen; until then the area says it is connecting.
    private(set) var hasOutput = false
    private(set) var bellFlash = false
    private(set) var info: TerminalInfo?
    private(set) var paneTitle: String?
    private(set) var customTitle: String?
    private(set) var foregroundCommand: String?
    private(set) var cwd: String?
    private(set) var lastExitCode: Int?
    private(set) var passwordInput = false
    private(set) var listeningPorts: [TerminalListeningPort] = []
    private(set) var agentWritable = false
    private(set) var recording = false
    private(set) var commandRunning: Bool?
    private(set) var cgroupOomKills: Int64 = 0
    private(set) var hasSelection = false
    var searchOpen = false
    private(set) var pasteNotice: String?
    private(set) var pasting = false
    /// The connection cannot be made without the reader doing something (not paired, not connected).
    private(set) var failed = false
    @ObservationIgnored var onInfoChanged: ((TerminalInfo) -> Void)?
    @ObservationIgnored var connection: TerminalConnection?
    @ObservationIgnored private var readingLiveOutput = false
    @ObservationIgnored private var confirmingClipboardWrite = false
    /// Retained while this controller lives in [TerminalDock]'s bounded keep-alive pool so switching
    /// tabs or collapsing the dock restores the live scrollback and selection instantly.
    @ObservationIgnored private(set) var backend: (any TerminalSurfaceBackend)?
    private let subscriptions = FlowSubscriptions()
    /// Output that arrived before the terminal surface was attached; the newest [pendingLimit] bytes at most.
    @ObservationIgnored private var pending: [(String, Bool, Int, Int)] = []
    @ObservationIgnored private var pendingBytes = 0
    private static let pendingLimit = Int(BudgetsKt.TERMINAL_BUDGET_SURFACE_CAPTURE_BYTES)
    @ObservationIgnored private var renderedGrid: (cols: Int, rows: Int)?
    @ObservationIgnored private var connectionRevision = 0
    @ObservationIgnored private var appearanceKey = ""
    @ObservationIgnored private var launchAppearance: TerminalAppearance?
    @ObservationIgnored private var appearanceConfiguration: (theme: ThemeEntry, dark: Bool, fontSize: CGFloat)?
    @ObservationIgnored private var colors: (foreground: Int32, background: Int32, ansi: KotlinIntArray)?
    @ObservationIgnored private var refreshSnapshot: (() -> Void)?
    @ObservationIgnored private var retintStore: TerminalRetint?
    private var retint: TerminalRetint {
        if let retintStore { return retintStore }
        let made = makeRetint()
        retintStore = made
        return made
    }

    /// The page may go while a connection is open (a view that never disappeared cleanly); the socket must not outlive it.
    deinit {
        connection?.close()
    }

    func displayTitle(fallback: String) -> String {
        for candidate in [customTitle, paneTitle, foregroundCommand] {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return fallback
    }

    func applyInfo(_ info: TerminalInfo) {
        self.info = info
        if launchAppearance?.foreground != info.appearance?.foreground || launchAppearance?.background != info.appearance?.background {
            launchAppearance = info.appearance
            if let config = appearanceConfiguration { applyAppearance(theme: config.theme, dark: config.dark, fontSize: config.fontSize) }
        }
        running = info.state == .running
        customTitle = info.customTitle
        paneTitle = info.paneTitle
        foregroundCommand = info.foregroundCommand
        cwd = info.cwd
        if let code = info.lastExitCode { lastExitCode = Int(code.int64Value) }
        let nextPassword = info.passwordInput?.boolValue ?? false
        if passwordInput != nextPassword {
            passwordInput = nextPassword
            backend?.passwordInput = nextPassword
        }
        listeningPorts = info.listeningPorts ?? []
        agentWritable = info.agentWritable?.boolValue ?? false
        recording = info.recording?.boolValue ?? false
        commandRunning = info.commandRunning?.boolValue
        cgroupOomKills = info.cgroupOomKills?.int64Value ?? 0
        onInfoChanged?(info)
    }

    func updateRecording(_ active: Bool) {
        recording = active
    }

    func makeRetint() -> TerminalRetint {
        let tint = TerminalRetint { KotlinDouble(value: 0) }
        if let colors { tint.configure(foreground: colors.foreground, background: colors.background, ansi: colors.ansi) }
        return tint
    }

    /// Install concrete colors for the requested appearance, rather than resolving dynamic
    /// NSColors against whichever window happens to be current during SwiftUI's update.
    func applyAppearance(theme: ThemeEntry, dark appDark: Bool, fontSize: CGFloat) {
        appearanceConfiguration = (theme, appDark, fontSize)
        // Without a recorded appearance the pane keeps riffet-mux's default colours, painted with this theme.
        let page = appDark ? theme.values.dark : theme.values.light
        let appearance = launchAppearance ?? TerminalAppearance(foreground: String(page.fg.hex.prefix(7)), background: String(page.bg.hex.prefix(7)))
        let dark = appearance.dark
        let foreground = RiffetRGBA(hex: appearance.foreground) ?? theme.values.dark.fg
        let background = RiffetRGBA(hex: appearance.background) ?? theme.values.dark.bg
        guard let backend else { return }
        // The revision is part of the key: editing a custom theme keeps its id and changes every
        // colour, so id and mode alone would leave the running terminal on the old palette.
        // Font size and family stay out of `key` so typography changes never trigger a reconnect.
        let key = "\(theme.id)|\(theme.revision)|\(appearance.foreground)|\(appearance.background)"
        let hadApplied = !appearanceKey.isEmpty
        let colorChanged = appearanceKey != key
        appearanceKey = key
        let palette = dark ? theme.values.dark : theme.values.light
        let ansi = TerminalANSI.colors(theme.ansi, dark: dark)
        let array = KotlinIntArray(size: 16)
        for (index, color) in ansi.enumerated() {
            array.set(index: Int32(index), value: TerminalANSI.argb(color))
        }
        colors = (TerminalANSI.argb(foreground), TerminalANSI.argb(background), array)
        if colorChanged { retintStore = nil }
        let prefs = DisplayPreferences.shared
        let surfaceAppearance = TerminalSurfaceAppearance(
            font: Self.resolveTerminalFont(family: prefs.terminalFontFamily, size: fontSize, weight: prefs.terminalFontWeight),
            foreground: TerminalANSI.nativeColor(foreground),
            background: TerminalANSI.nativeColor(background),
            cursor: TerminalANSI.nativeColor(foreground),
            cursorText: TerminalANSI.nativeColor(background),
            selection: TerminalANSI.nativeColor(palette.accent).withAlphaComponent(dark ? 0.3 : 0.18),
            ansiColors: ansi.map(TerminalANSI.color),
            dark: dark,
            cursorStyle: prefs.terminalCursorStyle,
            cursorBlink: prefs.terminalCursorBlink,
            optionAsMeta: prefs.terminalOptionAsMeta,
            copyOnSelect: prefs.terminalCopyOnSelect,
            rightClick: prefs.terminalRightClick,
            scrollOnInput: prefs.terminalScrollOnInput,
            scrollOnOutput: prefs.terminalScrollOnOutput,
            scrollSensitivity: prefs.terminalScrollSensitivity
        )
        backend.applyAppearance(surfaceAppearance)
        if let renderedGrid { backend.setRemoteGrid(cols: renderedGrid.cols, rows: renderedGrid.rows) }
        // Re-fetching a compressed protocol 4 snapshot replaces the old 2 MiB in-memory replay buffer
        // when the user switches themes on an already populated surface.
        if colorChanged, hadApplied, hasOutput {
            refreshSnapshot?()
        }
        // Watching another client's terminal must not claim input just to announce our theme.
        if colorChanged, hasControl { backend.notifyColorScheme() }
    }

    static func resolveTerminalFont(family: String, size: CGFloat, weight: TerminalFontWeight) -> NSFont {
        let trimmed = family.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            if let weighted = NSFontManager.shared.font(withFamily: trimmed, traits: [], weight: weight.managerWeight, size: size) {
                return weighted
            }
            if let exact = NSFont(name: trimmed, size: size) {
                return exact
            }
            let descriptor = NSFontDescriptor(fontAttributes: [.family: trimmed])
            if let matched = NSFont(descriptor: descriptor, size: size) {
                return matched
            }
        }
        if weight == .regular, let pluginMono = AppearanceFonts.current.mono?.nsFont(size: size) {
            return pluginMono
        }
        if let pluginMono = AppearanceFonts.current.mono?.nsFont(size: size),
           let familyName = pluginMono.familyName,
           let weighted = NSFontManager.shared.font(withFamily: familyName, traits: [], weight: weight.managerWeight, size: size) {
            return weighted
        }
        return NSFont.monospacedSystemFont(ofSize: size, weight: weight.nsWeight)
    }

    /// The id the main window claims terminals with, kept across launches. The server treats it as the
    /// lease owner, so each conversation window uses its own (`Workbench.terminalClientId`).
    static var mainClientId: String {
        if let id = UserDefaults.standard.string(forKey: "riffet.terminal-client") { return id }
        let id = "mac-" + UUID().uuidString.lowercased()
        UserDefaults.standard.set(id, forKey: "riffet.terminal-client")
        return id
    }

    func start(host: MacHost, terminalId: String, clientId: String) {
        guard connection == nil else { return }
        connectionRevision += 1
        let revision = connectionRevision
        refreshSnapshot = { [weak self, weak host] in
            guard let self, let host else { return }
            reconnect(host: host, terminalId: terminalId, clientId: clientId)
        }
        let inbox = TerminalOutputInbox { [weak self] data, fresh, cols, rows in
            guard let self, self.connectionRevision == revision else { return }
            self.output(data, fresh: fresh, cols: cols, rows: rows)
        }
        connection = host.openTerminal(terminalId: terminalId, clientId: clientId, onClipboardWrite: { [weak self] write in
            MainActor.assumeIsolated {
                guard let self, self.connectionRevision == revision else { return }
                self.receiveClipboardWrite(write)
            }
        }) { data, fresh, cols, rows in
            inbox.append(data, fresh: fresh.boolValue, cols: cols.intValue, rows: rows.intValue)
        }
        guard let connection else {
            status = String(localized: "未连接")
            failed = true
            return
        }
        failed = false
        subscriptions.observe(connection.link) { [weak self] link in
            guard let self else { return }
            failed = false
            switch onEnum(of: link) {
            case .connecting: status = String(localized: "正在连接…"); live = false; exited = false
            case .live: status = String(localized: "已连接"); live = true; exited = false
            case let .reconnecting(state): status = String(localized: "重新连接（第 \(state.attempt) 次）"); live = false
            case let .exited(exit): status = exit.exitCode.map { String(localized: "进程已退出（\($0.int64Value)）") } ?? String(localized: "进程已退出"); live = false; exited = true; running = false
            case .unauthenticated: status = String(localized: "设备令牌已失效，请重新配对"); live = false; failed = true
            }
        }
        subscriptions.observe(connection.info) { [weak self] info in
            guard let self else { return }
            hasControl = connection.hasControl
            backend?.controlsRemote = hasControl
            if let info { applyInfo(info) }
        }
        subscriptions.observe(connection.notice) { [weak self] notice in
            if let notice { self?.status = notice }
        }
    }

    /// Tears down the socket while preserving any attached view so `reconnect` resumes painting in place.
    private func disconnect() {
        connectionRevision += 1
        refreshSnapshot = nil
        subscriptions.cancelAll()
        connection?.close()
        connection = nil
        pending.removeAll()
        pendingBytes = 0
        hasOutput = false
        pasting = false
        pasteNotice = nil
    }

    func stop() {
        disconnect()
        backend = nil
    }

    func reconnect(host: MacHost, terminalId: String, clientId: String) {
        disconnect()
        start(host: host, terminalId: terminalId, clientId: clientId)
    }

    func focus() {
        // SwiftUI may request focus before the represented view has entered its window.
        DispatchQueue.main.async { [weak self] in
            self?.backend?.focusSurface()
        }
    }

    func attach(_ backend: any TerminalSurfaceBackend) {
        self.backend = backend
        backend.controlsRemote = hasControl
        backend.passwordInput = passwordInput
        backend.onInput = { [weak self] text in self?.connection?.sendInput(data: text) }
        backend.onAttachmentPaste = { [weak self] board in self?.pasteAttachments(board) ?? false }
        backend.onReply = { [weak self] text in self?.connection?.sendReply(data: text) }
        backend.onTextPaste = { [weak self] text in self?.connection?.paste(text: text) }
        backend.onViewportSize = { [weak self] cols, rows in self?.connection?.requestSize(cols: Int32(cols), rows: Int32(rows)) }
        backend.onScrollPositionChange = { [weak self] bottom in
            guard let self, self.atBottom != bottom else { return }
            self.atBottom = bottom
        }
        backend.onSelectionChange = { [weak self] selected in
            guard let self, self.hasSelection != selected else { return }
            self.hasSelection = selected
        }
        backend.onBell = { [weak self] in
            switch DisplayPreferences.shared.terminalBell {
            case .none: break
            case .sound: NSSound.beep()
            case .visual:
                guard let self, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
                self.bellFlash = true
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(180)) { [weak self] in
                    self?.bellFlash = false
                }
            }
        }
        backend.onClipboardCopy = { [weak self] text in
            guard let self, self.readingLiveOutput else { return }
            self.connection?.receiveEmulatorClipboardWrite(text: text)
        }
        backend.onOpenLink = { url in NSWorkspace.shared.open(url) }
        backend.onCommandExitCode = { [weak self] code in self?.lastExitCode = code }
        backend.onOpenSearch = { [weak self] in self?.searchOpen = true }
        let waiting = pending
        pending.removeAll()
        pendingBytes = 0
        for (data, fresh, cols, rows) in waiting { output(data, fresh: fresh, cols: cols, rows: rows) }
    }

    private func receiveClipboardWrite(_ write: TerminalClipboardWrite) {
        guard !passwordInput else { return }
        switch DisplayPreferences.shared.terminalOsc52Policy {
        case .deny: return
        case .allow: copyToClipboard(write.text)
        case .ask:
            guard !confirmingClipboardWrite, backend?.surfaceView.window?.isKeyWindow == true else { return }
            confirmingClipboardWrite = true
            let revision = connectionRevision
            // The emulator or socket may call us mid-frame. Present after it returns.
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                defer { self.confirmingClipboardWrite = false }
                guard self.connectionRevision == revision, self.backend?.surfaceView.window?.isKeyWindow == true,
                      DisplayPreferences.shared.terminalOsc52Policy == .ask else { return }
                let confirmed = DrawnDialog.confirm(
                    String(localized: "允许终端写入剪贴板？"),
                    message: TerminalConnectionKt.terminalClipboardPreview(write: write),
                    action: String(localized: "写入")
                )
                guard confirmed, self.connectionRevision == revision,
                      DisplayPreferences.shared.terminalOsc52Policy != .deny else { return }
                self.copyToClipboard(write.text)
            }
        }
    }

    private func copyToClipboard(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    /// Capture the paste target before reading files; a later upload cannot move to another lease.
    private func pasteAttachments(_ board: NSPasteboard) -> Bool {
        guard !passwordInput else { return false }
        guard ComposerModel.holdsAttachment(board) else { return false }
        guard live, !pasting, let connection else {
            pasteNotice = pasting ? String(localized: "上一个附件仍在上传，本次未粘贴。") : String(localized: "终端未连接，本次未粘贴。")
            return true
        }
        pasting = true
        pasteNotice = nil
        let revision = connectionRevision
        let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        let imageData = urls.isEmpty ? NSImage(pasteboard: board)?.tiffRepresentation : nil
        let text = imageData == nil ? nil : board.string(forType: .string)
        Task { [weak self] in
            guard let self else { return }
            defer { if revision == connectionRevision { pasting = false } }
            do {
                guard revision == connectionRevision else { return }
                let epoch = try await connection.acquirePasteLease()
                guard urls.count <= 20 else { throw LocalPairing.Failure(message: String(localized: "一次最多粘贴 20 个附件")) }
                let maxFileBytes = Int(BudgetsKt.FILE_BUDGET_INLINE_ATTACHMENT_BYTES)
                guard !urls.contains(where: { ((try? $0.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? Int.max) > maxFileBytes }) else {
                    throw LocalPairing.Failure(message: String(localized: "附件超过 24 MiB"))
                }
                let files = await Task.detached(priority: .userInitiated) {
                    if !urls.isEmpty { return urls.compactMap { ComposerModel.prepare(url: $0) } }
                    guard let imageData, let png = NSBitmapImageRep(data: imageData)?.representation(using: .png, properties: [:]),
                          let file = ComposerModel.prepare(data: png, name: "paste.png", type: .png) else { return [PickedFile]() }
                    return [file]
                }.value
                guard revision == connectionRevision, self.connection === connection else { return }
                guard !files.isEmpty, urls.isEmpty || files.count == urls.count else { throw LocalPairing.Failure(message: String(localized: "无法读取附件")) }
                let result = try await connection.pasteAttachments(files: files, requestId: UUID().uuidString.lowercased(), expectedLease: epoch, text: text)
                guard revision == connectionRevision else { return }
                if result.status != "completed" { pasteNotice = String(localized: "粘贴结果未知，请检查终端后再操作") }
            } catch {
                guard revision == connectionRevision else { return }
                pasteNotice = error.riffetMessage
            }
        }
        return true
    }

    func output(_ data: String, fresh: Bool, cols: Int, rows: Int) {
        guard let backend else {
            if fresh { pending.removeAll(); pendingBytes = 0 }
            pending.append((data, fresh, cols, rows))
            pendingBytes += data.utf8.count
            // Without a view nothing drains this: keep the newest output, which is what the screen needs.
            while pendingBytes > Self.pendingLimit, pending.count > 1 {
                pendingBytes -= pending.removeFirst().0.utf8.count
            }
            return
        }
        if !hasOutput { hasOutput = true }
        if fresh {
            renderedGrid = (cols, rows)
            retint.reset()
        }
        readingLiveOutput = !fresh
        defer { readingLiveOutput = false }
        backend.feed(retint.transform(data: data), fresh: fresh, cols: cols, rows: rows)
    }
}
