import SwiftUI
import UIKit

/// The keyboard's travel, the one driver of the new-session page's fold. Read from the keyboard's own notifications;
/// SwiftUI updates ride the keyboard's spring.
@MainActor @Observable
final class KeyboardTravel {
    /// How far the keyboard covers the screen from the bottom, in points; 0 when it is down or floating.
    private(set) var height: CGFloat = 0
    /// A sheet of the page is up; a keyboard rising in it is not the page's. Set by the page's owner.
    @ObservationIgnored var sheetsUp = false
    /// The page is on screen: another tab's or a pushed page's keyboard is not the page's either.
    @ObservationIgnored var onScreen = false
    /// Whether a rising keyboard folds the page; a falling one always unfolds it.
    var tracking: Bool { onScreen && !sheetsUp }
    @ObservationIgnored private var observer: NSObjectProtocol?

    init() {
        observer = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated { self?.changed(note) }
        }
    }

    deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }

    /// The page's fold, 0 at rest and 1 once the keyboard has risen `foldDistance`.
    var fold: CGFloat { Self.fold(height) }
    nonisolated static func fold(_ height: CGFloat) -> CGFloat { min(max(height / RiffetNewSession.foldDistance, 0), 1) }

    private func changed(_ note: Notification) {
        guard let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else { return }
        let screen = (note.object as? UIScreen)?.bounds ?? end.union(.zero)
        // Docked keyboards end at the screen's bottom; a floating or undocked one does not lift the page.
        let covered = end.maxY >= screen.maxY - 1 ? max(0, screen.maxY - end.minY) : 0
        guard tracking || covered < height else { return }
        guard covered != height else { return }
        let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0
        // The keyboard's own curve (UIKit's curve 7) is this spring.
        withAnimation(duration > 0 ? .interpolatingSpring(mass: 3, stiffness: 1000, damping: 500) : nil) { height = covered }
    }
}
