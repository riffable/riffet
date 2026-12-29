import AppKit
import SwiftUI
import RiffetKit

/// 会话内查找: the field, the occurrence count and the steps through them, floating at the top
/// right of the transcript. The search itself is `SessionFind`; the transcript lands on each target.
struct FindBar: View {
    let workbench: Workbench
    @Environment(\.palette) private var palette
    @FocusState private var focused: Bool
    @State private var query = ""

    var body: some View {
        HStack(spacing: Space.xs + Space.xxs) {
            Image(icon: "magnifyingglass").font(RiffetFont.caption).foregroundStyle(palette.fg4)
                .accessibilityHidden(true)
            TextField("在会话中查找", text: $query)
                .textFieldStyle(.plain)
                .font(RiffetFont.label)
                .focused($focused)
                .frame(width: 150)
                .onSubmit { NSEvent.modifierFlags.contains(.shift) ? workbench.findPrevious() : workbench.findNext() }
                .onExitCommand { close() }
            Text(count(workbench.find))
                .font(RiffetFont.caption.monospacedDigit())
                .foregroundStyle(palette.fg3)
                .opacity(query.isEmpty ? 0 : 1)
            Button { workbench.findPrevious() } label: { Image(icon: "chevron.up") }
                .tip("上一个").accessibilityLabel("上一个")
                .disabled((workbench.find?.total ?? 0) == 0)
            Button { workbench.findNext() } label: { Image(icon: "chevron.down") }
                .tip("下一个").accessibilityLabel("下一个")
                .disabled((workbench.find?.total ?? 0) == 0)
            Button { close() } label: { Image(icon: "xmark") }
                .tip("关闭查找").accessibilityLabel("关闭查找")
        }
        .buttonStyle(IconButtonStyle(size: Space.xl))
        .padding(.leading, Space.sm)
        .padding(.trailing, Space.xs)
        .frame(height: 30)
        .background(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).fill(palette.bgElevated))
        .overlay(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).strokeBorder(palette.line))
        .elevation(.pop)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isSearchField)
        .accessibilityLabel("在会话中查找")
        .onChange(of: query) { _, text in workbench.setFind(query: text) }
        .onChange(of: workbench.findFocus, initial: true) { _, _ in
            focused = true
            DispatchQueue.main.async { NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil) }
        }
        .onAppear { query = workbench.find?.query ?? "" }
    }

    private func count(_ find: FindState?) -> String {
        guard let find else { return "0/0" }
        return "\(find.current >= 0 ? Int(find.current) + 1 : 0)/\(find.total)"
    }

    private func close() {
        focused = false
        workbench.closeFind()
    }
}
