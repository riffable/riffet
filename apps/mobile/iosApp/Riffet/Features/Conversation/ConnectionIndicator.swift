import SwiftUI
import RiffetKit

/// The connection in the conversation's bar (docs/MOBILE.md「连接状态」): a small spinner while catching up,
/// otherwise one symbol — no network, or a server that cannot be reached or a stream that gave up. The symbol
/// opens a menu that says how old the screen is and, where it means something, retries. The bar shows it only
/// for a `shown` view (`ConnectionIndicator.settle`), so a catch-up that ends at once never flashes.
struct ConnectionIndicator: View {
    let view: ConnectionView
    let retry: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        if view is ConnectionViewSyncing {
            ProgressView().controlSize(.small).tint(palette.fg3)
                .accessibilityLabel(String(localized: "同步中", bundle: .riffet))
        } else {
            Menu {
                if let words = Self.words(view) { Text(words) }
                if view is ConnectionViewOffline || view is ConnectionViewDisconnected {
                    Button(String(localized: "重试", bundle: .riffet), systemImage: "arrow.clockwise", action: retry)
                }
            } label: {
                // Quiet like the bar's other symbols: the menu says what it means (mobile.md §9.8).
                Image(systemName: view is ConnectionViewNoNetwork ? "wifi.slash" : "icloud.slash")
                    .foregroundStyle(palette.fg3)
            }
            .accessibilityLabel(Self.words(view) ?? "")
            .accessibilityIdentifier("conversationConnection")
        }
    }

    /// A catch-up that ends sooner than this never shows its spinner, so coming back does not flash.
    private static let spinnerDelay: Duration = .milliseconds(500)
    /// Once shown, the spinner stays this long, so it does not blink.
    private static let spinnerMinimum: TimeInterval = 0.6

    /// The view the bar shows once [next] has held long enough; run it in `.task(id: String(describing: next))`.
    /// [spinnerSince] is when the spinner last appeared.
    @MainActor static func settle(shown: Binding<ConnectionView>, next: ConnectionView, spinnerSince: Binding<Date>) async {
        if next is ConnectionViewSyncing, shown.wrappedValue is ConnectionViewCurrent {
            try? await Task.sleep(for: spinnerDelay)
            guard !Task.isCancelled else { return }
            spinnerSince.wrappedValue = .now
        } else if next is ConnectionViewCurrent, shown.wrappedValue is ConnectionViewSyncing {
            let left = spinnerMinimum - Date.now.timeIntervalSince(spinnerSince.wrappedValue)
            if left > 0 { try? await Task.sleep(for: .seconds(left)) }
            guard !Task.isCancelled else { return }
        }
        shown.wrappedValue = next
    }

    /// What [view] says in words: the state, and how old the screen is when that is known.
    static func words(_ view: ConnectionView) -> String? {
        func age(_ syncedAt: KotlinLong?) -> String? {
            guard let millis = syncedAt?.int64Value else { return nil }
            let date = Date(timeIntervalSince1970: Double(millis) / 1000)
            if Date.now.timeIntervalSince(date) < 60 { return String(localized: "刚刚同步", bundle: .riffet) }
            let relative = date.formatted(.relative(presentation: .numeric, unitsStyle: .wide).locale(AppLocalization.shared.locale))
            return String(localized: "\(relative)同步", bundle: .riffet)
        }
        switch view {
        case let state as ConnectionViewNoNetwork:
            return [String(localized: "无网络", bundle: .riffet), age(state.syncedAt)].compactMap { $0 }.joined(separator: " · ")
        case let state as ConnectionViewOffline:
            return [String(localized: "服务器离线", bundle: .riffet), age(state.syncedAt)].compactMap { $0 }.joined(separator: " · ")
        case let state as ConnectionViewDisconnected:
            return state.reason.isEmpty ? String(localized: "连接已断开", bundle: .riffet) : state.reason
        default:
            return nil
        }
    }
}
