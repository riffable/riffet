import AppKit
import SwiftUI

// Confirmations, reports and one-line prompts, drawn with `SheetScaffold`'s confirm width in place of
// the system's `.confirmationDialog`, `.alert` and `NSAlert` (macos.md §4.1, DECISIONS 2026-12-12).
// They stay window-attached sheets: only the look is ours.

extension View {
    /// Asks before an action; the sheet closes once [action] has run. A `.danger` action does not answer Return.
    func confirmSheet(
        _ title: Text,
        isPresented: Binding<Bool>,
        message: Text? = nil,
        action: SheetAction,
        cancelTitle: LocalizedStringResource = "取消",
        onCancel: (() -> Void)? = nil
    ) -> some View {
        sheet(isPresented: isPresented) {
            DialogBody(title: title, message: message, action: action.closing(isPresented), cancelTitle: cancelTitle, onCancel: onCancel.map { cancel in { isPresented.wrappedValue = false; cancel() } })
        }
    }

    func confirmSheet(
        _ title: LocalizedStringResource,
        isPresented: Binding<Bool>,
        message: Text? = nil,
        action: SheetAction,
        cancelTitle: LocalizedStringResource = "取消",
        onCancel: (() -> Void)? = nil
    ) -> some View {
        confirmSheet(Text(title), isPresented: isPresented, message: message, action: action, cancelTitle: cancelTitle, onCancel: onCancel)
    }

    /// Asks before an action on [item], shown while it is set; the sheet keeps the item through its closing animation.
    func confirmSheet<Item>(
        item: Binding<Item?>,
        title: @escaping (Item) -> Text,
        message: ((Item) -> Text?)? = nil,
        action: @escaping (Item) -> SheetAction,
        cancelTitle: LocalizedStringResource = "取消"
    ) -> some View {
        modifier(ItemDialog(item: item) { shown, isPresented in
            DialogBody(title: title(shown), message: message?(shown) ?? nil, action: action(shown).closing(isPresented), cancelTitle: cancelTitle, onCancel: nil)
        })
    }

    /// Reports what happened, with one button that closes it; shown while [message] is set.
    func noticeSheet(_ title: LocalizedStringResource, message: Binding<String?>) -> some View {
        modifier(ItemDialog(item: message) { text, isPresented in
            DialogBody(title: Text(title), message: Text(verbatim: text), action: SheetAction("好") { isPresented.wrappedValue = false }, cancelTitle: nil, onCancel: nil)
        })
    }

    /// Reports what happened, with one button that closes it.
    func noticeSheet(_ title: LocalizedStringResource, isPresented: Binding<Bool>, message: Text? = nil) -> some View {
        sheet(isPresented: isPresented) {
            DialogBody(title: Text(title), message: message, action: SheetAction("好") { isPresented.wrappedValue = false }, cancelTitle: nil, onCancel: nil)
        }
    }

    /// Asks for one line of text (a name), the field focused: rename, new branch. [action] reads [text].
    func promptSheet(
        _ title: Text,
        isPresented: Binding<Bool>,
        text: Binding<String>,
        placeholder: LocalizedStringResource? = nil,
        message: Text? = nil,
        action: SheetAction,
        cancelTitle: LocalizedStringResource = "取消",
        onCancel: (() -> Void)? = nil
    ) -> some View {
        sheet(isPresented: isPresented) {
            DialogBody(title: title, message: message, action: action.closing(isPresented), cancelTitle: cancelTitle, onCancel: onCancel.map { cancel in { isPresented.wrappedValue = false; cancel() } }) {
                DialogField(text: text, placeholder: placeholder.map { Text($0) }, multiline: false)
            }
        }
    }

    func promptSheet(
        _ title: LocalizedStringResource,
        isPresented: Binding<Bool>,
        text: Binding<String>,
        placeholder: LocalizedStringResource? = nil,
        message: Text? = nil,
        action: SheetAction,
        cancelTitle: LocalizedStringResource = "取消",
        onCancel: (() -> Void)? = nil
    ) -> some View {
        promptSheet(Text(title), isPresented: isPresented, text: text, placeholder: placeholder, message: message, action: action, cancelTitle: cancelTitle, onCancel: onCancel)
    }
}

extension SheetAction {
    /// The same action, then the sheet closes: the action still reads the state the sheet was shown for,
    /// as a `.confirmationDialog` button's does.
    func closing(_ isPresented: Binding<Bool>) -> SheetAction {
        var action = self
        let run = perform
        action.perform = { run(); isPresented.wrappedValue = false }
        return action
    }
}

/// Shows a dialog while [item] is set, holding the last item while the sheet slides away.
private struct ItemDialog<Item, Dialog: View>: ViewModifier {
    @Binding var item: Item?
    let dialog: (Item, Binding<Bool>) -> Dialog
    @State private var shown: Item?

    func body(content: Content) -> some View {
        let isPresented = Binding(get: { item != nil }, set: { if !$0 { item = nil } })
        content
            .onChange(of: item != nil, initial: true) { _, present in if present { shown = item } }
            .sheet(isPresented: isPresented) {
                if let current = item ?? shown { dialog(current, isPresented) }
            }
    }
}

/// The body every dialog shares: the confirm width, a title, a sentence or two, and the footer.
private struct DialogBody<Extra: View>: View {
    let title: Text
    let message: Text?
    let action: SheetAction
    let cancelTitle: LocalizedStringResource?
    let onCancel: (() -> Void)?
    @ViewBuilder var extra: Extra

    var body: some View {
        SheetScaffold(title, width: .confirm, primary: action, cancelTitle: cancelTitle, onCancel: onCancel) {
            VStack(alignment: .leading, spacing: Space.md) {
                if let message { DialogMessage(text: message) }
                extra
            }
        }
    }
}

/// A dialog's sentence or two under its title.
private struct DialogMessage: View {
    let text: Text
    @Environment(\.palette) private var palette

    var body: some View {
        text
            .font(RiffetFont.body)
            .foregroundStyle(palette.fg2)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }
}

extension DialogBody where Extra == EmptyView {
    init(title: Text, message: Text?, action: SheetAction, cancelTitle: LocalizedStringResource?, onCancel: (() -> Void)?) {
        self.init(title: title, message: message, action: action, cancelTitle: cancelTitle, onCancel: onCancel) { EmptyView() }
    }
}

/// The text field of a prompt, focused when the dialog opens.
private struct DialogField: View {
    @Binding var text: String
    let placeholder: Text?
    let multiline: Bool
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if multiline {
                TextField(text: $text, axis: .vertical) { placeholder }
                    .lineLimit(3...8)
            } else {
                TextField(text: $text) { placeholder }
            }
        }
        .textFieldStyle(RiffetFieldStyle())
        .focused($focused)
        .onAppear { focused = true }
    }
}

// MARK: AppKit

/// The same dialogs for code with no SwiftUI view to attach them to (a menu action, the transcript's
/// AppKit rows, launch checks). Each runs modally, like `NSAlert.runModal()`: as a sheet on the front
/// window, or centred on its own when there is none.
@MainActor
enum DrawnDialog {
    /// Whether the reader chose [action].
    static func confirm(_ title: String, message: String? = nil, action: String, kind: SolidButtonStyle.Kind = .primary, cancelTitle: LocalizedStringResource = "取消") -> Bool {
        run { finish in
            DialogBody(
                title: Text(verbatim: title), message: message.map { Text(verbatim: $0) },
                action: SheetAction(verbatim: action, kind: kind) { finish(0) }, cancelTitle: cancelTitle, onCancel: { finish(-1) }
            )
        } == 0
    }

    /// The index of the chosen action, the first rightmost; nil for [cancelTitle] or Esc.
    static func choose(_ title: String, message: String? = nil, actions: [String], cancelTitle: LocalizedStringResource = "取消") -> Int? {
        guard let first = actions.first else { return nil }
        let chosen = run { finish in
            SheetScaffold(
                Text(verbatim: title), width: .confirm,
                primary: SheetAction(verbatim: first) { finish(0) }, cancelTitle: cancelTitle, onCancel: { finish(-1) }
            ) {
                if let message { DialogMessage(text: Text(verbatim: message)) }
            } leading: {
                // The other actions at the footer's leading end, away from the default one.
                ForEach(Array(actions.dropFirst().enumerated()), id: \.offset) { index, title in
                    Button { finish(index + 1) } label: { Text(verbatim: title) }
                        .buttonStyle(SolidButtonStyle(kind: .secondary))
                }
            }
        }
        return chosen < 0 ? nil : chosen
    }

    /// Reports what happened, with one button that closes it.
    static func notice(_ title: String, message: String) {
        _ = run { finish in
            DialogBody(title: Text(verbatim: title), message: Text(verbatim: message), action: SheetAction("好") { finish(0) }, cancelTitle: nil, onCancel: { finish(0) })
        }
    }

    /// The text entered, trimmed; nil when cancelled.
    static func prompt(_ title: String, message: String? = nil, text: String, placeholder: String? = nil, action: String, multiline: Bool = false) -> String? {
        let draft = Draft(text: text)
        let chosen = run { finish in
            PromptBody(draft: draft, title: title, message: message, placeholder: placeholder, action: action, multiline: multiline, finish: finish)
        }
        return chosen == 0 ? draft.text.trimmingCharacters(in: .whitespacesAndNewlines) : nil
    }

    @Observable
    final class Draft {
        var text: String
        init(text: String) { self.text = text }
    }

    private struct PromptBody: View {
        @Bindable var draft: Draft
        let title: String
        let message: String?
        let placeholder: String?
        let action: String
        let multiline: Bool
        let finish: (Int) -> Void

        var body: some View {
            DialogBody(
                title: Text(verbatim: title), message: message.map { Text(verbatim: $0) },
                action: SheetAction(verbatim: action) { finish(0) }, cancelTitle: "取消", onCancel: { finish(-1) }
            ) {
                DialogField(text: $draft.text, placeholder: placeholder.map { Text(verbatim: $0) }, multiline: multiline)
            }
        }
    }

    /// Runs [content] modally and returns the code it finished with.
    private static func run<Content: View>(_ content: (@escaping (Int) -> Void) -> Content) -> Int {
        // A titled window or a sheet on one: a borderless popup or the menu bar panel that happens to be
        // key closes on the click that answers the dialog, and would take the sheet with it.
        let usable = { (window: NSWindow?) -> NSWindow? in
            guard let window, window.isVisible, window.styleMask.contains(.titled) || window.sheetParent != nil else { return nil }
            return window
        }
        var parent = usable(NSApp.keyWindow) ?? usable(NSApp.mainWindow)
        while let sheet = parent?.attachedSheet { parent = sheet }
        let window = DialogWindow(contentRect: .zero, styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: true)
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isReleasedWhenClosed = false
        let theme = ThemeStore.shared
        let host = NSHostingController(rootView: content { code in NSApp.stopModal(withCode: NSApplication.ModalResponse(rawValue: code)) }
            .environment(\.palette, theme.palette)
            .tint(theme.palette.accent))
        host.sizingOptions = [.preferredContentSize]
        window.contentViewController = host
        window.setContentSize(host.view.fittingSize)
        var closing: NSObjectProtocol?
        if let parent {
            parent.beginSheet(window)
            // The window under it closing ends the dialog as cancelled instead of leaving the app modal.
            closing = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: parent, queue: .main) { _ in
                MainActor.assumeIsolated { NSApp.stopModal(withCode: NSApplication.ModalResponse(rawValue: -1)) }
            }
        } else {
            NSApp.activate()
            window.center()
            window.makeKeyAndOrderFront(nil)
        }
        let response = NSApp.runModal(for: window)
        if let closing { NotificationCenter.default.removeObserver(closing) }
        if let parent = window.sheetParent { parent.endSheet(window) } else { window.orderOut(nil) }
        return response.rawValue
    }

    private final class DialogWindow: NSWindow {
        override var canBecomeKey: Bool { true }
    }
}
