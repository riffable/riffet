import AppKit
import Observation
import SwiftUI
import RiffetKit

/// Observable bridge for the interaction card hosted at the tail of `TranscriptController`'s table.
/// Mutating properties updates SwiftUI incrementally without replacing `rootView`, preserving focus,
/// text fields, and modal detail sheets across revision updates and column resizes.
@MainActor
@Observable
final class HostedInteractionModel {
    var interaction: NativeInteraction?
    var workbench: Workbench?
    var sessionId: String?
    var projectId: String = ""
    var openTerminal: (() -> Void)?
    var covered = false
    var columnWidth: CGFloat = 0
    var focusRequest = 0
    @ObservationIgnored var onHeightChange: ((CGFloat) -> Void)?
}

struct HostedInteractionCard: View {
    @Bindable var model: HostedInteractionModel
    @State private var theme = ThemeStore.shared

    var body: some View {
        Group {
            if let interaction = model.interaction, let workbench = model.workbench {
                InteractionCardView(
                    workbench: workbench,
                    interaction: interaction,
                    openTerminal: model.openTerminal,
                    sessionID: model.sessionId,
                    focusRequest: model.focusRequest
                )
                .id(interaction.id)
                .frame(width: model.columnWidth > 0 ? model.columnWidth : nil, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                    if height > 0.5 { model.onHeightChange?(height) }
                }
            }
        }
        .environment(\.palette, theme.palette)
        .tint(theme.palette.accent)
        .disclosureGroupStyle(.riffet)
        .environment(\.workbenchScope, model.workbench)
        .environment(\.conversationProjectId, model.projectId)
        .environment(\.covered, model.covered)
    }
}

/// AppKit table cell hosting `InteractionCardView` aligned with the reading column in the transcript tail.
@MainActor
final class TranscriptInteractionCell: FlippedView {
    static let topGap: CGFloat = Space.md

    let hostingController: NSHostingController<HostedInteractionCard>
    private var columnInset: CGFloat = 0
    private var columnWidth: CGFloat = 0

    init(model: HostedInteractionModel) {
        let controller = NSHostingController(rootView: HostedInteractionCard(model: model))
        controller.sizingOptions = []
        self.hostingController = controller
        super.init(frame: .zero)
        wantsLayer = true
        addSubview(controller.view)
    }

    required init?(coder: NSCoder) { fatalError() }

    func setLayout(inset: CGFloat, columnWidth: CGFloat) {
        let changed = abs(columnInset - inset) > 0.5 || abs(self.columnWidth - columnWidth) > 0.5
        columnInset = inset
        self.columnWidth = columnWidth
        if changed {
            needsLayout = true
            layoutSubtreeIfNeeded()
        }
    }

    override func layout() {
        super.layout()
        let width = columnWidth > 0 ? columnWidth : max(0, bounds.width - columnInset * 2)
        hostingController.view.frame = NSRect(
            x: columnInset,
            y: Self.topGap,
            width: width,
            height: max(1, bounds.height - Self.topGap)
        )
    }

    func measureHeight(for width: CGFloat) -> CGFloat {
        guard width > 0 else { return Self.topGap + 120 }
        let measured = hostingController.sizeThatFits(in: CGSize(width: width, height: 2400)).height
        return Self.topGap + max(44, ceil(measured))
    }
}
