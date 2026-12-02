import Foundation
import RiffetKit

/// Owned by one list. Scroll transitions do not invalidate a SwiftUI view.
@MainActor
final class ScrollRefreshGate {
    private var scrolling = false
    private var pending: (() -> Void)?
    private var flush: DispatchWorkItem?
    private var requestedRevision: Int64?

    func setScrolling(_ scrolling: Bool) {
        if scrolling {
            self.scrolling = true
        } else {
            finish()
        }
    }

    func submit(immediate: @autoclosure () -> Bool, requestedRevision: Int64? = nil, _ apply: @escaping () -> Void) {
        let requested = self.requestedRevision != requestedRevision
        self.requestedRevision = requestedRevision
        if requested || (!scrolling && pending == nil) || immediate() {
            clear()
            apply()
            return
        }
        pending = apply
        // The first deferred update sets the deadline. Replacements keep that deadline.
        if flush == nil {
            schedule(at: .now() + .milliseconds(Int(BudgetsKt.IOS_SCROLL_REFRESH_MAX_MS)))
        }
    }

    func finish() {
        guard scrolling else { return }
        scrolling = false
        if pending != nil {
            flush?.cancel()
            schedule(at: .now())
        }
    }

    /// The workbench is closing and will never display the pending snapshot.
    func cancel() {
        scrolling = false
        clear()
    }

    private func schedule(at deadline: DispatchTime) {
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let apply = pending
            clear()
            apply?()
        }
        flush = work
        DispatchQueue.main.asyncAfter(deadline: deadline, execute: work)
    }

    private func clear() {
        flush?.cancel()
        flush = nil
        pending = nil
    }

    deinit { flush?.cancel() }
}
