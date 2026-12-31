import SwiftUI
import RiffetKit

struct ConversationComposer: View {
    let workbench: Workbench
    let session: Session
    @Bindable var draft: MessageDraft
    var supportsInterrupt = true
    var catalog: NativeBackendCatalogEntry? = nil
    var catalogLoading = false
    var catalogError: String? = nil
    /// The model panel or the options sheet closed; either may have read the catalog the page could not.
    var onOptionsClosed: () -> Void = {}
    /// Incremented by the page to put the cursor in the input (after quoting a message).
    var focusRequest = 0
    @FocusState.Binding var focused: Bool
    /// True while a model/mode/config switch or startup is settling: keeps drafting open, holds Send.
    var configSwitching = false
    /// Incremented by the page to open the model panel (e.g. from `/model`).
    var openModelPanelTrigger = 0
    /// Intercepts workbench-local `/` commands. Returns true if handled.
    var onWorkbenchCommand: ((String, String) -> Bool)? = nil
    /// Auto-opens the session terminal when a terminal-output `/` command is submitted.
    var onOpenTerminal: (() -> Void)? = nil
    var teamRoot = false
    let hasTurns: Bool
    let openOutline: () -> Void
    let pending: String?
    let interactionOffscreen: Bool
    let jumpToPending: () -> Void
    @Environment(\.phoneHomeTabs) private var homeTabs
    /// The `/` or `@` token being typed; the page docks its menu above this composer.
    @Binding var menu: ComposerMenuToken?
    let slash: NativeSlashCatalog?
    let onSent: () -> Void
    @Environment(\.sessionNavigator) private var sessionNavigator
    @State private var commandBusy = false
    @State private var files = false
    @State private var photos = false
    /// The token Escape closed; it stays closed as that token is typed on.
    @State private var dismissedMenu: ComposerMenuToken.Key?
    /// The model chip's picker panel.
    @State private var modelPanel = false
    @State private var editingMentionIndex: Int?
    /// The 技能与工具 sheet opened directly from the `+` menu.
    @State private var toolsSheet = false
    @State private var expandedEditor = false
    /// Armed send-later time; nil sends immediately. Kept per session and reset on switch.
    @State private var laterDraft = SendLaterDraft()
    @State private var sendLaterAt: Date?
    @State private var sendLaterSheet = false
    @State private var scheduleRequest: UUID?
    private var sendLaterBusy: Bool { scheduleRequest != nil }
    @State private var voice = ComposerVoice()
    @Environment(\.padLayout) private var padLayout
    @Environment(\.palette) private var palette
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var textSize
    private var voiceInput: Bool { workbench.settings?.voiceInput?.recognizer != nil }
    private var dictating: Bool { voice.dictating }
    private var voiceActive: Bool { voice.mode && voiceInput }
    private var textEmpty: Bool { voice.textEmpty(draft) }
    private var handsFree: Bool { voice.handsFree }
    private var holdInFooter: Bool { voiceActive && !textEmpty }
    private var archived: Bool { session.archivedAt != nil }
    private var quickChat: Bool { session.agentID == AgentID.chat }
    private var busy: Bool { commandBusy || workbench.sendState.sending || workbench.sendState.interrupting }
    private var canSteerNow: Bool {
        SteerRulesKt.canSteerTurn(
            control: workbench.control,
            status: workbench.status,
            capabilities: catalog?.capabilities,
            configSwitching: configSwitching,
            uncertain: !workbench.uncertain.isEmpty
        )
    }
    private var draftSteerable: Bool {
        SteerRulesKt.canSteerDraft(
            text: draft.needsExactSteerCheck ? draft.text : (draft.hasNonBlankText ? "x" : ""),
            attachments: draft.attachments,
            pendingAttachmentMimes: draft.pendingFiles.map(\.mimeType),
            references: draft.references,
            capabilities: catalog?.capabilities,
            slash: slash
        )
    }
    private var defaultSendSteers: Bool { workbench.store.prefersSteerWhileRunning() && canSteerNow && draftSteerable }
    private var modelName: String { NativeConfigurationSummary.shortModel(catalog: catalog, selection: session.model) }
    /// How full the context window is, once the agent has reported it for this session.
    private var contextRatio: Double? {
        guard workbench.selected?.id == session.id, let context = workbench.context, context.size > 0, context.used >= 0 else { return nil }
        return Double(context.used) / Double(context.size)
    }
    /// Durable sends auto-resume sleeping runtimes on the server; only an offline linked server blocks sending.
    private var acceptsMessages: Bool { workbench.serverBadge(for: session.id)?.offline != true }
    private var hasContent: Bool { draft.hasContent }
    /// Focused or holding a draft the card grows its footer; otherwise it stays one line.
    private var expanded: Bool { focused || voice.hasContent(hasContent) || handsFree || padLayout.isTablet || modelPanel }
    private var canStopTurn: Bool {
        workbench.canStopStartingRun || (workbench.control.map { $0.activeTurn?.canStop == true } ?? (supportsInterrupt && workbench.working))
    }
    private var stopAvailable: Bool { canStopTurn || supportsInterrupt && workbench.backgroundSubagents > 0 }
    private var canStop: Bool {
        !archived && session.terminalHold == nil && workbench.isConnected &&
            workbench.serverBadge(for: session.id)?.offline != true &&
            stopAvailable && !workbench.sendState.interrupting &&
            (!workbench.sendState.sending || workbench.control?.stops != nil)
    }
    private var showsStop: Bool {
        workbench.sendState.interrupting || (stopAvailable && (!draft.canSend || workbench.sendState.sending && canStop))
    }
    private var placeholder: String {
        if !draft.hasText && !draft.attachments.isEmpty { return String(localized: "为附件补充说明…", bundle: .riffet) }
        if defaultSendSteers { return String(localized: "补充当前任务…", bundle: .riffet) }
        if workbench.working && pending == nil { return String(localized: "输入下一条消息…", bundle: .riffet) }
        if session.agentID == AgentID.chat { return String(localized: "发送消息…", bundle: .riffet) }
        return String(localized: "给 Agent 发送消息", bundle: .riffet)
    }
    /// Selecting transcript text takes focus away from the field, but leaves a draft in place.
    private var reading: Bool {
        !teamRoot && !padLayout.isTablet && !focused && !voiceActive && !handsFree &&
            !hasContent && !draft.uploading && !dictating && !modelPanel && !expandedEditor &&
            !files && !photos && !toolsSheet && !sendLaterSheet && menu == nil && sendLaterAt == nil
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap) {
            if archived {
                HStack { Text("会话已归档").foregroundStyle(palette.fg3); Spacer(); Button("恢复会话") { Task { await workbench.update(session, archived: false) } }.tint(palette.accent) }
                    .riffetFont(.label).padding(.horizontal, 16).frame(minHeight: ConversationComposer.barHeight).riffetComposerSurface()
            } else if session.terminalHold != nil {
                if workbench.control?.blockage == nil { TerminalHoldBar(workbench: workbench, sessionID: session.id) }
            } else {
                // Keep the text field mounted: quote, dictation and keyboard focus share this field.
                card
                    .frame(height: reading ? RiffetMetrics.hitTarget : nil)
                    .opacity(reading ? 0 : 1)
                    .allowsHitTesting(!reading)
                    .accessibilityHidden(reading)
                    .overlay {
                        if reading {
                            RiffetReadingBar(pending: pending, offscreen: interactionOffscreen,
                                hasTurns: hasTurns, outline: openOutline,
                                jump: jumpToPending, reply: { focused = true })
                        }
                    }
            }
        }
    }

    private var surface: some View {
        Group {
            if teamRoot {
                RiffetHomeDock(tabs: homeTabs, writing: focused || handsFree) { editor }
                    .riffetHomeDockInsets()
            } else {
                editor.padding(.horizontal, reading ? RiffetMetrics.pageInset : RiffetMetrics.groupGap).padding(.bottom, RiffetMetrics.terminalInset)
            }
        }
        .padding(.top, RiffetMetrics.floatingGap / 2)
        .riffetAnimation(RiffetMotion.release, value: reading)
        .riffetAnimation(RiffetMotion.release, value: expanded)
    }

    var body: some View {
        surface.riffetTypeBoundary()
        // No 完成 bar over the keyboard: dragging the transcript down puts it away (`keyboardDismissMode`).
        .sheet(isPresented: $files) { DocumentAttachmentPicker(allowLargeFiles: !quickChat) { [picked] in picked($0); files = false } }
        .sheet(isPresented: $photos) { PhotoAttachmentPicker(allowLargeFiles: !quickChat) { [picked] in picked($0); photos = false } }
        .attachmentDrop(enabled: !archived && !draft.uploading, allowLargeFiles: !quickChat, picked)
        .sheet(isPresented: $expandedEditor) { expandedEditorSheet }
        .sheet(isPresented: $sendLaterSheet) {
            SendLaterTimeSheet(
                initial: sendLaterAt ?? SendLater.Preset.oneHour.date(),
                onCancel: { sendLaterSheet = false },
                onConfirm: { at in sendLaterSheet = false; pickSendLater(at) }
            )
        }
        .sheet(isPresented: $toolsSheet) {
            NavigationStack {
                SessionOptionsView(workbench: workbench, session: session, focus: .tools, initialCatalog: catalog)
            }
            .presentationDetents(textSize.isAccessibilitySize ? [.large] : [.medium, .large])
        }
        .sheet(isPresented: Binding(
            get: { editingMentionIndex != nil && draft.mentions.indices.contains(editingMentionIndex ?? -1) },
            set: { if !$0 { editingMentionIndex = nil } }
        )) {
            if let index = editingMentionIndex, draft.mentions.indices.contains(index) {
                AgentMentionOverrideSheet(workbench: workbench, mention: draft.mentions[index], projectID: session.projectId) { profileId, model in
                    draft.updateMention(at: index, profileId: profileId, model: model)
                }
                .presentationDetents([.medium, .large])
            }
        }
        .riffetTypeBoundary()
        .focusedSceneValue(\.workbenchSend,
            canSend ? { send(interrupt: false) } : nil)
        .focusedSceneValue(\.workbenchInterrupt,
            canStop ? stop : nil)
        .background {
            ComposerTextObserver(draft: draft) { old, value in
                draft.trimMention(from: old, to: value)
                updateMenu(value)
            }
        }
        .onChange(of: focused) { _, now in
            if !now { draft.dropBlankText() }
            if now, voice.mode { voice.setMode(false) }
        }
        .onAppear { draft.dropBlankText() }
        .onChange(of: voice.mode) { _, on in if on { focused = false } }
        .onChange(of: focusRequest) { _, _ in
            voice.setMode(false)
            Task { focused = true }
        }
        .onChange(of: session.id) { _, _ in
            // An armed time belongs to the session it was picked for; a switch must not carry it over.
            sendLaterAt = nil
            sendLaterSheet = false
            scheduleRequest = nil
        }
        .onChange(of: openModelPanelTrigger) { _, count in
            if count > 0 { focused = false; modelPanel = true }
        }
        .onChange(of: scenePhase) { _, phase in
            voice.scenePhaseChanged(phase)
        }
        .onDisappear(perform: handleDisappear)
    }

    private func handleDisappear() {
        draft.cancelUploads()
        voice.teardown()
    }

    private var expandedEditorSheet: some View {
        NavigationStack {
            TextEditor(text: $draft.text).modifier(ConversationReadingFont()).padding(12).scrollContentBackground(.hidden)
                .accessibilityIdentifier("expandedMessageComposer")
                .navigationTitle(String(localized: "编辑消息", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("收起") { draft.save(); expandedEditor = false } }
                    ToolbarItem(placement: .confirmationAction) { Button(defaultSendSteers ? "补充到当前任务" : workbench.working ? "加入队列" : "发送") { primarySend() }.disabled(!acceptsMessages || !draft.canSend || busy || voice.dictating || sendLaterBusy).accessibilityLabel(sendLabel) }
                }
        }.presentationDetents([.large])
    }
    private var voiceToggle: some View {
        ComposerVoiceToggle(voice: voice, keyboard: { Task { focused = true } }) { toolGlyph($0) }
    }
    private func holdBar(height: CGFloat) -> some View {
        ComposerHoldBar(voice: voice, draft: draft, host: workbench.host, hasContent: hasContent, height: height, unfocus: { focused = false })
    }
    private var supportsSessionReferences: Bool { catalog?.capabilities.supportsSessionReferences == true }
    /// Command availability comes from the server. File and session references have their own rules.
    private func updateMenu(_ value: String) {
        guard let token = ComposerMenuToken.detect(in: value), token.kind == .slash || !quickChat || supportsSessionReferences else {
            dismissedMenu = nil
            if menu != nil { menu = nil }
            return
        }
        if dismissedMenu == token.key { if menu != nil { menu = nil }; return }
        if menu != token { menu = token }
    }
    /// The plus menu's entries put the sigil in the draft, which opens the docked menu.
    private func insertTrigger(_ sigil: String) {
        if let last = draft.text.last, !last.isWhitespace { draft.text += " " }
        draft.text += sigil
        focused = true
    }
    /// One floating card. The input keeps a single call site; focus and content only add the footer.
    private var card: some View {
        VStack(spacing: 0) {
            attachmentChips
            let liveMentions = draft.liveMentions()
            if !liveMentions.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(liveMentions.enumerated()), id: \.offset) { _, mention in
                            let label = AgentMentionRulesKt.agentMentionLabel(mention: mention, fallbackLabel: nil)
                            let modelHint = mention.model?.isEmpty == false ? " · \(mention.model!)" : ""
                            Button {
                                if mention.memberId == nil,
                                   let idx = draft.mentions.firstIndex(where: { $0.backendId == mention.backendId && $0.memberId == nil }) {
                                    editingMentionIndex = idx
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Text("@\(label)\(modelHint)")
                                        .riffetFont(.caption, weight: .medium)
                                        .foregroundStyle(palette.accent)
                                        .lineLimit(1)
                                    if mention.memberId == nil {
                                        Image(systemName: "chevron.down")
                                            .riffetFont(.caption)
                                            .foregroundStyle(palette.accent)
                                    }
                                }
                                .padding(.horizontal, RiffetMetrics.floatingGap)
                                .padding(.vertical, RiffetMetrics.floatingGap / 2)
                                .background(palette.accentSoft, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, RiffetMetrics.groupInset)
                    .padding(.top, RiffetMetrics.floatingGap)
                }
            }
            HStack(alignment: .center, spacing: 0) {
                if !expanded { plusMenu; if voiceInput { voiceToggle } }
                if voiceActive && textEmpty && !handsFree {
                    // Where the draft's text would be: the same left edge, and the right edge the send button keeps. Open,
                    // the bar's top inset equals its gap above the send button, and the card keeps its height.
                    holdBar(height: expanded ? RiffetMetrics.hitTarget : RiffetMetrics.sendButton)
                        .padding(.leading, expanded ? RiffetMetrics.groupInset : 0).padding(.trailing, Self.sendEdge)
                        .padding(.top, expanded ? RiffetMetrics.groupInset : 0).padding(.bottom, expanded ? RiffetMetrics.groupInset - Self.sendInset : 0)
                } else {
                ComposerInputLeaf(
                    draft: draft,
                    voice: voice,
                    placeholder: placeholder,
                    focused: $focused,
                    isFocused: focused,
                    textSize: textSize,
                    dictating: dictating,
                    expanded: expanded,
                    onEscape: {
                        guard let token = menu else { return false }
                        dismissedMenu = token.key; menu = nil
                        return true
                    }
                )
                }
                if focused {
                    Button { expandedEditor = true } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right").riffetFont(.caption).foregroundStyle(palette.fg4)
                            .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
                    }.buttonStyle(RiffetDimPressStyle()).accessibilityLabel("展开编辑器").accessibilityIdentifier("expandComposer")
                } else if !expanded && showsStop && (pending == nil || padLayout.isTablet) {
                    stopButton
                }
            }
            // One line, the send button as far from the card's top and bottom as from its right edge.
            .frame(minHeight: expanded ? nil : ConversationComposer.barHeight)
            .padding(.leading, expanded ? 0 : Self.toolsLeading).padding(.trailing, expanded ? 0 : Self.toolsTrailing)
            if expanded { footer.transition(.opacity) }
        }
        .riffetComposerSurface(plain: teamRoot)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { voice.hold.composerFrame = $0 }
    }
    private var footer: some View {
        Group {
            if let dictation = voice.dictation, dictating, !voice.hold.session {
                DictationBar(state: dictation, cancel: { voice.cancel() }, finish: { voice.finish() }, retry: { voice.retry() })
            } else { tools }
        }.padding(.leading, Self.toolsLeading).padding(.trailing, Self.toolsTrailing).padding(.bottom, 2)
    }
    /// The card's rows line up on the draft's left edge (`groupInset`): the plus glyph is centred in its 40pt slot, so the
    /// row starts this far in. The send button's circle sits `sendInset` inside its 44pt slot; the row ends `toolsTrailing`
    /// in, so its right edge is `sendEdge` from the card, and the hold bar ends on the same line.
    private static let toolsLeading: CGFloat = RiffetMetrics.groupInset - (toolWidth - glyphSize) / 2
    private static let toolsTrailing: CGFloat = 4
    private static let sendInset: CGFloat = (RiffetMetrics.hitTarget - RiffetMetrics.sendButton) / 2
    private static let sendEdge: CGFloat = toolsTrailing + sendInset
    /// The one-line forms: the empty, unfocused input and the bars that stand in for it. The send button is as far
    /// from the card's top and bottom as from its right edge.
    static let barHeight: CGFloat = RiffetMetrics.sendButton + 2 * sendEdge
    private static let toolWidth: CGFloat = 40
    private static let glyphSize: CGFloat = 20
    private var canSend: Bool { acceptsMessages && !configSwitching && draft.canSend && !draft.uploading && !busy && !voice.dictating && !sendLaterBusy }
    private var sendLabel: String {
        if let at = sendLaterAt { return String(localized: "定时发送：\(SendLater.label(at))", bundle: .riffet) }
        return defaultSendSteers ? String(localized: "补充到当前任务", bundle: .riffet) : workbench.working ? String(localized: "加入发送队列", bundle: .riffet) : String(localized: "发送消息", bundle: .riffet)
    }
    private var tools: some View {
        HStack(spacing: 0) {
            plusMenu
            if voiceInput { voiceToggle }
            if holdInFooter { holdBar(height: RiffetMetrics.sendButton).padding(.horizontal, RiffetMetrics.floatingGap) } else if !padLayout.isTablet { Spacer(minLength: RiffetMetrics.floatingGap) }
            if !holdInFooter { RiffetModelLabel(title: modelName, context: contextRatio, loading: catalogLoading, failed: catalogError != nil) { modelPanel = true }
                .accessibilityLabel(String(localized: "模型：\(modelName)", bundle: .riffet))
                .accessibilityValue(catalogLoading ? String(localized: "正在加载", bundle: .riffet) : catalogError ?? contextRatio.map { String(localized: "上下文已用 \($0.formatted(.percent.precision(.fractionLength(0))))", bundle: .riffet) } ?? "")
                .accessibilityHint("查看模型、参数、模式与权限").accessibilityIdentifier("modelPicker")
                .layoutPriority(1)
                .riffetAdaptivePicker(isPresented: $modelPanel, modelPanel: true, onDismiss: onOptionsClosed) {
                    SessionModelPanel(workbench: workbench, session: session, catalog: catalog,
                                      more: { AnyView(SessionOptionsView(workbench: workbench, session: session, focus: .settings)) },
                                      close: { modelPanel = false })
                }
            }
            if padLayout.isTablet && !holdInFooter { Spacer(minLength: RiffetMetrics.floatingGap) }
            if !holdInFooter && (sendLaterAt != nil || workbench.settings?.composerSendLater?.boolValue == true) {
                SendLaterControl(
                    at: sendLaterAt,
                    enabled: acceptsMessages && !configSwitching,
                    busy: sendLaterBusy,
                    onPick: pickSendLater,
                    onClear: { sendLaterAt = nil },
                    onCustom: { sendLaterSheet = true }
                )
            }
            if draft.uploading { ProgressView().frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget) }
            else if showsStop { stopButton }
            else {
                RiffetSendButton(enabled: canSend, busy: sendLaterBusy) { primarySend() }
                    .accessibilityLabel(sendLabel).accessibilityIdentifier("sendMessage")
                    .contextMenu {
                        Button(String(localized: "稍后发送", bundle: .riffet)) { sendLaterSheet = true }
                            .disabled(!acceptsMessages || configSwitching || sendLaterBusy)
                        if defaultSendSteers { Button("加入队列") { send(interrupt: false, enqueue: true) }.disabled(!acceptsMessages || !draft.canSend || busy || voice.dictating) }
                        if canStopTurn { Button("停止当前任务", action: stop).disabled(!canStop) }
                        if workbench.working && canStopTurn {
                            Button("停止并发送") { send(interrupt: true) }.disabled(!acceptsMessages || !draft.canSend || busy || voice.dictating)
                        }
                    }
            }
        }
    }
    private func stop() {
        Task { await workbench.interrupt(sessionID: session.id) }
    }

    private var stopButton: some View {
        Group {
            if workbench.sendState.interrupting { ProgressView().frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget) }
            else {
                RiffetSendButton(enabled: canStop, stop: true, action: stop)
            }
        }
        .disabled(!canStop)
        .accessibilityLabel(workbench.sendState.interrupting ? String(localized: "停止中", bundle: .riffet)
                            : canStopTurn ? String(localized: "停止当前任务", bundle: .riffet)
                            : String(localized: "停止后台任务", bundle: .riffet))
        .accessibilityIdentifier("stopTask")
    }
    /// A footer tool's symbol: the plus and the mic.
    private func toolGlyph(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: Self.glyphSize)).foregroundStyle(palette.fg)
            .frame(width: Self.toolWidth, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
    }
    private var showsToolsInPlus: Bool {
        guard !quickChat, !archived, let capabilities = catalog?.capabilities else { return false }
        return capabilities.supportsRiffetTools || ExtensionsOff.shared.toggles(capabilities: capabilities) != nil
    }
    private var toolsSummaryInPlus: String {
        let picks = ToolGroups.shared.picks(groups: session.toolGroups)
        let off = ExtensionsOff.shared.clean(value: session.extensionsOff)
        let switches = ExtensionsOff.shared.toggles(capabilities: catalog?.capabilities) != nil
        return ToolsPick.summary(picks, off: switches ? off.count : 0, switches: switches)
    }
    private var plusMenu: some View {
        Menu {
            Button("选择照片", systemImage: "photo") { photos = true }
            Button("选择文件", systemImage: "doc") { files = true }
            // A quick chat has no project files to cite and no commands or skills.
            if !quickChat {
                Divider()
                let citeTitle = catalog?.capabilities.supportsSessionReferences == true
                    ? String(localized: "引用文件或会话", bundle: .riffet)
                    : String(localized: "引用项目文件", bundle: .riffet)
                Button(citeTitle, systemImage: "at") { insertTrigger("@") }
                Button(String(localized: "命令与技能", bundle: .riffet), systemImage: "slash.circle") { insertTrigger("/") }
            }
            if showsToolsInPlus {
                Divider()
                Button {
                    focused = false
                    toolsSheet = true
                } label: {
                    Label(String(localized: "技能与工具", bundle: .riffet), systemImage: "puzzlepiece.extension")
                    Text(toolsSummaryInPlus)
                }
            }
        } label: {
            toolGlyph("plus")
        }.disabled(draft.uploading).accessibilityLabel("添加附件、引用或命令")
    }
    private static func isImageMime(_ mimeType: String) -> Bool {
        let lower = mimeType.lowercased()
        return lower.hasPrefix("image/") && lower != "image/svg+xml"
    }

    @ViewBuilder private var attachmentChips: some View {
        let pendingImages = draft.pendingFiles.filter { Self.isImageMime($0.mimeType) }
        let pendingNonImages = draft.pendingFiles.filter { !Self.isImageMime($0.mimeType) }
        let uploadedImages = draft.attachments.filter { Self.isImageMime($0.mimeType) }
        let uploadedNonImages = draft.attachments.filter { !Self.isImageMime($0.mimeType) }
        let hasReferences = !draft.references.isEmpty
        let hasImages = !pendingImages.isEmpty || !uploadedImages.isEmpty
        let hasFiles = !pendingNonImages.isEmpty || !uploadedNonImages.isEmpty
        if hasReferences || hasImages || hasFiles {
            VStack(alignment: .leading, spacing: 8) {
                // 1. Context reference chips row (session references & file references).
                if hasReferences {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(Array(draft.references.enumerated()), id: \.offset) { _, reference in
                                let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
                                HStack(spacing: 4) {
                                    if reference.kind == "session", let id = reference.sessionId {
                                        Button { draft.save(); Task { await workbench.open(sessionID: id) } } label: {
                                            Label(reference.title ?? id, systemImage: "text.bubble")
                                                .foregroundStyle(palette.fg2)
                                                .lineLimit(1)
                                        }.buttonStyle(.plain)
                                    } else {
                                        Label((reference.path as NSString).lastPathComponent, systemImage: "at")
                                            .foregroundStyle(palette.fg2)
                                            .lineLimit(1)
                                    }
                                    Button(String(localized: "移除引用", bundle: .riffet), systemImage: "xmark.circle.fill") {
                                        draft.references.removeAll { $0 == reference }
                                    }
                                    .labelStyle(.iconOnly)
                                    .foregroundStyle(palette.fg3)
                                    .frame(width: 28, height: 28)
                                    .contentShape(Rectangle().inset(by: -8))
                                }
                                .riffetFont(.caption)
                                .padding(.leading, RiffetSidePanes.barGap)
                                .padding(.trailing, RiffetSidePanes.subtitleGap / 2)
                                .frame(minHeight: 28)
                                .background(palette.bgSubtle, in: shape)
                                .overlay {
                                    shape.strokeBorder(palette.line, lineWidth: 1)
                                        .allowsHitTesting(false)
                                }
                            }
                        }
                        .padding(.horizontal, RiffetMetrics.groupGap)
                    }
                    .scrollIndicators(.hidden)
                }

                // 2. 64×64 image horizontal thumbnail rail.
                if hasImages {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(pendingImages) { file in
                                ComposerPendingImageTile(file: file, draft: draft, workbench: workbench, projectID: session.projectId)
                            }
                            ForEach(uploadedImages, id: \.id) { attachment in
                                ComposerThumbnail(workbench: workbench, attachmentID: attachment.id, name: attachment.name) {
                                    draft.attachments.removeAll { $0.id == attachment.id }
                                }
                            }
                        }
                        .padding(.horizontal, RiffetMetrics.groupGap)
                    }
                    .scrollIndicators(.hidden)
                }

                // 3. 44pt two-line structured file cards row.
                if hasFiles {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(pendingNonImages) { file in
                                ComposerPendingFileCard(file: file, draft: draft, workbench: workbench, projectID: session.projectId)
                            }
                            ForEach(uploadedNonImages, id: \.id) { attachment in
                                ConversationFileCardSurface(
                                    name: attachment.name,
                                    mimeType: attachment.mimeType,
                                    subtitle: conversationFileMeta(name: attachment.name, size: attachment.size)
                                ) {
                                    Button(String(localized: "移除附件", bundle: .riffet), systemImage: "xmark.circle.fill") {
                                        draft.attachments.removeAll { $0.id == attachment.id }
                                    }
                                    .labelStyle(.iconOnly)
                                    .riffetFont(.caption)
                                    .foregroundStyle(palette.fg3)
                                    .frame(width: 28, height: 36)
                                    .contentShape(Rectangle().inset(by: -8))
                                }
                            }
                        }
                        .padding(.horizontal, RiffetMetrics.groupGap)
                    }
                    .scrollIndicators(.hidden)
                }
            }
            .padding(.top, RiffetMetrics.groupGap)
        }
    }
    private var picked: (Result<[ImportedAttachment], Error>) -> Void {
        draft.attachmentReceiver(workbench: workbench, projectID: session.projectId)
    }
    private func runLocalCommand(_ action: @escaping @MainActor () async throws -> Session?) {
        let text = draft.text, revision = draft.textRevision
        commandBusy = true
        draft.error = nil
        Task { @MainActor in
            defer { commandBusy = false }
            do {
                let next = try await action()
                guard workbench.visibleSessionID == session.id else { return }
                draft.clear(sentText: text, sentAttachments: [], sentRevision: revision)
                if let next { sessionNavigator.open(next.id) }
            } catch is CancellationError {
                return
            } catch {
                draft.error = error.riffetMessage
            }
        }
    }

    private func send(interrupt: Bool, enqueue: Bool = false) {
        guard acceptsMessages, !configSwitching, !commandBusy, !sendLaterBusy else { return }
        if !enqueue, let command = parseLeadingSlashCommand(text: draft.text), let onWorkbenchCommand {
            let name = command.name.lowercased()
            let local = isLocalSlash(name: name, args: command.args, catalog: slash)
            if local, let catalog, name == "fast", catalog.capabilities.supportsModelSelection,
               fastSelection(catalog: catalog.models, selection: session.model ?? catalog.defaultModel, args: "") != nil {
                guard let model = fastSelection(catalog: catalog.models, selection: session.model ?? catalog.defaultModel, args: command.args),
                      let api = workbench.apiForServer(workbench.serverOf(session.id)) else {
                    draft.error = "/fast [on|off]"
                    return
                }
                runLocalCommand {
                    let updated = try await api.nativeSetModel(id: session.id, model: model)
                    if workbench.selected?.id == session.id { workbench.store.applySession(session: updated) }
                    return nil
                }
                return
            }
            if local, name == "btw" || name == "side", catalog?.capabilities.supportsDiscussion?.boolValue == true,
               session.origin?.kind != "discussion", workbench.project(session.projectId)?.isAssistant != true {
                guard !command.args.isEmpty, draft.attachments.isEmpty, draft.references.isEmpty else {
                    draft.error = L10n.shared.errorText(code: "COMMAND_UNAVAILABLE", params: [:], message: "")
                    return
                }
                runLocalCommand { try await workbench.store.askAboutLatest(sessionId: session.id, question: command.args) }
                return
            }
            if local, onWorkbenchCommand(name, command.args) {
                draft.error = nil
                draft.text = ""
                draft.save()
                focused = false; expandedEditor = false
                return
            }
        }
        let route = routeSlash(text: draft.text, catalog: slash, capabilities: catalog?.capabilities,
                               supportsNewTopic: supportsNewTopic(session: session, projects: workbench.list.projects))
        let action = route.submission
        guard action != .reject else {
            draft.error = L10n.shared.errorText(code: "COMMAND_UNAVAILABLE", params: [:], message: "")
            return
        }
        draft.error = nil
        let text = draft.text, attachments = draft.attachments, references = draft.references, revision = draft.textRevision
        // Always evaluate steerability against the exact submitted text at send time.
        let exactSteerable = SteerRulesKt.canSteerDraft(
            text: text,
            attachments: attachments,
            pendingAttachmentMimes: draft.pendingFiles.map(\.mimeType),
            references: references,
            capabilities: catalog?.capabilities,
            slash: slash
        )
        let exactDefaultSteers = workbench.store.prefersSteerWhileRunning() && canSteerNow && exactSteerable
        let queue = enqueue || (!interrupt && (!exactDefaultSteers || action != .message))
        draft.save()
        let mentioned = draft.liveMentions()
        let cleanRouteText = AgentMentionRulesKt.stripAgentPickerSlots(text: route.text)
        let stored: () -> Void = {
            draft.clear(sentText: text, sentAttachments: attachments, sentReferences: references, sentRevision: revision)
            if !draft.hasContent {
                focused = false; expandedEditor = false
            }
            if action == .terminal { onOpenTerminal?() }
            onSent()
        }
        Task {
            if mentioned.isEmpty {
                _ = await workbench.send(cleanRouteText, attachments: attachments, interrupt: interrupt, context: references, enqueue: queue, onStored: stored)
            } else {
                _ = await workbench.sendMentioning(cleanRouteText, attachments: attachments, context: references, agents: mentioned, interrupt: interrupt, enqueue: queue, onStored: stored)
            }
        }
    }

    /// The send button's action: an armed time schedules a follow-up instead of sending now.
    private func primarySend() {
        if let at = sendLaterAt { scheduleLater(at) } else { send(interrupt: false) }
    }

    /// Picks a time: a ready draft schedules immediately (web parity); an empty draft just arms.
    private func pickSendLater(_ at: Date) {
        guard !sendLaterBusy else { return }
        guard at > Date() else {
            draft.error = String(localized: "定时发送时间已过，请重新选择", bundle: .riffet)
            return
        }
        let hasDraft = draft.hasNonBlankText && !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if sendLaterAt == nil && hasDraft && !draft.uploading && acceptsMessages && !configSwitching {
            scheduleLater(at)
        } else {
            sendLaterAt = at
        }
    }

    /// Creates the one-shot follow-up via the session's owning server. The draft is cleared only on
    /// acceptance; a failure keeps the text, attachments and references in place.
    private func scheduleLater(_ at: Date) {
        guard acceptsMessages, !configSwitching, !commandBusy, !sendLaterBusy else { return }
        guard at > Date() else {
            draft.error = String(localized: "定时发送时间已过，请重新选择", bundle: .riffet)
            return
        }
        let route = routeSlash(text: draft.text, catalog: slash, capabilities: catalog?.capabilities,
                               supportsNewTopic: supportsNewTopic(session: session, projects: workbench.list.projects))
        guard route.submission != .reject, canScheduleDraft(text: draft.text, catalog: slash) else {
            draft.error = L10n.shared.errorText(code: "COMMAND_UNAVAILABLE", params: [:], message: "")
            return
        }
        draft.error = nil
        sendLaterAt = at
        let request = UUID()
        scheduleRequest = request
        // Capture the session and its server before the await: switching conversations must not
        // clear or route this request against the new session.
        let sessionID = session.id
        let text = draft.text, attachments = draft.attachments, references = draft.references, revision = draft.textRevision
        let attempt = laterDraft
        let submitted = draft
        Task { @MainActor in
            defer { if scheduleRequest == request { scheduleRequest = nil } }
            do {
                try await SendLater.schedule(attempt: attempt, workbench: workbench, sessionID: sessionID, prompt: route.text,
                                             attachments: attachments, references: references, at: at)
                submitted.clear(sentText: text, sentAttachments: attachments, sentReferences: references, sentRevision: revision)
                guard scheduleRequest == request, workbench.visibleSessionID == sessionID else { return }
                sendLaterAt = nil
                if !submitted.hasContent {
                    focused = false
                    expandedEditor = false
                }
                onSent()
            } catch is CancellationError {
                return
            } catch {
                if scheduleRequest == request { submitted.error = error.riffetMessage }
            }
        }
    }
}

/// Around a growing text field (the composer, the new-task field): fills the width it is offered and
/// asks the field for its height at that width only. The stacks around the field also probe it at zero
/// and unbounded widths to learn how flexible it is, and the field lays out its whole text for each
/// probe, the unbounded one as a single line: a long draft cost every keystroke tens of milliseconds
/// (docs/guide/ios-performance.md §2.1).
struct ComposerFieldLayout: Layout {
    /// What else the field's height depends on (text, type size, line limits). The composer is laid out
    /// again on every transcript update, and measuring a long draft each time costs milliseconds. Nil
    /// while editing: every keystroke changes the text, an input method's marked text included.
    var key: AnyHashable?
    struct Cache { var width: CGFloat?; var height: CGFloat?; var key: AnyHashable? }
    func makeCache(subviews: Subviews) -> Cache { Cache() }
    func updateCache(_ cache: inout Cache, subviews: Subviews) {}
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        guard let field = subviews.first else { return .zero }
        guard let width = proposal.width, width.isFinite, width > 0 else {
            // A flexibility probe: as narrow or as wide as offered, at the height last measured.
            let height = cache.height ?? field.sizeThatFits(ProposedViewSize(width: cache.width ?? 320, height: nil)).height
            return CGSize(width: proposal.width ?? cache.width ?? 0, height: height)
        }
        if let key, let height = cache.height, cache.width == width, cache.key == key { return CGSize(width: width, height: height) }
        let height = field.sizeThatFits(ProposedViewSize(width: width, height: nil)).height
        cache = Cache(width: width, height: height, key: key)
        return CGSize(width: width, height: height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

/// The model control's trailing glyph, in a fixed slot: progress while its catalog loads, a warning
/// once reading it failed (the sheet it opens says why and retries), the picker chevron otherwise.
struct CatalogStatusSlot: View {
    let loading: Bool
    let failed: Bool
    @Environment(\.palette) private var palette
    var body: some View {
        Group {
            if loading { ProgressView().controlSize(.mini) }
            else if failed { Image(systemName: "exclamationmark.triangle.fill").riffetFont(.caption).foregroundStyle(palette.warning) }
            else { Image(systemName: "chevron.down") }
        }.frame(width: 12, height: 12)
    }
}

/// A picked image as a 64×64 preview tile with a 1pt border, tap-to-preview sheet, and corner remove button (§5.1).
private struct ComposerThumbnail: View {
    let workbench: Workbench
    let attachmentID: String
    let name: String
    let remove: () -> Void
    @State private var image: UIImage?
    @State private var previewImage: UIImage?
    @State private var preview = false
    @Environment(\.palette) private var palette
    private var key: String { "thumbnail:" + attachmentID }
    var body: some View {
        let shown = image ?? ConversationLayoutMemo.shared.image(key)
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
        Button {
            if shown != nil { preview = true }
        } label: {
            ZStack {
                if let shown {
                    Image(uiImage: shown).resizable().scaledToFill()
                } else {
                    Image(systemName: "photo").foregroundStyle(palette.fg3)
                }
            }
            .frame(width: 64, height: 64)
            .background(palette.bgSubtle)
            .clipShape(shape)
            .overlay {
                shape.strokeBorder(palette.line, lineWidth: 0.5)
                    .allowsHitTesting(false)
            }
        }
        .buttonStyle(.plain)
        .overlay(alignment: .topTrailing) {
            Button(String(localized: "移除附件", bundle: .riffet), systemImage: "xmark.circle.fill", action: remove)
                .labelStyle(.iconOnly)
                .riffetFont(.headline)
                .symbolRenderingMode(.palette)
                .foregroundStyle(.white, .black.opacity(0.6))
                .frame(width: 24, height: 24, alignment: .topTrailing)
                .contentShape(Rectangle().inset(by: -10))
                .offset(x: 6, y: -6)
        }
        .padding(.top, RiffetTranscript.listItemGap)
        .padding(.trailing, RiffetTranscript.listItemGap)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(name)
        .task(id: attachmentID) {
            guard shown == nil, let url = workbench.resources.attachmentURL(attachmentID),
                  let data = try? await workbench.resources.data(for: url) else { return }
            let decoded = await Task.detached(priority: .userInitiated) { ConversationImageDecoder.decode(data, maximumPixelSize: 192) }.value
            if let decoded { ConversationLayoutMemo.shared.store(decoded, for: key); image = decoded }
        }
        .sheet(isPresented: $preview) {
            NavigationStack {
                ZStack {
                    Color.black.ignoresSafeArea()
                    if let full = previewImage ?? shown {
                        Image(uiImage: full)
                            .resizable()
                            .scaledToFit()
                            .padding()
                    } else {
                        ProgressView().tint(.white)
                    }
                }
                .navigationTitle(name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(String(localized: "完成", bundle: .riffet)) { preview = false }
                    }
                }
                .task(id: attachmentID) {
                    guard previewImage == nil, let url = workbench.resources.attachmentURL(attachmentID),
                          let data = try? await workbench.resources.data(for: url) else { return }
                    let decoded = await Task.detached(priority: .userInitiated) { ConversationImageDecoder.decode(data, maximumPixelSize: 1_600) }.value
                    if let decoded { previewImage = decoded }
                }
            }
        }
    }
}

/// Pending image upload slot matching the 64×64 thumbnail rail (§5.1).
private struct ComposerPendingImageTile: View {
    let file: ImportedAttachment
    let draft: MessageDraft
    let workbench: Workbench
    let projectID: String?
    @Environment(\.palette) private var palette

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
        Menu {
            if !draft.uploading, let projectID {
                Button(String(localized: "重试上传", bundle: .riffet)) {
                    Task { await draft.retry(file, workbench: workbench, projectID: projectID) }
                }
            }
            Button(String(localized: "移除", bundle: .riffet), role: .destructive) { draft.removePending(file.id) }
        } label: {
            ZStack {
                if draft.uploading {
                    ProgressView()
                } else {
                    VStack(spacing: 4) {
                        Image(systemName: "photo.badge.exclamationmark")
                            .foregroundStyle(palette.danger)
                        Text(String(localized: "重试", bundle: .riffet))
                            .riffetFont(.meta)
                            .foregroundStyle(palette.accent)
                    }
                }
            }
            .frame(width: 64, height: 64)
            .background(palette.bgSubtle, in: shape)
            .overlay {
                shape.strokeBorder(draft.uploading ? palette.line : palette.danger.opacity(0.45), style: StrokeStyle(lineWidth: 1, dash: draft.uploading ? [4, 3] : []))
                    .allowsHitTesting(false)
            }
        }
        .padding(.top, RiffetTranscript.listItemGap)
        .padding(.trailing, RiffetTranscript.listItemGap)
    }
}

/// Pending non-image file upload card matching the 44pt structured file card row (§5.2).
private struct ComposerPendingFileCard: View {
    let file: ImportedAttachment
    let draft: MessageDraft
    let workbench: Workbench
    let projectID: String?
    @Environment(\.palette) private var palette

    private var subtitle: String {
        if draft.uploading {
            if draft.activeFile == file.id, file.byteCount > 0 {
                let pct = Int((Double(draft.progress.sent) / Double(file.byteCount) * 100).rounded())
                return String(localized: "上传中 · \(pct)%", bundle: .riffet)
            }
            return String(localized: "上传中…", bundle: .riffet)
        }
        return String(localized: "上传失败 · 重试", bundle: .riffet)
    }

    var body: some View {
        Menu {
            if !draft.uploading, let projectID {
                Button(String(localized: "重试上传", bundle: .riffet)) {
                    Task { await draft.retry(file, workbench: workbench, projectID: projectID) }
                }
            }
            Button(String(localized: "移除", bundle: .riffet), role: .destructive) { draft.removePending(file.id) }
        } label: {
            ConversationFileCardSurface(
                name: file.name,
                mimeType: file.mimeType,
                subtitle: subtitle,
                subtitleDanger: !draft.uploading
            ) {
                if draft.uploading {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "exclamationmark.circle")
                        .riffetFont(.caption)
                        .foregroundStyle(palette.danger)
                }
            }
        }
        .buttonStyle(.plain)
    }
}

/// Stands where the input card is while a terminal holds the conversation: that CLI is its only writer.
/// Taking it back while the terminal's CLI still runs is refused (409), and the reader then confirms ending it.
private struct TerminalHoldBar: View {
    let workbench: Workbench
    let sessionID: String
    @Environment(\.palette) private var palette
    @State private var releasing = false
    @State private var confirming = false
    @State private var error: String?

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "apple.terminal").riffetFont(.label).foregroundStyle(palette.fg3)
            Text(error ?? String(localized: "在终端中", bundle: .riffet)).foregroundStyle(error == nil ? palette.fg2 : palette.danger).lineLimit(2)
            Spacer(minLength: 8)
            Button("收回") { release(force: false) }.tint(palette.accent).disabled(releasing)
        }
        .riffetFont(.label).padding(.horizontal, 16).frame(minHeight: ConversationComposer.barHeight).riffetComposerSurface()
        .confirmationDialog("结束终端中的进程？", isPresented: $confirming, titleVisibility: .visible) {
            Button("结束并收回", role: .destructive) { release(force: true) }
        }
    }

    private func release(force: Bool) {
        guard !releasing else { return }
        releasing = true; error = nil
        Task {
            defer { releasing = false }
            do { _ = try await workbench.store.releaseTerminalHold(id: sessionID, force: force) }
            catch is CancellationError {}
            catch {
                if !force, let http = ((error as NSError).userInfo["KotlinException"] as? RiffetHttpException), http.code == "TERMINAL_STILL_RUNNING" { confirming = true }
                else { self.error = error.riffetMessage }
            }
        }
    }
}

/// Pending files share the same menu on the conversation and new-task composers.
struct PendingAttachmentChip: View {
    let file: ImportedAttachment
    let draft: MessageDraft
    let workbench: Workbench
    let projectID: String?
    @Environment(\.palette) private var palette

    var body: some View {
        let active = draft.activeFile == file.id
        Menu {
            if !draft.uploading, let projectID {
                Button(String(localized: "重试上传", bundle: .riffet)) {
                    Task { await draft.retry(file, workbench: workbench, projectID: projectID) }
                }
            }
            Button(String(localized: "移除", bundle: .riffet), role: .destructive) { draft.removePending(file.id) }
        } label: {
            HStack {
                Label(file.name, systemImage: draft.uploading ? "arrow.up.doc" : "exclamationmark.circle").lineLimit(1)
                if active, file.byteCount > 0, !file.mimeType.hasPrefix("image/") {
                    Text(Double(draft.progress.sent) / Double(file.byteCount), format: .percent.precision(.fractionLength(0)))
                        .monospacedDigit().fixedSize()
                }
            }
            .riffetFont(.caption).foregroundStyle(draft.uploading ? palette.fg : palette.danger)
            .padding(.horizontal, RiffetMetrics.groupInset)
            .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
            .background { Capsule().fill(palette.press).frame(height: RiffetMetrics.chipHeight - 4) }
        }
    }
}

/// Always-mounted zero-size observer that tracks `draft.text` for mention trimming and `@`/`/` menu updates
/// without pulling `draft.text` into `ConversationComposer.body` and while staying active across voice mode.
private struct ComposerTextObserver: View {
    let draft: MessageDraft
    let onChange: (String, String) -> Void

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: draft.text) { old, value in onChange(old, value) }
    }
}

/// Leaf input view that owns `@Bindable var draft` text binding and caret selection so typing
/// keystrokes 2..N never invalidates `ConversationComposer.body`, `plusMenu`, `RiffetSendButton`,
/// `.focusedSceneValue`, or `ConversationView.safeAreaInset`.
private struct ComposerInputLeaf: View {
    @Bindable var draft: MessageDraft
    let voice: ComposerVoice
    let placeholder: String
    var focused: FocusState<Bool>.Binding
    let isFocused: Bool
    let textSize: DynamicTypeSize
    let dictating: Bool
    let expanded: Bool
    let onEscape: () -> Bool
    @Environment(\.palette) private var palette

    var body: some View {
        ComposerFieldLayout(key: isFocused ? nil : [AnyHashable(draft.text), AnyHashable(textSize)]) {
            TextField(placeholder, text: $draft.text, selection: voice.selectionBinding(draft),
                      prompt: Text(verbatim: placeholder).foregroundStyle(palette.fg3), axis: .vertical)
                .modifier(ConversationReadingFont()).foregroundStyle(palette.fg).lineLimit(1...6).focused(focused)
        }
        .padding(.leading, expanded ? RiffetMetrics.pageInset : 0).padding(.vertical, expanded ? RiffetMetrics.floatingGap : 0)
        .frame(minHeight: RiffetMetrics.hitTarget)
        .accessibilityIdentifier("messageComposer")
        .allowsHitTesting(!dictating)
        .onKeyPress(.escape) { onEscape() ? .handled : .ignored }
    }
}
