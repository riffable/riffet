import SwiftUI
import UIKit
import RiffetKit

/// Canonical task-status lists and UIKit image cache shared by the session list and session details
/// (matching `WORK_ITEM_STATUSES` in `packages/contracts/src/work-items.ts` and Android `TaskStatusSheet.kt`).
extension TaskStatusIcon {
    static let primaryStatuses: [String] = ["todo", "doing", "review", "done"]
    static let secondaryStatuses: [String] = ["watching", "cancelled"]
    static let allStatuses: [String] = primaryStatuses + secondaryStatuses

    private static let imageCache: NSCache<NSString, UIImage> = CacheRegistry.cache("session.taskStatus", count: 48)

    @MainActor
    static func uiImage(
        status: String,
        cutoutColor: UIColor,
        palette: Palette,
        traits: UITraitCollection,
        size: CGFloat = 14
    ) -> UIImage {
        let style = traits.userInterfaceStyle.rawValue
        let scale = max(1, traits.displayScale)
        let resolvedCutout = cutoutColor.resolvedColor(with: traits)
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        resolvedCutout.getRed(&r, green: &g, blue: &b, alpha: &a)
        let cutoutKey = String(
            format: "%02x%02x%02x%02x",
            Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()), Int((a * 255).rounded())
        )
        let key = "\(status)|\(palette.id)|\(style)|\(Int(scale))|\(Int(size * 10))|\(cutoutKey)" as NSString
        if let hit = imageCache.object(forKey: key) { return hit }

        let tone: UIColor = switch status {
        case "doing": palette.uiColor(\.accent).resolvedColor(with: traits)
        case "watching": palette.uiColor(\.fg3).resolvedColor(with: traits)
        case "review": palette.uiColor(\.warning).resolvedColor(with: traits)
        case "done": palette.uiColor(\.success).resolvedColor(with: traits)
        default: palette.uiColor(\.fg4).resolvedColor(with: traits)
        }

        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format)
        let image = renderer.image { ctx in
            let cg = ctx.cgContext
            let unit = size / 14.0
            let center = CGPoint(x: size / 2, y: size / 2)

            if status != "done" {
                let ringRect = CGRect(x: center.x - 5.5 * unit, y: center.y - 5.5 * unit, width: 11 * unit, height: 11 * unit)
                cg.setStrokeColor(tone.cgColor)
                cg.setLineWidth(1.25 * unit)
                let solid = status == "doing" || status == "watching" || status == "review" || status == "cancelled"
                if !solid { cg.setLineDash(phase: 0, lengths: [1.4 * unit, 2.0 * unit]) }
                cg.strokeEllipse(in: ringRect)
                cg.setLineDash(phase: 0, lengths: [])
            }

            switch status {
            case "doing":
                cg.setFillColor(tone.cgColor)
                cg.move(to: center)
                cg.addArc(center: center, radius: 3.4 * unit, startAngle: -.pi / 2, endAngle: .pi / 2, clockwise: false)
                cg.closePath()
                cg.fillPath()
            case "watching":
                cg.setFillColor(tone.cgColor)
                let dot = CGRect(x: center.x - 2 * unit, y: center.y - 2 * unit, width: 4 * unit, height: 4 * unit)
                cg.fillEllipse(in: dot)
            case "review":
                cg.setFillColor(tone.cgColor)
                cg.move(to: center)
                cg.addArc(center: center, radius: 3.4 * unit, startAngle: -.pi / 2, endAngle: .pi, clockwise: false)
                cg.closePath()
                cg.fillPath()
            case "done":
                cg.setFillColor(tone.cgColor)
                let disc = CGRect(x: center.x - 6.1 * unit, y: center.y - 6.1 * unit, width: 12.2 * unit, height: 12.2 * unit)
                cg.fillEllipse(in: disc)
                cg.setStrokeColor(resolvedCutout.cgColor)
                cg.setLineWidth(1.3 * unit)
                cg.setLineCap(.round)
                cg.setLineJoin(.round)
                cg.move(to: CGPoint(x: 4.5 * unit, y: 7.2 * unit))
                cg.addLine(to: CGPoint(x: 6.2 * unit, y: 8.9 * unit))
                cg.addLine(to: CGPoint(x: 9.6 * unit, y: 5.4 * unit))
                cg.strokePath()
            case "cancelled":
                cg.setStrokeColor(tone.cgColor)
                cg.setLineWidth(1.25 * unit)
                cg.setLineCap(.round)
                cg.move(to: CGPoint(x: 4.6 * unit, y: 9.4 * unit))
                cg.addLine(to: CGPoint(x: 9.4 * unit, y: 4.6 * unit))
                cg.strokePath()
            default:
                break
            }
        }
        let original = image.withRenderingMode(.alwaysOriginal)
        imageCache.setObject(original, forKey: key)
        return original
    }
}

/// Picker sheet for changing a conversation's linked task status (`PATCH /api/work-items/:id`).
struct TaskStatusSheet: View {
    let task: WorkItemSummary
    let workbench: Workbench
    let serverID: String
    let onSelect: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            RiffetList(rowHeight: RiffetMetrics.hitTarget, inSheet: true) {
                Section {
                    ForEach(TaskStatusIcon.primaryStatuses, id: \.self) { row($0) }
                }
                Section {
                    ForEach(TaskStatusIcon.secondaryStatuses, id: \.self) { row($0) }
                }
                if let api = workbench.apiForServer(serverID) {
                    Section {
                        NavigationLink(String(localized: "任务交付", bundle: .riffet)) {
                            TaskDeliveryView(api: api, taskID: task.id, workbench: workbench)
                                .riffetTypeBoundary()
                        }
                    }
                }
            }
            .navigationTitle(String(localized: "任务状态", bundle: .riffet))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "取消", bundle: .riffet)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func row(_ status: String) -> some View {
        let selected = task.status == status
        return Button {
            dismiss()
            if !selected { onSelect(status) }
        } label: {
            HStack(spacing: RiffetMetrics.groupGap) {
                TaskStatusIcon(status: status, background: palette.groupedRow)
                    .frame(width: 16, height: 16)
                Text(TaskStatusIcon.label(status))
                    .riffetFont(.body)
                    .foregroundStyle(palette.fg)
                Spacer(minLength: RiffetMetrics.floatingGap)
                if selected {
                    Image(systemName: "checkmark")
                        .riffetFont(.label, weight: .semibold)
                        .foregroundStyle(palette.accent)
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
