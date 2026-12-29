import SwiftUI

/// Keep the system bar's placement and collision handling. Only the four
/// buttons supply their own glass. Compact detail pages keep the space for actions.
struct RiffetSideNavigation: ViewModifier {
    var root = false
    @Environment(\.padLayout) private var layout
    @Environment(\.homeTabs) private var tabs

    func body(content: Content) -> some View {
        let showSideTabs = layout.usesSideTabs && (root || layout.regular)
        return content
            .toolbarVisibility(.hidden, for: .tabBar)
            #if compiler(>=6.4)
            .toolbar {
                if #available(iOS 27.1, *), showSideTabs, let tabs {
                    ToolbarItem(placement: .bottomBar) {
                        RiffetTabButtons(tabs: tabs, vertical: true)
                    }
                    .sharedBackgroundVisibility(.hidden)
                    .axisBehavior(.verticalPreferred)
                }
            }
            #endif
    }
}
