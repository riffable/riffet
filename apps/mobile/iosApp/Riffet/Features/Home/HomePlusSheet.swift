import SwiftUI

/// The new-session composer's `+` (mobile.md §9.13): what goes with the message (photos, files), then the other ways to
/// start in this project, the terminal entries the page no longer shows. Headed by the project they all act in. Each
/// entry acts first and the sheet then slides away; one that opens another sheet (a picker) runs once this one is gone.
/// Android's is `ui/home/HomePlusSheet.kt`.
struct HomePlusSheet: View {
    enum Pick { case photos, files, terminal, importTerminal }

    let title: String
    var uploading = false
    /// Which entries this page can offer: no project, no attachments or shell; a linked server, no import.
    let offered: Set<Pick>
    /// Where the shell runs, under 打开终端.
    let terminalServer: String?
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
                    if offered.contains(.terminal) || offered.contains(.importTerminal) {
                        card {
                            VStack(spacing: 0) {
                                if offered.contains(.terminal) {
                                    row(String(localized: "打开终端", bundle: .riffet), symbol: "terminal",
                                        detail: terminalServer.map { String(localized: "\($0) 上的 Shell", bundle: .riffet) }) { act(.terminal) }
                                }
                                if offered.contains(.importTerminal) {
                                    row(String(localized: "继续终端会话", bundle: .riffet), symbol: "clock.arrow.circlepath",
                                        detail: String(localized: "接过终端里正在运行的 Agent CLI", bundle: .riffet)) { act(.importTerminal) }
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

    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        return content()
            .frame(maxWidth: .infinity)
            .background(palette.paneCard, in: shape)
            .clipShape(shape)
            .padding(.horizontal, RiffetMetrics.pageInset)
    }

    private func row(_ title: String, symbol: String, detail: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: RiffetMetrics.groupGap) {
                SettingsIcon(symbol: symbol)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                    if let detail { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, RiffetMetrics.groupInset)
            .frame(maxWidth: .infinity, minHeight: RiffetMetrics.sessionRowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(RiffetRowPressStyle(radius: 0))
        .accessibilityElement(children: .combine)
    }
}
