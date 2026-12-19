import SwiftUI

/// The new-session composer's `+` (mobile.md §9.13): attachments, `@`/`/` triggers, 技能与工具, and
/// importing a running terminal CLI session. Headed by the project they all act in. Each entry acts
/// first and the sheet then slides away; one that opens another sheet (a picker) runs once this one
/// is gone. Android's is `ui/home/HomePlusSheet.kt`.
struct HomePlusSheet: View {
    enum Pick { case photos, files, cite, commandsSkills, tools, importTerminal }

    let title: String
    var uploading = false
    /// Label for the merged `@` reference entry (e.g. 引用文件或会话 / 引用会话 / 引用项目文件).
    var citeTitle: String = String(localized: "引用文件或会话", bundle: .riffet)
    /// Summary shown beside 技能与工具; nil omits the trailing value.
    var toolsSummary: String? = nil
    /// Which entries this page can offer: no project, no attachments; a linked server, no import.
    let offered: Set<Pick>
    let pick: (Pick) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: RiffetMetrics.groupGap * 2) {
                    if offered.contains(.photos) || offered.contains(.files) {
                        card {
                            RiffetPaneActionBar(actions: [
                                offered.contains(.photos) ? RiffetPaneAction(symbol: "photo", title: String(localized: "照片", bundle: .riffet), enabled: !uploading) { act(.photos) } : nil,
                                offered.contains(.files) ? RiffetPaneAction(symbol: "doc", title: String(localized: "文件", bundle: .riffet), enabled: !uploading) { act(.files) } : nil,
                            ].compactMap { $0 })
                        }
                    }
                    let triggers: [Pick] = [.cite, .commandsSkills].filter { offered.contains($0) }
                    if !triggers.isEmpty {
                        card {
                            VStack(spacing: 0) {
                                ForEach(Array(triggers.enumerated()), id: \.offset) { index, item in
                                    if index > 0 { divider }
                                    switch item {
                                    case .cite:
                                        row(citeTitle, symbol: "at", detail: nil, trailing: nil) { act(.cite) }
                                    case .commandsSkills:
                                        row(String(localized: "命令与技能", bundle: .riffet), symbol: "slash.circle", detail: nil, trailing: nil) { act(.commandsSkills) }
                                    default: EmptyView()
                                    }
                                }
                            }
                        }
                    }
                    if offered.contains(.tools) || offered.contains(.importTerminal) {
                        card {
                            VStack(spacing: 0) {
                                if offered.contains(.tools) {
                                    row(String(localized: "技能与工具", bundle: .riffet), symbol: "puzzlepiece.extension", detail: nil, trailing: toolsSummary) { act(.tools) }
                                }
                                if offered.contains(.tools) && offered.contains(.importTerminal) { divider }
                                if offered.contains(.importTerminal) {
                                    row(String(localized: "继续终端会话", bundle: .riffet), symbol: "clock.arrow.circlepath",
                                        detail: String(localized: "接过终端里正在运行的 Agent CLI", bundle: .riffet), trailing: nil) { act(.importTerminal) }
                                }
                            }
                        }
                    }
                }
                .padding(.top, RiffetMetrics.floatingGap)
                .padding(.bottom, RiffetMetrics.pageInset)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            // What the sheet puts round the content: its bar above, the home indicator's inset below (none on an iPad
            // form sheet or a phone without one).
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top + $0.safeAreaInsets.bottom } action: { chrome = $0 }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
        }
        // As tall as its content, on the system sheet's own material (no page colour), as every panel.
        .presentationDetents(typeSize.isAccessibilitySize || height <= 0 || chrome <= 0 ? [.large] : [.height(height + chrome), .large])
    }

    @State private var height: CGFloat = 0
    @State private var chrome: CGFloat = 0
    @Environment(\.dynamicTypeSize) private var typeSize

    private func act(_ picked: Pick) {
        pick(picked)
        dismiss()
    }

    private var divider: some View {
        Rectangle().fill(palette.line).frame(height: 0.5).padding(.leading, RiffetMetrics.groupInset + 36)
    }

    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        return content()
            .frame(maxWidth: .infinity)
            .background(palette.paneCard, in: shape)
            .clipShape(shape)
            .padding(.horizontal, RiffetMetrics.pageInset)
    }

    private func row(_ title: String, symbol: String, detail: String?, trailing: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: RiffetMetrics.groupGap) {
                SettingsIcon(symbol: symbol)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                    if let detail { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
                }
                Spacer(minLength: 0)
                if let trailing, !trailing.isEmpty {
                    Text(trailing).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            .padding(.horizontal, RiffetMetrics.groupInset)
            .frame(maxWidth: .infinity, minHeight: RiffetMetrics.sessionRowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetRowPressStyle(radius: 0))
        .accessibilityElement(children: .combine)
    }
}
