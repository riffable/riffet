import AppKit
import SwiftUI
import RiffetKit

private extension NSAttributedString.Key {
    /// Soft rounded pill highlight for `/command`, `/skill`, and `@mention` tokens in the composer.
    static let riffetComposerMark = NSAttributedString.Key("riffet.composer-mark")
}

/// Draws rounded `accentSoft` pills behind marked `/command` and `@mention` spans without shifting caret geometry.
private final class ComposerHighlightLayoutManager: NSLayoutManager {
    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: NSPoint) {
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
        guard let storage = textStorage, let ctx = NSGraphicsContext.current?.cgContext else { return }
        let charRange = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        storage.enumerateAttribute(.riffetComposerMark, in: charRange, options: []) { value, range, _ in
            guard let color = value as? NSColor else { return }
            let glyphRange = self.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            guard glyphRange.length > 0 else { return }
            self.enumerateLineFragments(forGlyphRange: glyphRange) { _, usedRect, container, lineGlyphRange, _ in
                let segment = NSIntersectionRange(glyphRange, lineGlyphRange)
                guard segment.length > 0 else { return }
                var rect = self.boundingRect(forGlyphRange: segment, in: container)
                rect.origin.x += origin.x
                rect.origin.y += origin.y
                let top = max(rect.minY, usedRect.minY + origin.y)
                let bottom = min(rect.maxY, usedRect.maxY + origin.y)
                guard bottom > top else { return }
                let pill = CGRect(x: rect.minX - Space.xxs, y: top + 1, width: rect.width + Space.xs, height: max(Space.md, bottom - top - Space.xs))
                let path = CGPath(roundedRect: pill, cornerWidth: Space.xs, cornerHeight: Space.xs, transform: nil)
                ctx.saveGState()
                ctx.addPath(path)
                ctx.setFillColor(color.cgColor)
                ctx.fillPath()
                ctx.restoreGState()
            }
        }
    }
}

/// Quiet chevron button sitting directly inside a raw `@Agent` mention's ` ` slot.
@MainActor
private final class MentionChevronButton: NSButton {
    var mentionIndex: Int = 0
    var onTrigger: ((Int, NSRect, NSView) -> Void)?

    init(pinned: Bool, palette: Palette) {
        super.init(frame: .zero)
        isBordered = false
        bezelStyle = .inline
        imagePosition = .imageOnly
        focusRingType = .none
        refusesFirstResponder = true
        let color = pinned ? palette.nsColor(\.fg2) : palette.nsColor(\.fg4)
        let config = NSImage.SymbolConfiguration(pointSize: RiffetTextSize.x2xs.size, weight: .medium)
            .applying(.init(paletteColors: [color]))
        image = NSImage.icon("chevron.down", accessibilityDescription: String(localized: "选择模型与参数"))?.withSymbolConfiguration(config)
        setTip(String(localized: "选择模型与参数"))
        setAccessibilityLabel(String(localized: "选择模型与参数"))
        target = self
        action = #selector(clicked)
    }

    required init?(coder: NSCoder) { fatalError() }

    @objc private func clicked() {
        guard let host = superview else { return }
        onTrigger?(mentionIndex, frame, host)
    }
}

/// The keys a composer menu (`/` commands, `@` files) takes while it is open.
enum ComposerKey {
    case up, down, accept, dismiss
}

/// The composer's text area: an `NSTextView` that grows with its content between [minHeight] and
/// [maxHeight]. ⌘↩ sends and ⇧⌘↩ interrupts-and-sends; a plain Return sends only when the reader
/// chose that in settings (`composerEnterBehavior`), and ⇧↩/⌥↩ always add a line. Nothing is sent
/// while the input method still has marked (uncommitted) text. Pasting files or an image hands them
/// to [onPasteFiles] and keeps any text that came along.
struct ComposerTextView: NSViewRepresentable {
    @Binding var text: String
    @Binding var height: CGFloat
    /// The caret as a UTF-16 offset, reported on every selection change.
    @Binding var caret: Int
    var focusToken: Int = 0
    /// The request the draft last answered: a new text view starts from it instead of taking the keyboard.
    var focusAnswered: Int = 0
    /// The draft the two tokens belong to. One text view serves every conversation in a window, so its
    /// last token is another draft's after a switch and says nothing about this one.
    var focusOwner: ObjectIdentifier?
    var onFocusAnswered: (Int) -> Void = { _ in }
    /// A caret placement requested from outside (after a menu pick), applied when this changes.
    var caretRequest: CaretRequest?
    var enterSends = true
    var fontSize: CGFloat = 14
    /// The plugin and style fonts in effect: a change lays the text out again.
    private var fontKey: String { "\(AppearanceFonts.current.key)|\(DisplayPreferences.shared.style.fonts)" }
    /// How a height change typing did not cause animates (a send clearing the draft, a restored or
    /// quoted one). Typing resizes at once, in the same pass as the text it adds.
    var resize: Animation?
    var onSubmit: (_ interrupt: Bool) -> Void
    var onPasteFiles: (NSPasteboard) -> Bool
    /// Menu navigation; returns whether the key was taken.
    var onKey: (ComposerKey) -> Bool = { _ in false }
    /// Whether the input method holds uncommitted text, which [text] leaves out until it commits.
    var onComposing: (Bool) -> Void = { _ in }
    /// Whether the text view currently holds keyboard focus.
    var onFocusChange: ((Bool) -> Void)? = nil
    /// Views that belong to the composer surface (the card and any open inline menu): clicks
    /// elsewhere in the same window resign focus instead of leaving the highlight stuck.
    var focusBoundary: ComposerFocusBoundary? = nil
    /// Inline `/command`, `/skill`, and `@mention` highlights plus raw `@Agent` model chevrons.
    var highlightSpec: ComposerHighlightSpec? = nil
    /// Opens the model & parameter menu for `agentMentions[index]` anchored at `rect` inside `view`.
    var onOpenMentionPicker: ((Int, NSRect, NSView) -> Void)? = nil
    @Environment(\.palette) private var palette

    struct CaretRequest: Equatable {
        let offset: Int
        let token: Int
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let storage = NSTextStorage()
        let layoutManager = ComposerHighlightLayoutManager()
        storage.addLayoutManager(layoutManager)
        let container = NSTextContainer(size: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        container.lineFragmentPadding = 0
        layoutManager.addTextContainer(container)

        let textView = SubmitTextView(frame: .zero, textContainer: container)
        textView.coordinator = context.coordinator
        textView.focusBoundary = focusBoundary
        textView.delegate = context.coordinator
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.textColor = .labelColor
        textView.drawsBackground = false
        textView.textContainerInset = NSSize(width: 0, height: 2)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        context.coordinator.applyFont(textView, size: fontSize)
        textView.string = text
        context.coordinator.applyHighlights(in: textView, palette: palette)

        let scroll = PassthroughScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.borderType = .noBorder
        scroll.documentView = textView
        context.coordinator.textView = textView
        context.coordinator.report(animation: nil)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        guard let textView = coordinator.textView else { return }
        textView.focusBoundary = focusBoundary
        var needsHighlight = false
        if coordinator.fontSize != fontSize || coordinator.fontKey != fontKey {
            coordinator.applyFont(textView, size: fontSize)
            coordinator.report(animation: nil)
            needsHighlight = true
        }
        if textView.string != text, !textView.hasMarkedText() {
            textView.string = text
            coordinator.report(animation: resize)
            needsHighlight = true
        }
        if coordinator.lastHighlightSpec != highlightSpec {
            needsHighlight = true
        }
        if let caretRequest, coordinator.caretToken != caretRequest.token {
            coordinator.caretToken = caretRequest.token
            let offset = min(caretRequest.offset, (textView.string as NSString).length)
            textView.setSelectedRange(NSRange(location: offset, length: 0))
            textView.scrollRangeToVisible(NSRange(location: offset, length: 0))
        }
        if coordinator.focusOwner != focusOwner {
            // Another conversation in the same text view starts where its draft left off, as a new view does.
            coordinator.focusOwner = focusOwner
            coordinator.focusToken = focusAnswered
            needsHighlight = true
        }
        if needsHighlight, !textView.hasMarkedText() {
            coordinator.applyHighlights(in: textView, palette: palette)
        }
        if coordinator.focusToken != focusToken {
            coordinator.focusToken = focusToken
            onFocusAnswered(focusToken)
            // A conversation covered by the home page or a page does not take the keyboard from it.
            guard !context.environment.covered else { return }
            textView.wantsFocus = true
            DispatchQueue.main.async { textView.takeFocusIfWanted() }
        }
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerTextView
        weak var textView: SubmitTextView?
        var focusToken = -1
        var focusOwner: ObjectIdentifier?
        var caretToken = -1
        var fontSize: CGFloat = 0
        var fontKey = ""
        var lastHighlightSpec: ComposerHighlightSpec?
        private var chevronButtons: [MentionChevronButton] = []
        private var cachedMentionRanges: [MentionRange] = []
        private var hasActiveHighlights = false
        private var lastPaletteSignature = ""

        init(_ parent: ComposerTextView) {
            self.parent = parent
            focusToken = parent.focusAnswered
            focusOwner = parent.focusOwner
        }

        @MainActor func applyHighlights(in textView: SubmitTextView, palette: Palette) {
            lastHighlightSpec = parent.highlightSpec
            guard let storage = textView.textStorage else { return }
            let string = textView.string
            let spec = parent.highlightSpec
            let paletteSignature = "\(palette.values.id)|\(palette.revision)"
            let paletteChanged = paletteSignature != lastPaletteSignature
            let mayContainTokens = spec != nil && !string.isEmpty && (string.contains("@") || string.contains("/"))

            // Fast path for normal typing without `@`/`/` tokens: avoid re-attributing the entire
            // text storage and crossing into Kotlin regex/token scanners on every keystroke.
            if !mayContainTokens, !hasActiveHighlights, !paletteChanged {
                return
            }

            lastPaletteSignature = paletteSignature
            let full = NSRange(location: 0, length: storage.length)
            let markColor = palette.nsColor(\.accentSoft)
            let fgColor = palette.nsColor(\.fg)

            storage.beginEditing()
            storage.removeAttribute(.riffetComposerMark, range: full)
            storage.addAttribute(.foregroundColor, value: fgColor, range: full)
            var mentions: [MentionRange] = []
            var highlighted = false
            if let spec, mayContainTokens {
                mentions = mentionRanges(text: string, labels: spec.mentionLabels)
                for range in mentions {
                    let nsRange = NSRange(location: Int(range.start), length: Int(range.end - range.start))
                    if NSMaxRange(nsRange) <= storage.length {
                        storage.addAttribute(.riffetComposerMark, value: markColor, range: nsRange)
                        highlighted = true
                    }
                }
                let slashes = slashTokenRanges(text: string, items: spec.slashItems, inlineSkills: spec.inlineSkills)
                for range in slashes {
                    let nsRange = NSRange(location: Int(range.start), length: Int(range.end - range.start))
                    if NSMaxRange(nsRange) <= storage.length {
                        storage.addAttribute(.riffetComposerMark, value: markColor, range: nsRange)
                        highlighted = true
                    }
                }
            }
            storage.endEditing()
            hasActiveHighlights = highlighted
            cachedMentionRanges = mentions
            textView.typingAttributes[.foregroundColor] = fgColor
            textView.typingAttributes[.riffetComposerMark] = nil
            textView.needsDisplay = true
            layoutChevrons(in: textView, palette: palette)
        }

        @MainActor func layoutChevrons(in textView: SubmitTextView, palette: Palette) {
            for button in chevronButtons { button.removeFromSuperview() }
            chevronButtons.removeAll()
            guard let spec = parent.highlightSpec,
                  let layoutManager = textView.layoutManager,
                  let container = textView.textContainer,
                  !cachedMentionRanges.isEmpty else { return }
            layoutManager.ensureLayout(for: container)
            let origin = textView.textContainerOrigin
            let totalLen = (textView.string as NSString).length
            for range in cachedMentionRanges {
                let idx = Int(range.index)
                guard range.hasSlot, spec.mentions.indices.contains(idx) else { continue }
                let mention = spec.mentions[idx]
                guard mention.memberId == nil else { continue }
                let slotCharIndex = Int(range.end) - 1
                guard slotCharIndex >= 0, slotCharIndex < totalLen else { continue }
                let glyphRange = layoutManager.glyphRange(forCharacterRange: NSRange(location: slotCharIndex, length: 1), actualCharacterRange: nil)
                guard glyphRange.length > 0 else { continue }
                var rect = layoutManager.boundingRect(forGlyphRange: glyphRange, in: container)
                rect.origin.x += origin.x
                rect.origin.y += origin.y
                guard rect.width > 0, rect.height > 0 else { continue }
                let pinned = mention.model != nil || mention.backendProfileId != nil
                let button = MentionChevronButton(pinned: pinned, palette: palette)
                button.mentionIndex = idx
                button.frame = CGRect(x: rect.minX, y: rect.minY, width: max(rect.width, Space.md + Space.xxs), height: rect.height)
                button.onTrigger = { [weak self] index, anchorRect, host in
                    self?.parent.onOpenMentionPicker?(index, anchorRect, host)
                }
                textView.addSubview(button)
                chevronButtons.append(button)
            }
        }

        @MainActor func relayoutChevronsIfNeeded() {
            guard let textView else { return }
            layoutChevrons(in: textView, palette: parent.palette)
        }

        @MainActor func refreshHighlights() {
            guard let textView, !textView.hasMarkedText() else { return }
            applyHighlights(in: textView, palette: parent.palette)
        }

        @MainActor func applyFont(_ textView: NSTextView, size: CGFloat) {
            fontSize = size
            fontKey = parent.fontKey
            let font = NSFont.riffet(size: size)
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = 4
            textView.font = font
            textView.defaultParagraphStyle = paragraph
            textView.typingAttributes = [.font: font, .paragraphStyle: paragraph, .foregroundColor: NSColor.labelColor]
            if let storage = textView.textStorage {
                storage.addAttributes([.font: font, .paragraphStyle: paragraph], range: NSRange(location: 0, length: storage.length))
            }
        }

        func textDidChange(_ notification: Notification) {
            guard let textView else { return }
            parent.text = textView.string
            if !textView.hasMarkedText() {
                applyHighlights(in: textView, palette: parent.palette)
            }
            reportComposing()
            reportCaret()
            measure()
        }

        private var composing = false
        private var focused = false

        func reportComposing() {
            guard let textView, textView.hasMarkedText() != composing else { return }
            composing.toggle()
            let value = composing
            DispatchQueue.main.async { self.parent.onComposing(value) }
        }

        func reportFocus(_ value: Bool) {
            guard focused != value else { return }
            focused = value
            DispatchQueue.main.async { self.parent.onFocusChange?(value) }
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            reportCaret()
        }

        private func reportCaret() {
            guard let textView else { return }
            let location = textView.selectedRange().location
            if parent.caret != location {
                DispatchQueue.main.async { self.parent.caret = location }
            }
        }

        func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            guard !textView.hasMarkedText() else { return false }
            switch selector {
            case #selector(NSResponder.moveUp(_:)): return parent.onKey(.up)
            case #selector(NSResponder.moveDown(_:)):
                if parent.onKey(.down) { return true }
                return openMentionPickerAtCaret(in: textView)
            case #selector(NSResponder.deleteBackward(_:)):
                return deleteAtomicMention(in: textView)
            case #selector(NSResponder.insertTab(_:)): return parent.onKey(.accept)
            case #selector(NSResponder.cancelOperation(_:)): return parent.onKey(.dismiss)
            case #selector(NSResponder.insertNewline(_:)):
                if parent.onKey(.accept) { return true }
                let flags = NSApp.currentEvent?.modifierFlags.intersection(.deviceIndependentFlagsMask) ?? []
                if parent.enterSends, flags.isDisjoint(with: [.shift, .option, .command, .control]) {
                    parent.onSubmit(false)
                    return true
                }
                return false
            default:
                return false
            }
        }

        /// The laid-out text's height, insets included.
        private func measuredHeight() -> CGFloat? {
            guard let textView, let container = textView.textContainer, let layout = textView.layoutManager else { return nil }
            layout.ensureLayout(for: container)
            return ceil(layout.usedRect(for: container).height + textView.textContainerInset.height * 2)
        }

        /// Reports the height at once. Only from the text view's own callbacks, which run outside
        /// SwiftUI's update, so the editor grows in the same frame as the line typed into it.
        func measure() {
            guard let height = measuredHeight(), abs(parent.height - height) > 0.5 else { return }
            parent.height = height
        }

        /// Reports the height after the update that replaced the text (state cannot change during it),
        /// measured again then so a later edit is not overwritten.
        func report(animation: Animation?) {
            DispatchQueue.main.async {
                guard let height = self.measuredHeight(), abs(self.parent.height - height) > 0.5 else { return }
                withAnimation(animation) { self.parent.height = height }
            }
        }

        func submit(interrupt: Bool) { parent.onSubmit(interrupt) }

        func pasteFiles(_ board: NSPasteboard) -> Bool { parent.onPasteFiles(board) }

        @MainActor private func openMentionPickerAtCaret(in textView: NSTextView) -> Bool {
            guard let spec = parent.highlightSpec, let submitView = textView as? SubmitTextView else { return false }
            let caret = textView.selectedRange().location
            for range in cachedMentionRanges {
                let start = Int(range.start), end = Int(range.end), idx = Int(range.index)
                guard caret >= start, caret <= end, spec.mentions.indices.contains(idx), spec.mentions[idx].memberId == nil else { continue }
                if let button = chevronButtons.first(where: { $0.mentionIndex == idx }) {
                    parent.onOpenMentionPicker?(idx, button.frame, submitView)
                    return true
                }
            }
            return false
        }

        @MainActor private func deleteAtomicMention(in textView: NSTextView) -> Bool {
            let sel = textView.selectedRange()
            guard sel.length == 0, sel.location > 0 else { return false }
            let probe = sel.location - 1
            for range in cachedMentionRanges {
                let start = Int(range.start), end = Int(range.end)
                if probe >= start && probe < end {
                    let target = NSRange(location: start, length: end - start)
                    if textView.shouldChangeText(in: target, replacementString: "") {
                        textView.replaceCharacters(in: target, with: "")
                        textView.didChangeText()
                        textView.setSelectedRange(NSRange(location: start, length: 0))
                    }
                    return true
                }
            }
            return false
        }
    }
}

/// The composer card (and its open slash/mention menu) as AppKit views, so clicks outside them in
/// the same window dismiss keyboard focus from `SubmitTextView`.
final class ComposerFocusBoundary {
    let card = ViewSlot()
    let menu = ViewSlot()

    @MainActor
    func contains(windowPoint: NSPoint, in window: NSWindow) -> Bool {
        for view in [card.view, menu.view].compactMap({ $0 }) where view.window === window {
            let local = view.convert(windowPoint, from: nil)
            if view.bounds.contains(local) { return true }
        }
        return false
    }
}

struct ComposerBoundaryProbe: NSViewRepresentable {
    let slot: ViewSlot

    func makeNSView(context: Context) -> NSView {
        let view = AnchorOnlyView()
        slot.attach(view)
        return view
    }

    func updateNSView(_ view: NSView, context: Context) { slot.attach(view) }
}

final class SubmitTextView: NSTextView {
    weak var coordinator: ComposerTextView.Coordinator?
    weak var focusBoundary: ComposerFocusBoundary?
    /// A focus request made before the view was in a window, taken as soon as it is in one.
    var wantsFocus = false
    private var outsideClickMonitor: Any?

    deinit {
        if let monitor = outsideClickMonitor { NSEvent.removeMonitor(monitor) }
    }

    func takeFocusIfWanted() {
        guard wantsFocus, let window else { return }
        wantsFocus = false
        window.makeFirstResponder(self)
    }

    private func installOutsideClickMonitor() {
        guard outsideClickMonitor == nil else { return }
        outsideClickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            guard let self, let window = self.window, event.window === window, window.firstResponder === self else { return event }
            let inside: Bool
            if let boundary = self.focusBoundary, boundary.card.view != nil {
                inside = boundary.contains(windowPoint: event.locationInWindow, in: window)
            } else {
                let container = self.enclosingScrollView ?? self
                inside = container.bounds.contains(container.convert(event.locationInWindow, from: nil))
            }
            if !inside { window.makeFirstResponder(nil) }
            return event
        }
    }

    private func removeOutsideClickMonitor() {
        if let monitor = outsideClickMonitor {
            NSEvent.removeMonitor(monitor)
            outsideClickMonitor = nil
        }
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        coordinator?.relayoutChevronsIfNeeded()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        coordinator?.refreshHighlights()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            removeOutsideClickMonitor()
            coordinator?.reportFocus(false)
        } else if wantsFocus {
            DispatchQueue.main.async { self.takeFocusIfWanted() }
        }
    }

    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted {
            installOutsideClickMonitor()
            coordinator?.reportFocus(true)
        }
        return accepted
    }

    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned {
            removeOutsideClickMonitor()
            coordinator?.reportFocus(false)
        }
        return resigned
    }

    // Marked text changes post no text-change notification, so the placeholder would draw under it.
    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        coordinator?.reportComposing()
    }

    override func unmarkText() {
        super.unmarkText()
        coordinator?.reportComposing()
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if event.keyCode == 36 || event.keyCode == 76, flags.contains(.command), window?.firstResponder === self {
            guard !hasMarkedText() else { return false }
            coordinator?.submit(interrupt: flags.contains(.shift))
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    /// ⌥↩ adds a line even when Return sends, as ⇧↩ does.
    override func insertNewlineIgnoringFieldEditor(_ sender: Any?) {
        insertText("\n", replacementRange: selectedRange())
    }

    override func paste(_ sender: Any?) {
        let board = NSPasteboard.general
        let copiedFiles = board.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
        let took = coordinator?.pasteFiles(board) ?? false
        // Content copied from a page carries a picture and words: keep both. Files copied in Finder
        // also carry their names as text, which is not what the reader meant to paste.
        if !took || (!copiedFiles && board.string(forType: .string) != nil) { pasteAsPlainText(sender) }
    }

    // A plain-text view only enables Paste for text, so an image alone on the pasteboard (a
    // screenshot) would grey the item out and ⌘V would never reach `paste(_:)`.
    override func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(paste(_:)), isEditable, ComposerModel.holdsAttachment(.general) { return true }
        return super.validateMenuItem(item)
    }

    override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)), isEditable, ComposerModel.holdsAttachment(.general) { return true }
        return super.validateUserInterfaceItem(item)
    }
}

/// The draft's scroll view hands the wheel to the transcript once the draft cannot scroll further
/// that way (`Composer.tsx`), so reading never stalls over the input.
final class PassthroughScrollView: NSScrollView {
    override func scrollWheel(with event: NSEvent) {
        guard let document = documentView else { return super.scrollWheel(with: event) }
        let visible = contentView.bounds
        let atTop = visible.minY <= 0.5
        let atBottom = visible.maxY >= document.frame.height - 0.5
        let up = event.scrollingDeltaY > 0
        let down = event.scrollingDeltaY < 0
        if (up && atTop) || (down && atBottom), let scroller = TranscriptController.active(in: window) {
            let transcript = scroller.hostScrollView
            scroller.forwardedWheel()
            transcript.scrollWheel(with: event)
        } else {
            super.scrollWheel(with: event)
        }
    }
}
