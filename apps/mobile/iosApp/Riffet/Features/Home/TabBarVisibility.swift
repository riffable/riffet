import SwiftUI
import UIKit

/// A page pushed over a tab's first page: on a phone it covers the tab bar, as settings pages do;
/// a wide window keeps its tabs in reach.
struct PushedPageTabBar: ViewModifier {
    @Environment(\.horizontalSizeClass) private var widthClass
    @Environment(\.verticalSizeClass) private var heightClass
    func body(content: Content) -> some View {
        content.background(TabBarVisibility(hidden: !(widthClass == .regular && heightClass == .regular)))
    }
}

/// Shows or hides the tab bar as the page it sits in comes on screen, with UIKit's own animation,
/// so the bar leaves with a push and returns with the pop. SwiftUI's `.toolbar(.hidden, for: .tabBar)`
/// drops it at once and brings it back only after the pop has finished. During a back swipe the bar
/// waits for the swipe to commit; a cancelled swipe leaves it as it was.
///
/// The bar never changes inside `viewWillAppear` or a SwiftUI update: `setTabBarHidden` lays the tab
/// controller out on the spot, and on iOS 27 that renders the page being pushed before SwiftUI has given
/// it its environment, so an `@Environment(AppModel.self)` read on it traps. The change rides the
/// transition's animation instead, or the next turn of the run loop when there is none.
struct TabBarVisibility: UIViewControllerRepresentable {
    let hidden: Bool
    @Environment(\.padLayout) private var padLayout
    func makeUIViewController(context: Context) -> Controller { Controller(hidden: hidden || padLayout.isTablet) }
    func updateUIViewController(_ controller: Controller, context: Context) { controller.update(hidden: hidden || padLayout.isTablet) }

    final class Controller: UIViewController {
        private var hidden: Bool
        init(hidden: Bool) { self.hidden = hidden; super.init(nibName: nil, bundle: nil) }
        /// A window crossing the wide threshold changes what the page on screen wants.
        func update(hidden: Bool) {
            guard hidden != self.hidden else { return }
            self.hidden = hidden
            guard viewIfLoaded?.window != nil else { return }
            apply(animated: false)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
        override func loadView() { view = UIView(); view.isUserInteractionEnabled = false }
        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            guard let tabs = tabBarController, tabs.isTabBarHidden != hidden else { return }
            let hidden = hidden
            guard let coordinator = transitionCoordinator else { apply(animated: animated); return }
            if coordinator.isInteractive {
                coordinator.notifyWhenInteractionChanges { context in
                    if !context.isCancelled { tabs.setTabBarHidden(hidden, animated: true) }
                }
            } else if !coordinator.animate(alongsideTransition: { _ in tabs.setTabBarHidden(hidden, animated: false) }) {
                apply(animated: false)
            }
        }
        /// After the current layout pass, so the page being shown has its environment by then.
        private func apply(animated: Bool) {
            DispatchQueue.main.async { [weak self] in
                guard let self, let tabs = self.tabBarController, tabs.isTabBarHidden != self.hidden else { return }
                tabs.setTabBarHidden(self.hidden, animated: animated)
            }
        }
    }
}
