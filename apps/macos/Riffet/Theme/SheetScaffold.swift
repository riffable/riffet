import AppKit
import SwiftUI

/// The four sheet widths, the same as the Web dialog (macos.md §4.2).
enum SheetWidth {
    /// A question and its answer: a sentence or two.
    case confirm
    /// A short form (the default).
    case form
    /// Reading or editing one object.
    case content
    /// A workspace of its own: an editor beside a preview, a list beside a detail.
    case workspace

    var points: CGFloat {
        switch self {
        case .confirm: 420
        case .form: 512
        case .content: 768
        case .workspace: 1080
        }
    }
}

/// What the body of a sheet sits on.
enum SheetSurface {
    /// The sheet's own surface. The body scrolls when it is taller than the sheet may be.
    case plain
    /// `bgGrouped` with `onGroupedSurface`, for `.riffetForm()` content: the form brings its own scrolling and
    /// its own side padding, so header and footer line up with its cards instead of the usual 20.
    case grouped
    /// The sheet's own surface, with the body edge to edge and no scrolling: a workspace that lays itself out
    /// (a master-detail pane, an editor beside a preview).
    case flush
}

/// The main button of a sheet's footer.
struct SheetAction {
    var title: Text
    /// `.primary` for an ordinary action; `.danger` for an irreversible one, which does not answer Return.
    var kind: SolidButtonStyle.Kind = .primary
    var isEnabled = true
    /// A second key for the action next to Return (⌘S on a save).
    var shortcut: KeyboardShortcut?
    var perform: () -> Void

    init(_ title: LocalizedStringResource, kind: SolidButtonStyle.Kind = .primary, isEnabled: Bool = true, shortcut: KeyboardShortcut? = nil, perform: @escaping () -> Void) {
        self.init(Text(title), kind: kind, isEnabled: isEnabled, shortcut: shortcut, perform: perform)
    }

    /// For a name that is only known at run time (already localized by its owner).
    init(verbatim title: String, kind: SolidButtonStyle.Kind = .primary, isEnabled: Bool = true, shortcut: KeyboardShortcut? = nil, perform: @escaping () -> Void) {
        self.init(Text(verbatim: title), kind: kind, isEnabled: isEnabled, shortcut: shortcut, perform: perform)
    }

    private init(_ title: Text, kind: SolidButtonStyle.Kind, isEnabled: Bool, shortcut: KeyboardShortcut?, perform: @escaping () -> Void) {
        self.title = title
        self.kind = kind
        self.isEnabled = isEnabled
        self.shortcut = shortcut
        self.perform = perform
    }
}

/// One structure for every `.sheet`: a title, the body, and a footer with the buttons at the right.
///
/// - The head and the footer draw no rule; a body that scrolls fades under the head instead.
/// - The primary action is rightmost and answers Return; cancel sits before it. Esc cancels
///   (`onExitCommand`). A click outside does not close the sheet.
/// - An irreversible confirm passes a `.danger` action: Return then lands on cancel.
/// - Height follows the body up to the window height minus 64.
struct SheetScaffold<Content: View, Leading: View>: View {
    private let title: Text
    private let detail: Text?
    private let width: SheetWidth
    private let surface: SheetSurface
    private let scrolls: Bool
    private let primary: SheetAction?
    private let cancelTitle: LocalizedStringResource?
    private let onCancel: (() -> Void)?
    private let busy: Bool
    private let content: Content
    private let leading: Leading

    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var heightLimit = Self.windowLimit()

    /// - Parameters:
    ///   - scrolls: wrap a `.plain` body in a scroll view. Pass `false` when the body is a list or an
    ///     editor that scrolls itself.
    ///   - cancelTitle: the cancel button's name; `nil` for a sheet whose only button closes it, which
    ///     then goes in `primary`.
    ///   - onCancel: replaces `dismiss()` for cancel and Esc, for a sheet that owns a draft.
    ///   - busy: the action is under way: cancel is disabled and Esc does nothing until it ends.
    init(
        _ title: Text,
        detail: Text? = nil,
        width: SheetWidth = .form,
        surface: SheetSurface = .plain,
        scrolls: Bool = true,
        primary: SheetAction?,
        cancelTitle: LocalizedStringResource? = "取消",
        onCancel: (() -> Void)? = nil,
        busy: Bool = false,
        @ViewBuilder content: () -> Content,
        @ViewBuilder leading: () -> Leading
    ) {
        self.title = title
        self.detail = detail
        self.width = width
        self.surface = surface
        self.scrolls = scrolls
        self.primary = primary
        self.cancelTitle = cancelTitle
        self.onCancel = onCancel
        self.busy = busy
        self.content = content()
        self.leading = leading()
    }

    init(
        _ title: LocalizedStringResource,
        detail: LocalizedStringResource? = nil,
        width: SheetWidth = .form,
        surface: SheetSurface = .plain,
        scrolls: Bool = true,
        primary: SheetAction?,
        cancelTitle: LocalizedStringResource? = "取消",
        onCancel: (() -> Void)? = nil,
        busy: Bool = false,
        @ViewBuilder content: () -> Content,
        @ViewBuilder leading: () -> Leading
    ) {
        self.init(
            Text(title), detail: detail.map { Text($0) }, width: width, surface: surface, scrolls: scrolls,
            primary: primary, cancelTitle: cancelTitle, onCancel: onCancel, busy: busy, content: content, leading: leading
        )
    }

    private var side: CGFloat { surface == .grouped ? Space.xl : Space.lg + Space.xs }
    /// A wizard whose steps carry their own buttons passes no `primary`, no cancel and no `leading`.
    private var showsFooter: Bool { primary != nil || cancelTitle != nil || Leading.self != EmptyView.self }
    private var irreversible: Bool { primary?.kind == .danger }

    var body: some View {
        VStack(spacing: 0) {
            header
            bodyView
            if showsFooter {
                footer
            } else {
                Spacer().frame(height: Space.lg + Space.xs)
            }
        }
        .frame(width: width.points)
        .frame(maxHeight: heightLimit)
        .background { if surface == .grouped { palette.bgGrouped } }
        .environment(\.onGroupedSurface, surface == .grouped)
        .onExitCommand { cancel() }
        // `onExitCommand` only hears Esc while something in the sheet has focus, and a confirm has no
        // field; the cancel key on a hidden button works from anywhere in it, footer or not.
        .background {
            Button("") { cancel() }
                .keyboardShortcut(.cancelAction)
                .opacity(0)
                .frame(width: 0, height: 0)
                .accessibilityHidden(true)
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: Space.xxs) {
            title
                .font(RiffetFont.dialogTitle)
                .foregroundStyle(palette.fg)
            if let detail {
                detail
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, side)
        .padding(.top, Space.lg + Space.xs)
        .padding(.bottom, Space.md)
    }

    @ViewBuilder
    private var bodyView: some View {
        switch surface {
        case .grouped:
            content
        case .plain where scrolls:
            ScrollView {
                content
                    .padding(.horizontal, side)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollTopFade()
        case .plain:
            content
                .padding(.horizontal, side)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .flush:
            content
        }
    }

    private var footer: some View {
        HStack(spacing: Space.sm) {
            leading
            Spacer(minLength: Space.sm)
            if let cancelTitle {
                Button { cancel() } label: { Text(cancelTitle) }
                    .buttonStyle(SolidButtonStyle(kind: .secondary))
                    .disabled(busy)
                    // Return lands on cancel when the primary action cannot be undone.
                    .modifier(DefaultActionKey(active: irreversible))
            }
            if let primary {
                Button { primary.perform() } label: { primary.title }
                    .buttonStyle(SolidButtonStyle(kind: primary.kind))
                    .modifier(DefaultActionKey(active: !irreversible))
                    .disabled(!primary.isEnabled || busy)
                    .background {
                        if let shortcut = primary.shortcut {
                            Button("") { if primary.isEnabled && !busy { primary.perform() } }
                                .keyboardShortcut(shortcut)
                                .opacity(0)
                                .frame(width: 0, height: 0)
                                .accessibilityHidden(true)
                        }
                    }
            }
        }
        .padding(.horizontal, side)
        .padding(.top, Space.lg)
        .padding(.bottom, Space.lg + Space.xs)
    }

    private func cancel() {
        guard !busy else { return }
        if let onCancel { onCancel() } else { dismiss() }
    }

    /// The parent window's height less 64; a screen's when no window is key yet.
    private static func windowLimit() -> CGFloat {
        let height = NSApp.keyWindow?.contentLayoutRect.height ?? NSScreen.main?.visibleFrame.height ?? 800
        return max(height - Space.xxl * 2, 240)
    }
}

extension SheetScaffold where Leading == EmptyView {
    init(
        _ title: Text,
        detail: Text? = nil,
        width: SheetWidth = .form,
        surface: SheetSurface = .plain,
        scrolls: Bool = true,
        primary: SheetAction?,
        cancelTitle: LocalizedStringResource? = "取消",
        onCancel: (() -> Void)? = nil,
        busy: Bool = false,
        @ViewBuilder content: () -> Content
    ) {
        self.init(
            title, detail: detail, width: width, surface: surface, scrolls: scrolls, primary: primary,
            cancelTitle: cancelTitle, onCancel: onCancel, busy: busy, content: content, leading: { EmptyView() }
        )
    }

    init(
        _ title: LocalizedStringResource,
        detail: LocalizedStringResource? = nil,
        width: SheetWidth = .form,
        surface: SheetSurface = .plain,
        scrolls: Bool = true,
        primary: SheetAction?,
        cancelTitle: LocalizedStringResource? = "取消",
        onCancel: (() -> Void)? = nil,
        busy: Bool = false,
        @ViewBuilder content: () -> Content
    ) {
        self.init(
            title, detail: detail, width: width, surface: surface, scrolls: scrolls, primary: primary,
            cancelTitle: cancelTitle, onCancel: onCancel, busy: busy, content: content, leading: { EmptyView() }
        )
    }
}

/// `.keyboardShortcut(.defaultAction)` on one button of the footer and on no other.
private struct DefaultActionKey: ViewModifier {
    let active: Bool

    func body(content: Content) -> some View {
        if active {
            content.keyboardShortcut(.defaultAction)
        } else {
            content
        }
    }
}
