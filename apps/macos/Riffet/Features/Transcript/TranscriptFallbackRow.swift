import AppKit
import RiffetKit

extension RowBuilder {
    /// A model downgrade/switch divider row in the transcript (`ModelFallbackRow` in `Activities.tsx`).
    mutating func modelFallbackRow(_ item: TimelineItemActivity, x: CGFloat, y: CGFloat, width: CGFloat) -> CGFloat {
        let activity = item.activity
        let fallback = activity.modelFallback
        let target = fallback.map { displayModelLabel($0.model) }.flatMap { $0.isEmpty ? nil : $0 } ?? activity.title
        let original = fallback?.originalModel.flatMap { $0.isEmpty ? nil : displayModelLabel($0) }
        let headline = original.map { String(localized: "模型已由 \($0) 降级为 \(target)") }
            ?? String(localized: "模型已切换为 \(target)")
        let detail = activity.detail?.trimmingCharacters(in: .whitespacesAndNewlines)
        let reason = fallback?.reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        let expandable = !(detail ?? "").isEmpty || activity.blobRef != nil || !(reason ?? "").isEmpty
        guard expandable else {
            let line = NSMutableAttributedString(attributedString: text.symbol("exclamationmark.triangle", size: RiffetTextSize.xs.size, color: style.color(\.warning)))
            line.append(text.plain("  " + headline, size: RiffetTextSize.sm.size, color: style.color(\.fg2)))
            let layout = TextLayout(line, width: width)
            fragments.append(Fragment(frame: CGRect(x: x, y: y + max(0, (style.row - layout.size.height) / 2), width: layout.size.width, height: layout.size.height), kind: .text(layout, selectable: true)))
            return max(style.row, layout.size.height + Space.xs)
        }
        let id = "activity:\(item.key)"
        let open = ui.isOpen(id)
        fragments.append(Fragment(frame: CGRect(x: x, y: y, width: width, height: style.row), kind: .disclosure(DisclosureSpec(
            icon: .symbol("exclamationmark.triangle", size: RiffetTextSize.xs.size, color: style.color(\.warning)),
            title: headline,
            titleFont: style.font(RiffetTextSize.sm.size),
            chevron: .hover(open: open),
            action: .toggle(id)
        ))))
        guard open else { return style.row }
        var cursor = y + style.row + Space.xs
        let full = activity.blobRef.flatMap { ui.activityText($0) }
        let body = full ?? (detail?.isEmpty == false ? detail : reason)
        if let body, !body.isEmpty {
            cursor += codeBlock(body, language: "output", prefix: nil, maxHeight: 320, syntax: nil, x: x + Space.xl, y: cursor, width: width - Space.xl) + Space.sm
        }
        if let ref = activity.blobRef, full == nil {
            let state = ui.activityTextState(ref)
            let button = ButtonSpec(title: state.failed ? String(localized: "读取失败，重试") : String(localized: "查看全文"), action: state.loading ? nil : .loadActivityText(blobRef: ref), loading: state.loading)
            let size = buttonSize(button)
            fragments.append(Fragment(frame: CGRect(x: x + Space.xl, y: cursor, width: size.width, height: size.height), kind: .button(button)))
            cursor += size.height + Space.sm
        }
        return cursor - y
    }
}
