import SwiftUI

/// Removeable attachment chip used by the new-task composer.
struct NewTaskChip<Content: View>: View {
    @Environment(\.palette) private var palette
    @ViewBuilder private let content: () -> Content
    private let remove: () -> Void

    init(@ViewBuilder content: @escaping () -> Content, remove: @escaping () -> Void) {
        self.content = content
        self.remove = remove
    }

    var body: some View {
        HStack(spacing: 0) {
            // design-rules: allow 沿用原 NewTaskView chip 的 10pt 内容缩进
            content().padding(.leading, 10)
            Button(action: remove) {
                Image(systemName: "xmark.circle.fill").foregroundStyle(palette.fg3)
                    .frame(minWidth: RiffetMetrics.hitTarget, minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
            }
            .accessibilityLabel("移除")
        }
        .riffetFont(.caption).foregroundStyle(palette.fg2)
        .frame(minHeight: RiffetMetrics.hitTarget)
        .background { Capsule().fill(palette.press).frame(height: RiffetMetrics.chipHeight - 4) }
    }
}

/// Full-width icon + title card for the memory/rules/abilities shortcuts.
struct NewTaskToolCard: View {
    @Environment(\.palette) private var palette
    let title: LocalizedStringKey
    let symbol: String

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        return HStack(spacing: 12) {
            SettingsIcon(symbol: symbol)
            Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, RiffetMetrics.groupInset).frame(maxWidth: .infinity, minHeight: RiffetMetrics.settingsRowHeight, alignment: .leading)
        .background(palette.bgSubtle, in: shape)
        .contentShape(shape)
    }
}

/// Projectless attachment chip that reports retry/remove back to the page owner.
struct NewTaskProjectlessFileChip: View {
    let file: ImportedAttachment
    let uploading: Bool
    let onRetry: () -> Void
    let onRemove: () -> Void

    var body: some View {
        ProjectlessFileChip(file: file, uploading: uploading, onRetry: onRetry, onRemove: onRemove)
    }
}

/// Memory / rules / abilities shortcut row above the assistant composer.
struct NewTaskAssistantCards: View {
    let onSelect: (AssistantPage) -> Void

    var body: some View {
        HStack(spacing: 10) {
            ForEach([AssistantPage.memory, .rules, .abilities]) { page in
                Button { onSelect(page) } label: {
                    NewTaskToolCard(title: LocalizedStringKey(page.title), symbol: page.symbol)
                }
            }
        }.buttonStyle(RiffetDimPressStyle())
    }
}
