import SwiftUI

/// The content column of a page (docs/design/system/macos.md §3.2), the web's `PageColumn`.
enum PageColumn {
    /// Lists, forms, a project's home: 768.
    case document
    /// Charts side by side: 1200.
    case board
    /// The page lays itself out, with no scroll view and no padding.
    case none

    var width: CGFloat? {
        switch self {
        case .document: 768
        case .board: 1200
        case .none: nil
        }
    }
}

/// A one-level page: its bar (`pageChrome`) over one scroll view holding a centred column. The
/// column's paddings are 32 at the sides, 40 above and 64 below; its width leaves them out.
/// Actions go right of the search field, icon buttons first and the primary action last.
struct PageScaffold<Content: View, Actions: View>: View {
    /// The one-level page whose bar the scaffold draws. nil for what sits under a bar already
    /// drawn (the extensions overview, an attempt group under the window's header).
    var page: WorkbenchPage?
    var workbench: Workbench?
    /// A page that serves several things names itself; the page's own title otherwise.
    var title: String?
    var column: PageColumn = .document
    var search: PageSearch?
    @ViewBuilder let content: Content
    @ViewBuilder let actions: Actions

    private static var sides: CGFloat { Space.xxl }
    private static var top: CGFloat { Space.xxl + Space.sm }
    private static var bottom: CGFloat { Space.xxl * 2 }

    var body: some View {
        Group {
            if let width = column.width {
                ScrollView {
                    content
                        .frame(maxWidth: width, alignment: .topLeading)
                        .padding(.horizontal, Self.sides)
                        .padding(.top, Self.top)
                        .padding(.bottom, Self.bottom)
                        .frame(maxWidth: .infinity)
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollTopFade()
            } else {
                content
            }
        }
        .modifier(OptionalPageChrome(page: page, workbench: workbench, title: title, search: search, actions: actions))
    }
}

/// Initial load only. Refresh errors leave the page's existing content visible.
struct PageLoadState: View {
    let error: String?
    let retry: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: Space.md) {
            if let error {
                Text(error)
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg2)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                Button("重试", action: retry).buttonStyle(SolidButtonStyle(kind: .primary))
            } else {
                Spinner()
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, Space.xxl)
    }
}

private struct OptionalPageChrome<Actions: View>: ViewModifier {
    var page: WorkbenchPage?
    var workbench: Workbench?
    let title: String?
    let search: PageSearch?
    let actions: Actions

    @ViewBuilder
    func body(content: Content) -> some View {
        // Under a bar already drawn, the window keeps its title too.
        if let page, let workbench {
            content
                .navigationTitle(title ?? page.title)
                .pageChrome(page, workbench: workbench, title: title, search: search) { actions }
        } else {
            content
        }
    }
}

extension PageScaffold where Actions == EmptyView {
    init(page: WorkbenchPage? = nil, workbench: Workbench? = nil, title: String? = nil, column: PageColumn = .document, search: PageSearch? = nil, @ViewBuilder content: () -> Content) {
        self.init(page: page, workbench: workbench, title: title, column: column, search: search, content: content, actions: { EmptyView() })
    }
}

extension WorkbenchPage {
    @MainActor @ViewBuilder func webButton(in workbench: Workbench) -> some View {
        if let webPage { WebHandoffButton(page: webPage, workbench: workbench) }
    }

    @MainActor func addWebAction(to menu: NSMenu, in workbench: Workbench) {
        guard let webPage, WebHandoff.isAvailable(workbench) else { return }
        menu.addItem(MenuAction.item(String(localized: "在 Web 中打开"), symbol: "arrow.up.right.square") {
            WebHandoff.open(webPage, in: workbench)
        })
    }
}
