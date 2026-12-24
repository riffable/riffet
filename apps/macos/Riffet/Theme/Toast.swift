import AppKit
import RiffetKit
import SwiftUI

/// One short report of an operation's result (macos.md §4.4). The surface is neutral in every tone;
/// success, info and failure differ only in the leading icon's colour.
struct RiffetToast: Identifiable, Equatable {
    enum Tone: Equatable {
        case success
        case info
        case error

        /// Web toast lifetimes (`apps/web/src/lib/toast.ts`): success 2.8s, info 3.5s, error 6.5s.
        var duration: TimeInterval {
            switch self {
            case .success: return 2.8
            case .info: return 3.5
            case .error: return 6.5
            }
        }

        var symbol: String {
            switch self {
            case .success: return "checkmark.circle.fill"
            case .info: return "info.circle.fill"
            case .error: return "exclamationmark.circle.fill"
            }
        }
    }

    let id: UUID
    let message: String
    let tone: Tone
    let detail: String?

    init(message: String, tone: Tone = .info, detail: String? = nil) {
        self.id = UUID()
        self.message = message
        self.tone = tone
        self.detail = detail
    }

    static func success(_ message: String) -> RiffetToast { RiffetToast(message: message, tone: .success) }
    static func info(_ message: String) -> RiffetToast { RiffetToast(message: message, tone: .info) }
    static func error(_ message: String) -> RiffetToast { RiffetToast(message: message, tone: .error) }
}

/// The drawn toast card: `PopoverSurface`'s fill, hairline and `.pop` shadow (AnchoredPopup.swift),
/// a role font and a status glyph. Used directly by the design-spec page and driven by
/// `.riffetToast(_:)`.
struct RiffetToastView: View {
    let toast: RiffetToast
    var onClose: (() -> Void)?
    var onDetails: (() -> Void)?

    @Environment(\.palette) private var palette

    /// A long server message wraps rather than running past the sheet.
    static let maxWidth: CGFloat = 360

    var body: some View {
        HStack(spacing: Space.sm) {
            Image(icon: toast.tone.symbol)
                .font(RiffetFont.label)
                .foregroundStyle(iconColor)
                .accessibilityHidden(true)
            CappedWidth(maxWidth: Self.maxWidth) {
                Text(toast.message)
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let onDetails {
                Button("查看详情", action: onDetails).buttonStyle(ChipButtonStyle())
            }
            if let onClose {
                Button(action: onClose) {
                    Image(icon: "xmark")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .padding(Space.xs)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .tip("关闭")
                .accessibilityLabel("关闭")
            }
        }
        .padding(.leading, Space.md)
        .padding(.trailing, Space.sm)
        .padding(.vertical, Space.sm)
        .floatingSurface(cornerRadius: Radius.menu)
    }

    private var iconColor: Color {
        switch toast.tone {
        case .success: palette.success
        case .info: palette.fg3
        case .error: palette.danger
        }
    }
}

/// Limits a single child's proposed width to `maxWidth` while hugging narrower content.
private struct CappedWidth: Layout {
    let maxWidth: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let cap = min(proposal.width ?? maxWidth, maxWidth)
        return child.sizeThatFits(ProposedViewSize(width: cap, height: proposal.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

extension View {
    /// Presents a transient `RiffetToast` over this view. The lifetime follows the tone, and
    /// hovering the card pauses the countdown; VoiceOver is told the message on arrival.
    ///
    /// Bind an optional toast: assigning a new value shows it (and restarts the timer), setting it
    /// to `nil` dismisses it.
    func riffetToast(
        _ toast: Binding<RiffetToast?>,
        alignment: Alignment = .bottom,
        inset: CGFloat = Space.xl
    ) -> some View {
        modifier(RiffetToastModifier(toast: toast, alignment: alignment, inset: inset))
    }
}

private struct RiffetToastModifier: ViewModifier {
    @Binding var toast: RiffetToast?
    let alignment: Alignment
    let inset: CGFloat

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.covered) private var covered
    @State private var hovering = false
    @State private var detail: String?
    @State private var timing: FeedbackTiming?
    @State private var dismissTask: Task<Void, Never>?

    private var reading: Bool { detail == nil && !hovering && !covered && scenePhase == .active }

    func body(content: Content) -> some View {
        content
            .overlay(alignment: alignment) {
                if let toast {
                    RiffetToastView(toast: toast, onClose: { dismiss(toast.id) }, onDetails: toast.detail.map { text in
                        { detail = text }
                    })
                        .padding(.horizontal, Space.lg)
                        .padding(alignment.vertical == .top ? .top : .bottom, inset)
                        .onHover { over in
                            if self.toast?.id == toast.id { hovering = over }
                        }
                        .onAppear {
                            guard self.toast?.id == toast.id else { return }
                            announce(toast.message)
                            timing = FeedbackTiming(minimumVisibleMillis: toast.tone.duration * 1000)
                            refresh()
                        }
                        .id(toast.id)
                        .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: alignment.vertical == .top ? -Space.md : Space.md)))
                }
            }
            .animation(reduceMotion ? nil : Motion.standard, value: toast?.id)
            .onChange(of: reading) { _, _ in refresh() }
            .noticeSheet("错误详情", message: $detail)
            .onChange(of: toast?.id) { _, _ in
                hovering = false
                if toast == nil { detail = nil }
            }
            .onDisappear { cancel() }
    }

    private func refresh() {
        dismissTask?.cancel()
        guard let id = toast?.id, let timing else { return }
        let remaining = timing.update(nowMillis: ProcessInfo.processInfo.systemUptime * 1000, visible: reading)
        guard reading else { return }
        dismissTask = Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(remaining)) } catch { return }
            guard !Task.isCancelled else { return }
            dismiss(id)
        }
    }

    private func cancel() {
        dismissTask?.cancel()
        dismissTask = nil
        timing = nil
    }

    private func dismiss(_ id: UUID) {
        guard toast?.id == id else { return }
        cancel()
        toast = nil
    }

    private func announce(_ message: String) {
        guard NSWorkspace.shared.isVoiceOverEnabled else { return }
        NSAccessibility.post(
            element: NSApplication.shared,
            notification: .announcementRequested,
            userInfo: [NSAccessibility.NotificationUserInfoKey.announcement: message]
        )
    }
}
