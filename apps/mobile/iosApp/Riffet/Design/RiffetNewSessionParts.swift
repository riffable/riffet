import SwiftUI

// Parts of the new-session page that the system has no control for (mobile.md §9.13): the composer's Agent chip and
// the project name under the mark, which steps down in size before it is cut short.

/// The new-session composer's chip: the Agent's mark, its name in the text colour, the model in the third ink and a
/// ⌄ (「[标志] Claude Code Opus 5.5 ⌄」). While the catalog loads the mark turns into a spinner, a warning when it
/// could not be read; the words never shift.
struct RiffetAgentChip: View {
    let agent: String
    let agentName: String
    let model: String
    var loading = false
    var failed = false
    let action: () -> Void
    @Environment(\.palette) private var palette
    @ScaledMetric(relativeTo: .subheadline) private var mark: CGFloat = 16

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Group {
                    if failed { Image(systemName: "exclamationmark.triangle").riffetFont(.caption, weight: .medium).foregroundStyle(palette.warning) }
                    else if loading { TurningArc(color: palette.fg3) }
                    else { AgentGlyph(agent: agent, size: mark, color: agentMarkColor(agent, palette)) }
                }
                .frame(width: mark + 2, height: mark + 2)
                (Text(agentName).foregroundStyle(palette.fg) + Text(verbatim: " ") + Text(model).foregroundStyle(palette.fg3).fontWeight(.regular))
                    .riffetFont(.label).lineLimit(1).truncationMode(.tail)
                Image(systemName: "chevron.down").riffetFont(.caption, weight: .medium).foregroundStyle(palette.fg3)
            }
            .padding(.horizontal, RiffetMetrics.terminalInset)
            .frame(minHeight: RiffetMetrics.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
    }
}

/// The type of the new-session page's centre: the project name at 28 / 34, 500, stepping down to the page title's 20
/// (mobile.md §1.1, the only place 28 is used), scaled with Dynamic Type like the text roles.
enum NewSessionType {
    static let title: CGFloat = 28
    static let titleLine: CGFloat = 34
    static let titleMin: CGFloat = 20
}

/// The project's name and, when it can be switched, a ⌄ that follows the last letter; the two are centred as one. A
/// name too long for the width steps down from `size` to `minSize` before it is cut short. The size is worked out
/// once per name and width, and the line keeps its height, so the keyboard's fold never measures it again.
struct NewSessionTitle: View {
    let title: String
    let chevron: Bool
    /// The width the line is offered (the caller's own proposal); the size is fitted to it.
    let width: CGFloat
    var size: CGFloat = NewSessionType.title
    var minSize: CGFloat = NewSessionType.title
    var lineHeight: CGFloat = NewSessionType.titleLine
    @Environment(\.palette) private var palette
    @ScaledMetric(relativeTo: .largeTitle) private var scale: CGFloat = 1
    @State private var fitted: CGFloat?

    var body: some View {
        let shown = (fitted ?? size) * scale
        HStack(spacing: 4) {
            Text(title)
                .font(RiffetSans.font(size: shown, weight: .medium))
                .foregroundStyle(palette.fg)
                .lineLimit(1).truncationMode(.tail)
            if chevron {
                Image(systemName: "chevron.down").riffetFont(.label, weight: .regular).foregroundStyle(palette.fg3)
                    .accessibilityHidden(true)
            }
        }
        .frame(height: lineHeight * scale)
        .onChange(of: FitKey(title: title, width: width, scale: scale), initial: true) { _, key in fit(key) }
    }

    private struct FitKey: Equatable { let title: String; let width: CGFloat; let scale: CGFloat }

    /// The largest whole size from `size` down to `minSize` at which the name and its ⌄ fit `width`.
    private func fit(_ key: FitKey) {
        guard minSize < size, key.width > 0 else { fitted = nil; return }
        let room = key.width - (chevron ? 4 + 17 * key.scale : 0)
        var step = size
        while step > minSize {
            let font = RiffetSans.uiFont(size: step * key.scale, weight: .medium)
            if (key.title as NSString).size(withAttributes: [.font: font]).width <= room { break }
            step -= 1
        }
        fitted = step
    }
}

extension EnvironmentValues {
    /// The height a card in the new-session page's dock may take before it scrolls: the page less the mark's room
    /// above it. Nil outside that page.
    @Entry var riffetDockRoom: CGFloat? = nil
}

/// Its content at its own height up to `cap`, then no taller: for a `ScrollView` in a dock, which sizes to what it
/// holds until the cap and scrolls past it.
struct RiffetCappedHeight: Layout {
    var cap: CGFloat?

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let ideal = child.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? ideal.width, height: min(ideal.height, cap ?? .infinity))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}
