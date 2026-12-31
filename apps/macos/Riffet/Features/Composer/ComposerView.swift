import LocalAuthentication
import SwiftUI
import RiffetKit

/// The input card. ⌘↩ sends using the running-task preference, ⇧⌘↩ interrupts and sends now; Return is a
/// newline unless the reader made it send. One action button: send when there is something to send,
/// stop while a turn runs and the input is empty. `/` opens commands and skills, `@` cites a file.
struct ComposerView<Controls: View, Trailing: View>: View {
    @Bindable var model: ComposerModel
    let placeholder: String
    let working: Bool
    /// Background subagents running while the main agent is idle: the stop button shows for them too.
    var background = 0
    let sendState: ComposerSendState?
    var minLines: CGFloat = 1
    var features = ComposerFeatures()
    var sendEnabled = true
    var serverUnavailableReason: String?
    /// The send button waits on its own result (a creation in flight): it shows a spinner.
    var busy = false
    /// Fullscreen editing, owned by the page so it can hide what the editor covers.
    var fullscreen: Binding<Bool>?
    let onSend: (_ interrupt: Bool) -> Void
    let onStop: (() -> Void)?
    let upload: (PickedFile) async throws -> Attachment
    /// How the agent should behave (approval, mode), after the attachment button.
    @ViewBuilder let controls: Controls
    /// What the message runs as (context, model and its parameters), next to the send button.
    @ViewBuilder let trailing: Trailing

    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.workbenchScope) private var scope
    @Environment(\.covered) private var covered
    @Environment(\.composerEscape) private var escape
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var focused = false
    @State private var textHeight: CGFloat = 0
    @State private var pickingLater = false
    @State private var laterDate = Date.now
    /// The draft this view last showed: a change of draft (another conversation's) is not animated.
    @State private var shownDraft: ComposerModel?
    @State private var highlight = 0
    @State private var dismissed: (text: String, caret: Int)?
    @State private var files: [FileEntry] = []
    @State private var filesLoading = false
    /// Unknown (`nil`) until measured; until then the last space of this kind of composer stands in.
    @State private var barSpace: CGFloat?
    @State private var controlsWidth: CGFloat?
    @State private var trailingWidth: CGFloat?
    /// The input method holds text it has not committed yet; `model.text` does not include it.
    @State private var composing = false
    /// Filled by a skills-and-tools picker among the controls: the + button then opens a menu.
    @State private var toolsSlot = ComposerToolsSlot()
    @State private var attachAnchor = MenuAnchor()
    @State private var focusBoundary = ComposerFocusBoundary()
    @State private var dictation = MacDictationSession()

    private let lineHeight: CGFloat = 24
    private let fullscreenButtonSize: CGFloat = 28

    private var isFullscreen: Bool { fullscreen?.wrappedValue == true }
    private var isFocused: Bool { focused && appearsActive }

    private var editorHeight: CGFloat {
        let minimum = lineHeight * minLines + 4
        return min(max(textHeight, minimum), 260)
    }

    private var hasText: Bool { !model.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var showsFullscreenControl: Bool { fullscreen != nil && (isFullscreen || (!features.hidesFullscreen && (hasText || composing))) }

    /// How the card's own size changes animate; nothing while it switches drafts or under Reduce Motion.
    private var motion: Animation? {
        reduceMotion || shownDraft !== model ? nil : ComposerMotion.resize
    }

    /// Attachments, references and validation feedback can change the height independently of the text.
    private struct LayoutKey: Equatable {
        let items: [UUID]
        let references: [String]
        let context: Bool
        let status: String?
    }

    // MARK: Menu state

    private var committedMentionRanges: [MentionRange] {
        model.agentMentions.isEmpty ? [] : mentionRanges(text: model.text, labels: model.agentMentions.map { agentMentionLabel(mention: $0, fallbackLabel: nil) })
    }

    private var supportsAgentMentions: Bool { ComposerMentionResolver.supportsAgentMentions(workbench: scope) }

    private var mergedSlashItems: [NativeSlashItem] {
        guard let scope, let session = scope.selected, features.currentSessionId == session.id else { return features.slash?.items ?? [] }
        return WorkbenchSlashCommands.mergedItems(workbench: scope, session: session, catalog: scope.catalogs.cached(for: session), slash: features.slash, working: working)
    }

    private var highlightSpec: ComposerHighlightSpec {
        ComposerHighlightSpec(mentions: model.agentMentions, slashItems: mergedSlashItems, inlineSkills: features.slash?.inlineSkills == true, paletteRevision: "\(palette.values.id)|\(palette.revision)")
    }

    private var trigger: ComposerTrigger? {
        if let dismissed, dismissed.text == model.text, dismissed.caret == model.caret { return nil }
        guard let trigger = ComposerTrigger.detect(model.text, caret: model.caret, committedMentions: committedMentionRanges) else { return nil }
        switch trigger {
        // A missing catalog still counts once the page can fetch one: typing `/` is what retries it.
        case .slash: return features.slash == nil && features.onSlashOpen == nil && mergedSlashItems.isEmpty ? nil : trigger
        case .mention: return features.searchFiles == nil && features.addSessionReference == nil && !supportsAgentMentions ? nil : trigger
        }
    }

    private var slashGroups: [(skills: Bool, items: [NativeSlashItem])] {
        guard case let .slash(query, _, leading)? = trigger else { return [] }
        let candidates = slashCandidates(items: mergedSlashItems, leading: leading, inlineSkills: features.slash?.inlineSkills == true)
        return slashMenuGroups(items: candidates, query: query).map { (skills: $0.first?.boolValue == true, items: $0.second as? [NativeSlashItem] ?? []) }
    }

    private var slashItems: [NativeSlashItem] { slashGroups.flatMap(\.items) }

    /// Only offer forwarding when the provider accepts unlisted commands.
    private var unknownCommand: String? {
        guard case let .slash(query, _, leading)? = trigger, let catalog = features.slash, catalog.slashPolicy?.unknown != "reject",
              leading, !query.isEmpty, !slashItems.contains(where: { $0.name == query }) else { return nil }
        return query
    }

    private var sessionCandidates: [Session] {
        rankedSessionReferences(sessions: features.sessionCandidates, projects: features.sessionProjects, query: mentionQuery ?? "",
            currentSessionId: features.currentSessionId, projectId: features.projectId)
    }

    private var mentionGroups: [ComposerMentionGroup] {
        guard case let .mention(query, _)? = trigger else { return [] }
        return ComposerMentionResolver.groups(query: query, workbench: scope, sessions: sessionCandidates, files: files)
    }

    private var flatMentionRows: [ComposerMentionRow] { mentionGroups.flatMap(\.rows) }

    private var menuLength: Int {
        switch trigger {
        case .slash?: slashItems.count + (unknownCommand == nil ? 0 : 1)
        case .mention?: flatMentionRows.count
        case nil: 0
        }
    }

    private var menuOpen: Bool {
        switch trigger {
        case .mention?: true
        case .slash?: menuLength > 0
        case nil: false
        }
    }

    var body: some View {
        VStack(spacing: Space.sm) {
            FeedbackRegion(value: model.notice) { message, live in
                NoticeBar(tone: live ? .danger : .neutral, symbol: "exclamationmark.circle", text: message) {
                    if live {
                        Button { model.notice = nil } label: { Image(icon: "xmark") }
                            .buttonStyle(IconButtonStyle(size: 20)).tip("关闭").accessibilityLabel("关闭")
                    }
                }
            }
            .id(ObjectIdentifier(model))
            box
        }
        .frame(maxHeight: isFullscreen ? .infinity : nil)
        .animation(motion, value: LayoutKey(items: model.items.map(\.id), references: features.references.map { $0.sessionId ?? $0.path }, context: model.desktopContext != nil, status: model.notice))
        // Opening the new-session page or a conversation leaves the keyboard where it was: the
        // composer takes it on a click, or when a keyboard command asks (⌘N, ↩ in the sidebar).
        .onAppear { shownDraft = model; claimGlobalDictation() }
        .onChange(of: ObjectIdentifier(model)) { _, _ in
            dictation.close()
            shownDraft?.cancelUploads()
            shownDraft = model
        }
        .onDisappear { dictation.close(); shownDraft?.cancelUploads() }
        .onReceive(NotificationCenter.default.publisher(for: .riffetFocusComposer)) { note in
            if note.targets(scope), !covered { model.focus() }
        }
        .onReceive(NotificationCenter.default.publisher(for: .riffetQuoteToComposer)) { note in
            guard note.targets(scope), !covered,
                  let quote = note.userInfo?["text"] as? String, !quote.isEmpty else { return }
            model.quote(quote)
        }
        .onReceive(NotificationCenter.default.publisher(for: .riffetStartDictation)) { note in
            if note.targets(scope), !covered { claimGlobalDictation() }
        }
        .onChange(of: covered) { _, isCovered in
            if !isCovered { claimGlobalDictation() }
        }
        .onChange(of: trigger) { old, new in
            highlight = 0
            if case .slash? = new, old == nil || { if case .slash? = old { return false } else { return true } }() {
                features.onSlashOpen?()
            }
        }
        .task(id: mentionQuery) { await searchFiles() }
        .zIndex(menuOpen ? 10 : 0)
    }

    private static func isComposerImage(_ item: ComposerModel.Item) -> Bool {
        let mime = item.file.mimeType.lowercased()
        return mime.hasPrefix("image/") && mime != "image/svg+xml"
    }

    @ViewBuilder
    private var attachmentRail: some View {
        let hasContextRow = model.desktopContext != nil || !features.references.isEmpty
        let imageItems = model.items.filter(Self.isComposerImage)
        let fileItems = model.items.filter { !Self.isComposerImage($0) }
        if hasContextRow || !imageItems.isEmpty || !fileItems.isEmpty {
            let fileRowCount = (fileItems.count + 1) / 2
            let layerCount = (hasContextRow ? 1 : 0) + (imageItems.isEmpty ? 0 : 1) + (fileItems.isEmpty ? 0 : 1)
            let estimatedHeight = Space.md
                + (hasContextRow ? CGFloat(28) : 0)
                + (imageItems.isEmpty ? 0 : CGFloat(70))
                + (fileItems.isEmpty ? 0 : CGFloat(fileRowCount) * 44 + CGFloat(max(0, fileRowCount - 1)) * Space.sm + 6)
                + CGFloat(max(0, layerCount - 1)) * Space.sm
            let layers = VStack(alignment: .leading, spacing: Space.sm) {
                if hasContextRow {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: Space.sm) {
                            if let context = model.desktopContext {
                                DesktopContextChip(context: context) { model.desktopContext = nil }
                                    .transition(.opacity)
                            }
                            ForEach(features.references, id: \.self) { reference in
                                ReferenceChip(reference: reference, remove: { features.removeReference?(reference) }, open: reference.sessionId.map { id in { features.openSessionReference?(id) } })
                                    .transition(.opacity)
                            }
                        }
                        .padding(.horizontal, Space.md)
                    }
                }
                if !imageItems.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: Space.sm) {
                            ForEach(imageItems) { item in
                                AttachmentChip(item: item, projectId: features.projectId, unavailableReason: serverUnavailableReason, retry: { model.retry(item.id, upload: upload) }, remove: { model.remove(item.id) })
                                    .transition(.opacity)
                            }
                        }
                        .padding(.horizontal, Space.md)
                        .padding(.top, Space.xs)
                    }
                }
                if !fileItems.isEmpty {
                    let rowStarts = Array(stride(from: 0, to: fileItems.count, by: 2))
                    VStack(alignment: .leading, spacing: Space.sm) {
                        ForEach(rowStarts, id: \.self) { start in
                            HStack(spacing: Space.sm) {
                                ForEach(fileItems[start..<min(start + 2, fileItems.count)]) { item in
                                    AttachmentChip(item: item, projectId: features.projectId, unavailableReason: serverUnavailableReason, retry: { model.retry(item.id, upload: upload) }, remove: { model.remove(item.id) })
                                        .transition(.opacity)
                                }
                            }
                        }
                    }
                    .padding(.horizontal, Space.md)
                    .padding(.top, Space.xs)
                }
            }
            .padding(.top, Space.md)

            if estimatedHeight > 148 {
                ScrollView(.vertical, showsIndicators: true) {
                    layers
                }
                .frame(height: 148)
                .transition(.opacity)
            } else {
                layers
                    .transition(.opacity)
            }
        }
    }

    /// The input surface: attachments, the text view and the toolbar.
    private var box: some View {
        VStack(alignment: .leading, spacing: 0) {
            attachmentRail
            ZStack(alignment: .topLeading) {
                if model.text.isEmpty && !composing {
                    Text(placeholder)
                        .font(.riffet(size: S(MarkdownStyle.bodySize)))
                        .foregroundStyle(palette.fg4)
                        .padding(.top, Space.xxs)
                        .allowsHitTesting(false)
                }
                ComposerTextView(
                    text: $model.text,
                    height: $textHeight,
                    caret: $model.caret,
                    focusToken: model.focusToken,
                    focusAnswered: model.focusAnswered,
                    focusOwner: ObjectIdentifier(model),
                    onFocusAnswered: { [model] in model.focusAnswered = $0 },
                    caretRequest: model.caretRequest,
                    enterSends: features.enterSends,
                    fontSize: S(MarkdownStyle.bodySize),
                    resize: motion,
                    onSubmit: { interrupt in if sendEnabled && !model.schedulingLater { submit(interrupt: interrupt) } },
                    onPasteFiles: { board in serverUnavailableReason == nil ? model.paste(upload: upload) : ComposerModel.holdsAttachment(board) },
                    onKey: handle,
                    onComposing: { composing = $0 },
                    onFocusChange: { focused = $0 },
                    focusBoundary: focusBoundary,
                    highlightSpec: highlightSpec,
                    onOpenMentionPicker: { index, rect, hostView in
                        guard let scope, model.agentMentions.indices.contains(index) else { return }
                        AgentMentionModelMenu.present(
                            mention: model.agentMentions[index],
                            workbench: scope,
                            projectId: features.projectId ?? scope.currentProjectId,
                            anchorRect: rect,
                            in: hostView
                        ) { updated in
                            model.updateAgentMention(at: index, to: updated)
                        }
                    }
                )
                .frame(height: isFullscreen ? nil : editorHeight)
                .frame(maxHeight: isFullscreen ? .infinity : nil)
            }
            .padding(.horizontal, Space.lg)
            .padding(.top, Space.md + 2)
            .contentShape(Rectangle())
            .allowsHitTesting(!dictation.isRecording && !dictation.isFinishing)
            .onTapGesture { model.focus() }

            Group {
                if let barModel = dictation.barModel {
                    MacDictationBar(
                        model: barModel,
                        onCancel: { dictation.cancel(); model.focus() },
                        onFinish: { dictation.finish(); model.focus() },
                        onRetry: { dictation.retry() }
                    )
                    .transition(.opacity)
                } else {
                    HStack(spacing: Space.xxs) {
                        attachButton
                        if MacDictationSession.isAvailable(in: scope) {
                            MacDictationButton(disabled: model.schedulingLater) {
                                if let scope { dictation.start(workbench: scope, model: model, focused: focused) }
                            }
                        }
                        sendLaterButton
                        barView
                        actionButton.padding(.leading, Space.xs)
                    }
                    .transition(.opacity)
                }
            }
            .padding(.horizontal, Space.sm)
            .padding(.top, Space.xs)
            .padding(.bottom, Space.sm)
            .animation(reduceMotion ? nil : Motion.fast, value: dictation.active)
        }
        .frame(maxHeight: isFullscreen ? .infinity : nil)
        // The user bubble's radius: what is typed and what was sent share one shape.
        .background(
            ComposerBoundaryProbe(slot: focusBoundary.card)
                .allowsHitTesting(false)
        )
        .background(
            RoundedRectangle(cornerRadius: Radius.floating, style: .continuous)
                .fill(palette.bgElevated)
                .elevation(isFocused ? .floatFocus : .float)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Radius.floating + 2, style: .continuous)
                .strokeBorder(palette.accent.opacity(isFocused ? 0.12 : 0), lineWidth: 2)
                .padding(-2)
                .allowsHitTesting(false)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Radius.floating, style: .continuous)
                .strokeBorder(isFocused ? palette.accent.opacity(0.45) : palette.lineStrong, lineWidth: isFocused ? 1 : 0.5)
                .allowsHitTesting(false)
        )
        .animation(reduceMotion ? nil : Motion.fast, value: isFocused)
        // Align opposite edges in the same layout pass, including when search results change the height.
        .overlay(alignment: features.menuBelow ? .bottomLeading : .topLeading) {
            ZStack(alignment: .leading) {
                if menuOpen, let trigger {
                    ComposerMenuView(
                        trigger: trigger, groups: slashGroups, unknownCommand: unknownCommand,
                        unknownHint: features.unknownCommandHint ?? String(localized: "将作为普通消息原样发送"),
                        mentionGroups: mentionGroups, filesLoading: filesLoading, supportsFiles: features.searchFiles != nil,
                        projects: features.sessionProjects, workbench: scope, highlight: highlight,
                        choose: choose, hover: { highlight = $0 }
                    )
                    .background(
                        ComposerBoundaryProbe(slot: focusBoundary.menu)
                            .allowsHitTesting(false)
                    )
                    .frame(maxWidth: 420, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .transition(.opacity.animation(reduceMotion ? nil : Motion.fast))
                }
            }
            .alignmentGuide(.top) { $0.height + Space.sm }
            .alignmentGuide(.bottom) { _ in -Space.sm }
        }
    }

    /// The clock beside the attach button: the draft, with its attachments and references, goes to this conversation at a later time.
    @ViewBuilder
    private var sendLaterButton: some View {
        if let sendLater = features.sendLater {
            NativeMenuButton(entries: {
                var entries: [NativeMenuEntry] = TimePreset.moments.compactMap { preset in
                    preset.date().map { date in .item(preset.label) { sendLater(date) } }
                }
                entries.append(.separator)
                entries.append(.item(String(localized: "自定义时间…")) { laterDate = Date.now.addingTimeInterval(3600); pickingLater = true })
                return entries
            }) {
                Image(icon: "clock")
            }
            .buttonStyle(IconButtonStyle(size: 28))
            .disabled(!sendEnabled || !model.canSend || model.schedulingLater)
            .tip(serverUnavailableReason ?? String(localized: "稍后发送"))
            .accessibilityLabel("稍后发送")
            .stylePopover(isPresented: $pickingLater, arrowEdge: .top) {
                VStack(alignment: .trailing, spacing: Space.md) {
                    RiffetDateField(selection: $laterDate, minimum: .now, components: [.date, .hourAndMinute])
                    Button("安排") { pickingLater = false; sendLater(laterDate) }
                        .disabled(!sendEnabled || !model.canSend || model.schedulingLater)
                        .buttonStyle(SolidButtonStyle(kind: .primary))
                }
                .padding(Space.md)
            }
        }
    }

    private var attachButton: some View {
        Button {
            // As on the web: files, then a session reference (an @ the mention menu picks up), then the tools.
            var entries: [NativeMenuEntry] = [.item(String(localized: "添加图片或文件"), symbol: "paperclip") { model.pickFiles(upload: upload) }]
            if features.addSessionReference != nil {
                entries.append(.item(String(localized: "引用会话"), symbol: "at") { insertMention() })
            }
            toolsSlot.refresh?()
            if let tools = toolsSlot.entries {
                entries += [.separator, .submenu(String(localized: "技能与工具"), symbol: "puzzlepiece.extension", entries: tools())]
            }
            guard entries.count > 1 else { model.pickFiles(upload: upload); return }
            attachAnchor.popUp(entries: entries)
        } label: {
            Image(icon: "plus")
        }
        .buttonStyle(IconButtonStyle(size: 28))
        .background(MenuAnchorView(anchor: attachAnchor))
        .disabled(serverUnavailableReason != nil)
        .tip(serverUnavailableReason ?? String(localized: "添加附件（也可以拖入或粘贴）"))
    }

    /// Types an @ at the caret (after a space when it would join a word), which opens the mention menu.
    private func insertMention() {
        let ns = model.text as NSString
        let caret = min(max(model.caret, 0), ns.length)
        let before = caret > 0 ? ns.substring(with: NSRange(location: caret - 1, length: 1)) : ""
        let insert = before.isEmpty || before.rangeOfCharacter(from: .whitespacesAndNewlines) != nil ? "@" : " @"
        model.replace(text: ns.replacingCharacters(in: NSRange(location: caret, length: 0), with: insert), caret: caret + (insert as NSString).length)
        model.focus()
    }

    private func fullscreenButton(_ fullscreen: Binding<Bool>) -> some View {
        Button { withAnimation(reduceMotion ? nil : Motion.standard) { fullscreen.wrappedValue.toggle() }; model.focus() } label: {
            Image(icon: isFullscreen ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                .font(RiffetFont.footnote)
        }
        .buttonStyle(IconButtonStyle(size: fullscreenButtonSize))
        .tip(isFullscreen ? "退出全屏编辑 (esc)" : "全屏编辑")
        .accessibilityLabel(isFullscreen ? "退出全屏编辑 (esc)" : "全屏编辑")
    }

    private var barView: some View {
        bar
            .frame(maxWidth: .infinity)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
                if abs((barSpace ?? 0) - width) > 0.5 { barSpace = width }
                ComposerBarWidths.space[barKind] = width
            }
    }

    /// Compact once the regular controls no longer fit. Not `ViewThatFits`: that keeps both variants
    /// of every menu and model chip alive and measures them on each layout pass, which made resizing
    /// and opening panels take seconds. The regular width is the one last measured while it showed.
    /// A composer built again (the home page and quick chat are, on every open) starts from the space
    /// its kind last measured, so it does not show compact, then regular, while it measures. The
    /// controls' widths are its own: another conversation's (more chips) would keep this one compact.
    private var compactBar: Bool {
        // Start with the shrinkable controls until the available width has actually been measured.
        // Otherwise their full intrinsic width can prevent the window's first narrow layout.
        guard let space = barSpace ?? ComposerBarWidths.space[barKind], space > 0 else { return true }
        // Never shown regular yet: show it once to measure it.
        guard let controls = controlsWidth, let trailing = trailingWidth else { return false }
        let fullscreenWidth = showsFullscreenControl ? fullscreenButtonSize + Space.xxs : 0
        return controls + trailing + fullscreenWidth + Space.sm + Space.xxs * 2 > space
    }

    /// One entry per composer surface: each passes its own kinds of controls.
    private var barKind: ComposerBarWidths.Kind { .init(composer: ObjectIdentifier(Self.self)) }

    private var bar: some View {
        let compact = compactBar
        // Each group in its own row: a modifier on a bare list of views would stack them vertically.
        return HStack(spacing: Space.xxs) {
            HStack(spacing: Space.xxs) { controls }
                .disabled(serverUnavailableReason != nil)
                .fixedSize(horizontal: !compact, vertical: false)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
                    guard !compactBar, abs((controlsWidth ?? 0) - width) > 0.5 else { return }
                    controlsWidth = width
                }
            Spacer(minLength: Space.sm)
            if showsFullscreenControl, let fullscreen {
                fullscreenButton(fullscreen).transition(.opacity)
            }
            HStack(spacing: Space.xxs) { trailing }
                .disabled(serverUnavailableReason != nil)
                .fixedSize(horizontal: !compact, vertical: false)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
                    guard !compactBar, abs((trailingWidth ?? 0) - width) > 0.5 else { return }
                    trailingWidth = width
                }
        }
        .environment(\.compactControls, compact)
        .environment(\.composerToolsSlot, toolsSlot)
        .animation(motion, value: showsFullscreenControl)
    }

    private var mentionQuery: String? {
        if case let .mention(query, _)? = trigger { return query }
        return nil
    }

    private func searchFiles() async {
        guard let query = mentionQuery, !query.isEmpty, let search = features.searchFiles else {
            files = []
            filesLoading = false
            return
        }
        filesLoading = true
        try? await Task.sleep(for: .milliseconds(140))
        guard !Task.isCancelled else { return }
        let found = await search(query)
        guard !Task.isCancelled else { return }
        files = Array(found.filter { $0.kind == .file }.prefix(10))
        filesLoading = false
    }

    private func claimGlobalDictation() {
        guard !covered, let scope, GlobalDictation.shared.consumePendingStart(for: scope) else { return }
        let wasFocused = focused
        model.focus()
        dictation.start(workbench: scope, model: model, focused: wasFocused)
    }

    private func handle(_ key: ComposerKey) -> Bool {
        if dictation.active {
            if key == .dismiss { dictation.cancel(); return true }
            if key == .accept, dictation.isRecording { dictation.finish(); return true }
            return false
        }
        if key == .dismiss, !menuOpen, let fullscreen, fullscreen.wrappedValue {
            withAnimation(reduceMotion ? nil : Motion.standard) { fullscreen.wrappedValue = false }
            return true
        }
        // Nothing of the composer's is open: Escape belongs to whoever hosts it (the canvas's next-question panel).
        if key == .dismiss, !menuOpen, let escape { escape(); return true }
        guard menuOpen else { return false }
        switch key {
        case .up:
            guard menuLength > 0 else { return true }
            highlight = (highlight - 1 + menuLength) % menuLength
        case .down:
            guard menuLength > 0 else { return true }
            highlight = (highlight + 1) % menuLength
        case .accept:
            guard menuLength > 0 else { return false }
            choose(highlight)
        case .dismiss:
            dismissed = (model.text, model.caret)
        }
        return true
    }

    private func submit(interrupt: Bool) {
        guard serverUnavailableReason == nil else { return }
        if !interrupt, let scope, WorkbenchSlashCommands.handle(text: model.text, workbench: scope, composer: model, slash: features.slash, working: working, sendPrompt: { _ in onSend(false) }) { return }
        onSend(interrupt)
    }

    private func choose(_ index: Int) {
        guard let trigger else { return }
        switch trigger {
        case let .slash(query, start, leading):
            let items = slashItems
            if index < items.count {
                let slash = SlashTrigger(query: query, start: Int32(start), leading: leading)
                let picked = applySlashPick(text: model.text, caret: Int32(model.caret), trigger: slash, item: items[index])
                model.replace(text: picked.first as String? ?? model.text, caret: Int(truncating: picked.second ?? 0))
            } else if unknownCommand != nil {
                dismissed = (model.text, model.caret)
                submit(interrupt: false)
            }
        case let .mention(_, start):
            let rows = flatMentionRows
            guard rows.indices.contains(index) else { return }
            ComposerMentionResolver.applyPick(row: rows[index], start: start, model: model, features: features, workbench: scope)
        }
    }

    private func actionTip(stopping: Bool, interrupting: Bool) -> String {
        if let serverUnavailableReason { return serverUnavailableReason }
        if stopping {
            if interrupting { return String(localized: "停止中") }
            return working || background == 0 ? String(localized: "停止当前任务 (⌘.)") : String(localized: "停止后台任务 (⌘.)")
        }
        if working && onStop != nil {
            return String(localized: "\(features.steersWhileRunning ? String(localized: "补充到当前任务") : String(localized: "排队发送")) (\(sendKey))；⇧⌘↩ 停止并发送")
        }
        return String(localized: "发送 (\(sendKey))")
    }

    /// One button that turns between send and stop: the arrow and the square trade places, the
    /// circle stays (docs/design/macos-native.md 1.3).
    private var actionButton: some View {
        let interrupting = sendState?.interrupting == true
        let stopping = onStop != nil && (interrupting || !hasText || sendState?.sending == true)
        return Button { if stopping { onStop?() } else { submit(interrupt: false) } } label: {
            ZStack {
                Group {
                    if interrupting { Spinner(size: .mini) } else { Image(icon: "stop.fill").font(.riffet(size: S(10), weight: .bold)) }
                }
                .opacity(stopping ? 1 : 0)
                .scaleEffect(stopping ? 1 : 0.6)
                Group {
                    if busy { Spinner(size: .mini) } else { Image(icon: "arrow.up") }
                }
                .opacity(stopping ? 0 : 1)
                .scaleEffect(stopping ? 0.6 : 1)
            }
            .animation(reduceMotion ? nil : Motion.fast, value: stopping)
        }
        .buttonStyle(ComposerActionButtonStyle())
        .disabled(serverUnavailableReason != nil || (stopping
            ? interrupting
            : !sendEnabled || !model.canSend || model.schedulingLater || sendState?.sending == true || interrupting))
        .tip(actionTip(stopping: stopping, interrupting: interrupting))
        .accessibilityLabel(stopping
            ? (interrupting ? String(localized: "停止中") : working || background == 0 ? String(localized: "停止当前任务") : String(localized: "停止后台任务"))
            : working ? (features.steersWhileRunning ? String(localized: "补充到当前任务") : String(localized: "加入发送队列")) : String(localized: "发送消息"))
        .contextMenu {
            if !stopping {
                if let enqueue = features.enqueue { Button("加入队列", action: enqueue).disabled(!sendEnabled || !model.canSend) }
                if let onStop {
                    Button("停止当前任务", action: onStop).disabled(interrupting || serverUnavailableReason != nil)
                    if working {
                        Button("停止并发送") { onSend(true) }.disabled(!sendEnabled || !model.canSend || sendState?.sending == true || interrupting)
                    }
                }
            }
        }
    }

    private var sendKey: String { features.enterSends ? "↩" : "⌘↩" }
}

/// The send / stop button: a solid circle.
private struct ComposerActionButtonStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(RiffetFont.barTitle)
            .foregroundStyle(enabled ? (appearsActive ? palette.primaryFg : palette.fg3) : palette.fg4)
            .frame(width: 30, height: 30)
            .background(Circle().fill(enabled && appearsActive ? palette.primary : palette.bgMuted))
            .opacity(configuration.isPressed ? 0.8 : 1)
            .scaleEffect(reduceMotion ? 1 : (configuration.isPressed ? 0.965 : 1))
            .animation(reduceMotion ? nil : Motion.fast, value: configuration.isPressed)
            .animation(reduceMotion ? nil : Motion.fast, value: appearsActive)
            .contentShape(Circle())
    }
}

/// The one motion for what changes size around the input: cards and docks arriving above it, rows
/// inside it, its height after a send. Short and the same everywhere; callers drop it under Reduce Motion.
enum ComposerMotion {
    static let resize = Motion.standard
    /// Fades in rising a little, and leaves the same way, as the share sheet's toast does.
    static let insert = AnyTransition.opacity.combined(with: .offset(y: 8))
}

/// The composer bar's last measured space, per kind of composer (`ComposerView.barKind`).
private enum ComposerBarWidths {
    struct Kind: Hashable {
        let composer: ObjectIdentifier
    }
    static var space: [Kind: CGFloat] = [:]
}

extension ComposerView where Trailing == EmptyView {
    init(
        model: ComposerModel, placeholder: String, working: Bool, background: Int = 0, sendState: ComposerSendState?, minLines: CGFloat = 1,
        features: ComposerFeatures = ComposerFeatures(), fullscreen: Binding<Bool>? = nil,
        onSend: @escaping (_ interrupt: Bool) -> Void, onStop: (() -> Void)?,
        upload: @escaping (PickedFile) async throws -> Attachment, @ViewBuilder controls: () -> Controls
    ) {
        self.init(
            model: model, placeholder: placeholder, working: working, background: background, sendState: sendState, minLines: minLines,
            features: features, fullscreen: fullscreen, onSend: onSend, onStop: onStop, upload: upload,
            controls: controls, trailing: { EmptyView() }
        )
    }
}

struct DesktopContextChip: View {
    let context: QuickPromptDesktopContext
    let remove: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.xs + 2) {
            Image(icon: "macwindow").font(RiffetFont.caption).foregroundStyle(palette.accent)
            Text(context.chipText)
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: 240)
            Button(action: remove) {
                Image(icon: "xmark").font(RiffetFont.footnote).foregroundStyle(palette.fg3)
            }
            .buttonStyle(IconButtonStyle(size: Space.xl))
            .tip("移除前台上下文")
            .accessibilityLabel("移除前台上下文")
        }
        .padding(.leading, Space.sm)
        .padding(.trailing, Space.xs)
        .frame(height: 28)
        .background(palette.accentSoft.opacity(0.55), in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .tip(String(localized: "发送时附带此前台应用与窗口上下文，点 × 移除"))
    }
}

struct AttachmentChip: View {
    let item: ComposerModel.Item
    let projectId: String?
    var unavailableReason: String?
    let retry: () -> Void
    let remove: () -> Void
    @Environment(\.palette) private var palette
    @State private var hovering = false
    @FocusState private var removeFocused: Bool
    @State private var failureDetail: String?
    @State private var loadedPreview: NSImage?
    @State private var imageAnchor = ImageViewer.Anchor()
    @State private var previewHidden = false

    var body: some View {
        Group {
            if isImage {
                imageTile
            } else {
                fileCard
            }
        }
        .overlay(alignment: .topTrailing) {
            Button(action: remove) {
                Image(icon: "xmark").font(.riffet(size: S(8), weight: .bold))
                    .foregroundStyle(palette.primaryFg)
                    .frame(width: 20, height: 20)
                    .background(Circle().fill(palette.fg3))
                    .frame(width: Space.xl, height: Space.xl)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focused($removeFocused)
            .tip("移除")
            .accessibilityLabel("移除")
            .offset(x: Space.sm, y: -Space.sm)
            .opacity(hovering || removeFocused ? 1 : 0)
            .allowsHitTesting(hovering || removeFocused)
        }
        .onHover { hovering = $0 }
        .noticeSheet("错误详情", message: $failureDetail)
        .task(id: item.id) {
            guard isImage, item.file.preview == nil, loadedPreview == nil, case let .uploaded(attachment) = item.state else { return }
            loadedPreview = await ImageLoader.shared.image(for: .attachment(attachment.id), projectId: projectId)
        }
    }

    private var imageTile: some View {
        let shape = RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
        return ZStack {
            switch item.state {
            case .queued, .uploading:
                VStack(spacing: Space.xxs) {
                    Spinner(size: .small)
                    if case .uploading = item.state, let source = item.file.source, source.size > 0 {
                        Text(Double(item.file.progress.sent) / Double(source.size), format: .percent.precision(.fractionLength(0)))
                            .font(RiffetFont.footnote)
                            .monospacedDigit()
                            .foregroundStyle(palette.fg3)
                    }
                }
                .frame(width: 64, height: 64)
                .background(palette.bgSubtle, in: shape)
                .overlay(shape.strokeBorder(palette.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
            case let .failed(failure):
                VStack(spacing: Space.xxs) {
                    Image(icon: "photo")
                        .font(RiffetFont.body)
                        .foregroundStyle(palette.danger)
                    Button("重试", action: retry)
                        .buttonStyle(.plain)
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.accent)
                        .disabled(unavailableReason != nil)
                        .tip(unavailableReason ?? failure.message)
                }
                .frame(width: 64, height: 64)
                .background(palette.bgSubtle, in: shape)
                .overlay(shape.strokeBorder(palette.danger.opacity(0.45), lineWidth: 1))
                .onTapGesture {
                    if let detail = failure.detail { failureDetail = detail }
                }
            case .uploaded:
                Button(action: preview) {
                    Group {
                        if let preview = item.file.preview ?? loadedPreview {
                            Image(nsImage: preview).resizable().aspectRatio(contentMode: .fill)
                        } else {
                            Image(icon: "photo").font(RiffetFont.body).foregroundStyle(palette.fg3)
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .background(palette.bgMuted)
                        }
                    }
                    .frame(width: 64, height: 64)
                    .clipShape(shape)
                    .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
                    .background(ImageViewerAnchorView(anchor: imageAnchor).id(item.id).allowsHitTesting(false))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .opacity(previewHidden ? 0 : 1)
                .tip(item.file.name)
                .accessibilityLabel("预览")
                .accessibilityValue(Text(verbatim: item.file.name))
            }
        }
        .frame(width: 64, height: 64)
    }

    private var fileCard: some View {
        let shape = RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
        return HStack(spacing: Space.sm) {
            ZStack {
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .fill(palette.bgMuted)
                Image(icon: RowBuilder.fileAttachmentSymbol(name: item.file.name, mimeType: item.file.mimeType))
                    .font(.riffet(size: S(14)))
                    .foregroundStyle(palette.fg2)
            }
            .frame(width: 28, height: 28)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 1) {
                Text(item.file.name)
                    .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                    .truncationMode(.middle)
                fileSubtitle
                    .font(RiffetFont.footnote)
                    .monospacedDigit()
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, Space.sm)
        .frame(minWidth: 160, maxWidth: 220, minHeight: 44, maxHeight: 44, alignment: .leading)
        .background(hovering ? palette.bgHover : palette.bgSubtle, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 1))
        .tip(item.file.name)
    }

    @ViewBuilder
    private var fileSubtitle: some View {
        switch item.state {
        case .queued:
            Text("等待上传")
        case .uploading:
            if let source = item.file.source, source.size > 0 {
                let pct = Int((Double(item.file.progress.sent) / Double(source.size) * 100).rounded())
                Text(String(localized: "上传中 · \(pct)%"))
            } else {
                Text("上传中…")
            }
        case let .uploaded(attachment):
            let byteCount = Int64(item.file.bytes.size) > 0 ? Int64(item.file.bytes.size) : attachment.size
            let sizeText = ByteCountFormatter.string(fromByteCount: byteCount, countStyle: .file)
            let ext = (item.file.name as NSString).pathExtension.uppercased()
            Text(ext.isEmpty ? sizeText : "\(ext) · \(sizeText)")
        case let .failed(failure):
            HStack(spacing: Space.xs) {
                if let detail = failure.detail {
                    Button(failure.message) { failureDetail = detail }
                        .buttonStyle(.plain).foregroundStyle(palette.danger).tip("查看详情")
                } else {
                    Text(failure.message).foregroundStyle(palette.danger)
                }
                Button("重试", action: retry).buttonStyle(.plain).foregroundStyle(palette.accent).fixedSize()
                    .disabled(unavailableReason != nil).tip(unavailableReason ?? "")
            }
        }
    }

    private var isImage: Bool {
        let mime = item.file.mimeType.lowercased()
        return mime.hasPrefix("image/") && mime != "image/svg+xml"
    }

    /// The web's composer chip opens its image in the viewer; uploaded ones load the stored original.
    private func preview() {
        guard isImage else { return }
        let source: TimelineImageSource
        if case let .uploaded(attachment) = item.state {
            source = .attachment(attachment.id)
        } else if !item.file.data.isEmpty {
            source = .local(item.file.data)
        } else {
            return
        }
        let name = item.file.name
        if let image = item.file.preview ?? loadedPreview {
            ImageViewer.shared.show(image: image, source: source, projectId: projectId, label: name,
                origin: imageAnchor.origin(cropped: true, visibility: { previewHidden = !$0 }))
        } else {
            Task {
                guard let image = await ImageLoader.shared.image(for: source, projectId: projectId) else { return }
                guard imageAnchor.view?.window != nil else { return }
                loadedPreview = image
                ImageViewer.shared.show(image: image, source: source, projectId: projectId, label: name,
                    origin: imageAnchor.origin(cropped: true, visibility: { previewHidden = !$0 }))
            }
        }
    }
}

/// Approval and, for agents that have one, the mode of the open conversation: how the agent should behave.
struct SessionControls: View {
    let workbench: Workbench
    let session: Session
    let catalog: NativeBackendCatalogEntry?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var hidesPermission: Bool { workbench.settings?.sessionViewShows("composerPermission") == false }

    var body: some View {
        HStack(spacing: Space.xxs) {
            if let catalog {
                if catalog.capabilities.supportsPermissionSelection, !catalog.capabilities.permissions.isEmpty, !hidesPermission {
                    let modes = session.agentID != AgentDirectory.quickChat && catalog.capabilities.supportsModeSelection ? catalog.capabilities.modes : []
                    let defaultApproval = catalog.capabilities.defaultPermission.flatMap { id in catalog.capabilities.permissions.first { $0.id == id }?.id }
                        ?? catalog.capabilities.permissions.first?.id ?? ""
                    let defaultMode = catalog.capabilities.defaultMode.flatMap { id in modes.first { $0.id == id }?.id }
                        ?? (modes.first { $0.id == "agent" } ?? modes.first)?.id ?? ""
                    let control = workbench.control
                    let status = workbench.status
                    let reportedApproval = control?.approval ?? status?.approval
                    let settled = control?.blockage?.reason != "config_pending"
                        && status?.phase != .starting
                        && status?.phase != .offline
                    let savedApproval = session.approval
                    let effectiveApproval = (settled ? reportedApproval : nil) ?? savedApproval ?? defaultApproval
                    let requestedApproval = (settled && reportedApproval != nil && savedApproval != nil && reportedApproval != savedApproval)
                        ? savedApproval : nil
                    let rawWarning = effectiveApproval == reportedApproval
                        ? (control?.approvalWarning ?? status?.approvalWarning) : nil
                    let approvalWarning = rawWarning
                        .map { localizedText($0, fallback: "") }
                        .flatMap { $0.isEmpty ? nil : $0 }
                    let modeFallback = control?.modeFallback ?? status?.modeFallback
                    let activeMode = modeFallback?.actualMode ?? (modes.contains { $0.id == session.mode } ? session.mode : defaultMode)
                    OptionMenu(
                        title: String(localized: "权限模式"), options: catalog.capabilities.permissions,
                        selection: effectiveApproval,
                        modes: modes,
                        modeSelection: activeMode,
                        chooseMode: { value in Task { await workbench.setMode(value, for: session.id) } },
                        requestedApproval: requestedApproval,
                        approvalWarning: approvalWarning,
                        modeFallback: modeFallback,
                        backendId: session.agentID
                    ) { value in
                        Task { await workbench.setApproval(value, for: session.id) }
                    }
                    .equatable()
                    .transition(.opacity)
                }
                if session.agentID != AgentDirectory.quickChat, session.archivedAt == nil {
                    SessionToolsPicker(workbench: workbench, session: session, capabilities: catalog.capabilities)
                        .transition(.opacity)
                }
            }
        }
        // The catalog arrives after the bar: its chip fades in rather than popping.
        .animation(reduceMotion ? nil : ComposerMotion.resize, value: catalog != nil)
        .id("\(session.id)|\(session.agentID)|\(session.backendProfileId ?? "")")
    }
}

/// What the open conversation runs as: the context meter, the model and its parameters
/// (`PickerOptions.kt`'s Fast, Max, thinking and effort rules).
struct SessionModelControls: View {
    let workbench: Workbench
    let session: Session
    let catalog: NativeBackendCatalogEntry?
    var quickChat = false
    /// The catalog is still being read: the chip waits with a spinner.
    var loading = false
    /// Re-reads the session's catalog as the list opens.
    var refresh: (() async -> Void)?
    var threshold: (() -> Void)?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var currentProfileId: String? {
        session.backendProfileId
            ?? catalog?.profiles.first(where: { $0.isDefault?.boolValue == true })?.id
            ?? catalog?.profiles.first?.id
    }

    /// The current provider and those the conversation can move to, in the catalog's order. Empty
    /// (a flat list, fixed provider) when nothing qualifies.
    private var providers: [ProviderModels] {
        guard let catalog, let current = currentProfileId else { return [] }
        var seen: Set<String> = [current]
        let others = workbench.catalogs.continuations(for: session).filter { seen.insert($0.profile.id).inserted }
        guard !others.isEmpty, let profile = catalog.profiles.first(where: { $0.id == current }) else { return [] }
        let entries = [ProviderModels(profile: profile, models: catalog.models)]
            + others.map { ProviderModels(profile: $0.profile, models: $0.models) }
        let order = Dictionary(catalog.profiles.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
        return entries.enumerated().sorted {
            (order[$0.element.profileId] ?? Int.max, $0.offset) < (order[$1.element.profileId] ?? Int.max, $1.offset)
        }.map(\.element)
    }

    private var fixedProviderLabel: String? {
        guard providers.isEmpty, let current = currentProfileId else { return nil }
        return catalog?.profiles.first(where: { $0.id == current })?.name
    }

    private var modelFallback: NativeModelFallback? {
        workbench.control?.modelFallback ?? workbench.status?.modelFallback
    }

    private var showsMeter: Bool { !quickChat && (workbench.context?.size ?? 0) > 0 && workbench.settings?.sessionViewShows("composerContext") != false }

    var body: some View {
        let providers = self.providers
        HStack(spacing: Space.xxs) {
            if showsMeter, let context = workbench.context {
                ContextMeter(context: context, threshold: threshold).transition(.opacity)
            }
            if let catalog, catalog.capabilities.supportsModelSelection {
                ModelControls(
                    catalog: catalog.models,
                    selection: session.model,
                    usage: quickChat ? nil : {
                        guard let api = workbench.accountUsageAPI else { return nil }
                        let next = try? await api.agentUsage(agentId: session.agentID, projectId: nil, profileId: nil, sessionId: session.id, global: false)
                        return workbench.accountUsageAPI === api ? next : nil
                    },
                    usageDetailsWorkbench: workbench.isRemoteSession(session) ? nil : workbench,
                    usageRevision: workbench.backendRevision,
                    usageAvailable: workbench.isObjectServerAvailable(session.id),
                    loading: loading,
                    providers: providers,
                    activeProviderId: currentProfileId,
                    fixedProviderLabel: fixedProviderLabel,
                    providerSwitchNote: providers.isEmpty ? nil : String(localized: "切换后，新提供商会收到会话上下文。"),
                    modelFallback: modelFallback,
                    chooseInProvider: { provider, value in
                        Task { await workbench.switchProfile(provider, model: value, for: session.id) }
                    },
                    scope: "\(workbench.serverOf(session.id))|\(session.id)|\(session.agentID)|\(session.backendProfileId ?? "")|\(workbench.catalogs.connectionRevision)",
                    usageStoreKey: "\(workbench.baseURL.absoluteString)|\(workbench.serverOf(session.id))|\(session.id)|\(session.agentID)|\(session.backendProfileId ?? "")",
                    remembered: (workbench.isRemoteSession(session) ? workbench.catalogs.settings(on: workbench.serverOf(session.id)) : workbench.settings)?.defaultsFor(agent: session.agentID)?.profileModels ?? [:],
                    refresh: refresh,
                    popupAlignment: .trailing
                ) { value in
                    Task { await workbench.setModel(value, for: session.id) }
                }
                .id("\(session.id)|\(session.agentID)|\(session.backendProfileId ?? "")")
                .transition(.opacity)
            } else if loading, catalog == nil {
                ModelControls(catalog: [], selection: session.model, loading: true, popupAlignment: .trailing) { _ in }
                    .transition(.opacity)
            }
        }
        // The meter and the model chip arrive after the bar (the first usage, the catalog): they fade in.
        .animation(reduceMotion ? nil : ComposerMotion.resize, value: [showsMeter, catalog != nil])
        // Another conversation's controls replace these at once, rather than fading across them.
        .id(session.id)
    }
}

/// The provider's window or compaction meter, from its own count (`Composer.tsx`'s
/// `ContextMeter`); nothing at all when the backend does not report one.
struct ContextMeter: View {
    let context: NativeContext
    var threshold: (() -> Void)?
    @Environment(\.palette) private var palette
    @State private var open = false

    private static let labels = [
        "system_prompt": String(localized: "系统提示词"), "tools": String(localized: "工具定义"), "rules": String(localized: "规则"), "skills": "Skills",
        "mcp": String(localized: "MCP 与动态工具"), "subagents": String(localized: "子 Agent 定义"), "summarized_conversation": String(localized: "已压缩的对话"), "conversation": String(localized: "对话"),
        "cached_input": String(localized: "缓存输入"), "cacheRead": String(localized: "缓存读取"), "cache_write": String(localized: "缓存写入"), "cacheWrite": String(localized: "缓存写入"), "reasoning_output": String(localized: "思考输出"),
        "systemPrompt": String(localized: "系统提示词"), "toolDefinitions": String(localized: "工具定义"), "developerMessages": String(localized: "指令"), "userMessages": String(localized: "你的消息"),
        "assistantMessages": String(localized: "回复"), "toolResponses": String(localized: "工具结果"), "otherMessages": String(localized: "其他"),
    ]

    private func partLabel(_ part: NativeContextBreakdown) -> String {
        if part.id == "input" {
            let splitFromCache = parts.contains { ["cached_input", "cacheRead", "cacheWrite"].contains($0.id) }
            return splitFromCache ? String(localized: "未缓存输入") : String(localized: "输入")
        }
        if part.id == "output" {
            return parts.contains { $0.id == "reasoning_output" } ? String(localized: "回复输出") : String(localized: "输出")
        }
        return Self.labels[part.id] ?? (part.label.isEmpty ? part.id : part.label)
    }

    private var ratio: Double { min(1, max(0, Double(context.used) / Double(context.size))) }
    private var title: String { String(localized: "上下文用量") }
    private var breakdownTotal: Int64 { parts.reduce(0) { $0 + $1.tokens } }
    private var breakdownBase: Int64 {
        context.breakdownEstimated ? max(breakdownTotal, 1) : max(1, max(context.size, max(context.used, breakdownTotal)))
    }
    private func formatShare(_ tokens: Int64) -> String {
        let pct = Double(tokens) / Double(breakdownBase) * 100
        return tokens > 0 && pct < 1 ? "<1%" : "\(Int(pct.rounded()))%"
    }
    /// The chip's own ink until the window runs short: the ring is a glance, not an accent.
    private var tone: Color { ratio >= 0.9 ? palette.danger : ratio >= 0.75 ? palette.warning : palette.fg2 }

    var body: some View {
        Button { open.toggle() } label: {
            // The ring alone; the figures are in the tooltip and the popover.
            ZStack {
                Circle().stroke(palette.lineStrong, lineWidth: 2)
                Circle().trim(from: 0, to: ratio).stroke(tone, style: StrokeStyle(lineWidth: 2, lineCap: .round)).rotationEffect(.degrees(-90))
            }
            .frame(width: S(13), height: S(13))
        }
        .buttonStyle(ChipButtonStyle())
        .tip(hint)
        .accessibilityLabel(title)
        .accessibilityValue(Text(verbatim: "\(percent)%"))
        .stylePopover(isPresented: $open, arrowEdge: .top) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(title).font(RiffetFont.barTitle).foregroundStyle(palette.fg)
                        Text("\(percent)%").font(.riffet(size: S(13)).monospacedDigit()).foregroundStyle(palette.fg3)
                    }
                    Spacer()
                    Text("\(Self.compactTokens(context.used)) / \(Self.compactTokens(context.size))")
                        .font(.riffet(size: S(13)).monospacedDigit())
                        .foregroundStyle(palette.fg3)
                }
                bar.padding(.top, Space.sm)
                if context.limitKind == "compaction" {
                    Text("自动压缩阈值 \(Self.compactTokens(context.size)) tokens · 按最近一次响应计量")
                        .font(RiffetFont.footnote).foregroundStyle(palette.fg3)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.top, Space.sm)
                }
                if !parts.isEmpty {
                    VStack(spacing: 6) {
                        if context.breakdownEstimated {
                            Text("内容估算 · ~\(Self.compactTokens(breakdownTotal))")
                                .font(RiffetFont.footnote).foregroundStyle(palette.fg3)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        ForEach(parts, id: \.id) { part in
                            HStack(spacing: Space.sm) {
                                Text(partLabel(part)).font(RiffetFont.caption).foregroundStyle(palette.fg2).lineLimit(1)
                                Spacer(minLength: Space.sm)
                                Text("\(context.breakdownEstimated ? "~" : "")\(Self.compactTokens(part.tokens))").font(.riffet(size: S(12)).monospacedDigit()).foregroundStyle(palette.fg3)
                                Text(formatShare(part.tokens))
                                    .font(.riffet(size: S(12)).monospacedDigit())
                                    .foregroundStyle(palette.fg3)
                                    .frame(width: 40, alignment: .trailing)
                            }
                        }
                    }
                    .padding(.top, Space.md)
                }
                if let threshold {
                    PanelRule().padding(.vertical, Space.sm)
                    Button("设置自动压缩阈值") { open = false; threshold() }
                        .buttonStyle(ChipButtonStyle())
                }
            }
            .padding(Space.md)
            .frame(width: 288)
        }
    }

    private var percent: Int { Int((Double(context.used) / Double(context.size) * 100).rounded()) }
    private var hint: String { "\(title) \(percent)% · \(Self.compactTokens(context.used)) / \(Self.compactTokens(context.size))" }

    /// The breakdown without empty parts, as the web lists it.
    private var parts: [NativeContextBreakdown] { context.breakdown.filter { $0.tokens > 0 } }

    /// The used share as one rounded bar of contiguous segments, each a lighter step of the tone.
    private var bar: some View {
        GeometryReader { geometry in
            HStack(spacing: 0) {
                if parts.isEmpty || context.breakdownEstimated {
                    Rectangle().fill(tone).frame(width: geometry.size.width * ratio)
                } else {
                    ForEach(Array(parts.enumerated()), id: \.element.id) { index, part in
                        Rectangle()
                            .fill(tone.opacity(1 - Double(index) * (0.7 / Double(parts.count))))
                            .frame(width: geometry.size.width * ratio * Double(part.tokens) / Double(max(1, max(context.used, breakdownTotal))))
                    }
                }
                Spacer(minLength: 0)
            }
            .background(palette.line)
            .clipShape(Capsule())
        }
        .frame(height: 6)
    }

    static func compactTokens(_ value: Int64) -> String {
        if value >= 10_000 { return "\((value + 500) / 1000)k" }
        if value >= 1_000 { return String(format: "%.1fk", Double(value) / 1000.0) }
        return "\(value)"
    }
}

extension String {
    func ifEmpty(_ fallback: String) -> String { isEmpty ? fallback : self }
}

/// Touch ID (or the login password) before an approval, when the reader turned that on.
enum TouchID {
    static func confirm(_ reason: String) async -> Bool {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return true }
        return (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
    }
}

extension EnvironmentValues {
    /// What Escape does in a composer with no menu open, when its host has a use for it.
    @Entry var composerEscape: (() -> Void)?
}
