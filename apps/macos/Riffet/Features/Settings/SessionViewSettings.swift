import SwiftUI
import RiffetKit

/// 会话: which optional parts of the conversation the Mac shows, stored on the server.
/// A pinned live preview above the scrolling switches updates immediately as each toggle moves.
struct SessionViewSettings: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var busy = false
    @State private var pending: [String: Bool] = [:]
    @State private var pendingSendLater: Bool?
    @State private var error: String?

    var body: some View {
        if let workbench = model.workbench {
            VStack(spacing: 0) {
                previewStrip(workbench)
                PanelRule()
                form(workbench)
            }
        } else {
            NeedsServerView()
        }
    }

    private func shows(_ workbench: Workbench, _ id: String) -> Bool {
        if let draft = pending[id] { return draft }
        return workbench.settings?.sessionViewShows(id) ?? AppSettings.sessionViewDefault(id)
    }

    private func sendLaterShown(_ workbench: Workbench) -> Bool {
        pendingSendLater ?? (workbench.settings?.composerSendLater?.boolValue == true)
    }

    private func previewStrip(_ workbench: Workbench) -> some View {
        let modelTags: [String] = [
            shows(workbench, "composerEffort") ? "High" : nil,
            shows(workbench, "composerFast") ? "Fast" : nil,
            shows(workbench, "composerMax") ? "MAX" : nil,
            shows(workbench, "composerContextWindow") ? "1M" : nil,
        ].compactMap { $0 }

        return VStack(alignment: .leading, spacing: Space.xs) {
            Text("实时预览")
                .font(RiffetFont.text(RiffetTextSize.sm, weight: .medium))
                .foregroundStyle(palette.fg)

            VStack(alignment: .leading, spacing: Space.md) {
                // Sample assistant answer and its footer.
                VStack(alignment: .leading, spacing: Space.xs) {
                    Text("焦点在弹窗关闭后回到了页面顶部。已改为回到打开弹窗的按钮，并补上 Esc 的处理。")
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(spacing: Space.md) {
                        Image(icon: "ellipsis")
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                        if shows(workbench, "footerTime") {
                            Text(verbatim: "14:22")
                                .font(RiffetFont.footnote.monospacedDigit())
                                .foregroundStyle(palette.fg3)
                        }
                        if shows(workbench, "footerModel") {
                            Text(verbatim: "Opus 5.5")
                                .font(RiffetFont.footnote)
                                .foregroundStyle(palette.fg3)
                        }
                        if shows(workbench, "footerTokens") {
                            Text(verbatim: "↓ 2.3k tokens")
                                .font(RiffetFont.footnote.monospacedDigit())
                                .foregroundStyle(palette.fg3)
                        }
                        if shows(workbench, "footerRate") {
                            Text(verbatim: "56 tok/s")
                                .font(RiffetFont.footnote.monospacedDigit())
                                .foregroundStyle(palette.fg3)
                        }
                        Spacer(minLength: 0)
                    }
                }

                // Sample working line.
                HStack(spacing: Space.sm) {
                    Circle()
                        .fill(palette.mark)
                        .frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                    Text("正在处理")
                        .font(RiffetFont.barTitle)
                        .foregroundStyle(palette.fg2)
                    if shows(workbench, "workingElapsed") {
                        Text(verbatim: "1m 47s")
                            .font(RiffetFont.caption.monospacedDigit())
                            .foregroundStyle(palette.fg3)
                    }
                    if shows(workbench, "workingTokens") {
                        Text(verbatim: "↓ 23.6k tokens")
                            .font(RiffetFont.caption.monospacedDigit())
                            .foregroundStyle(palette.fg3)
                    }
                    if shows(workbench, "workingRate") {
                        Text(verbatim: "42 tok/s")
                            .font(RiffetFont.caption.monospacedDigit())
                            .foregroundStyle(palette.fg3)
                    }
                    Spacer(minLength: 0)
                }

                // Sample composer strip.
                VStack(alignment: .leading, spacing: Space.sm) {
                    HStack(alignment: .top, spacing: Space.sm) {
                        Text("按 Esc 关闭时也回到这个按钮吗")
                            .font(RiffetFont.label)
                            .foregroundStyle(palette.fg2)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        if shows(workbench, "composerFullscreen") {
                            Image(icon: "arrow.up.left.and.arrow.down.right")
                                .font(RiffetFont.caption)
                                .foregroundStyle(palette.fg3)
                        }
                    }

                    HStack(spacing: Space.sm) {
                        Image(icon: "plus")
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                        if shows(workbench, "composerPermission") {
                            HStack(spacing: Space.xs) {
                                Image(icon: "shield")
                                    .font(RiffetFont.footnote)
                                Text("自动批准")
                                    .font(RiffetFont.caption)
                            }
                            .foregroundStyle(palette.fg2)
                        }
                        Spacer(minLength: Space.sm)
                        if shows(workbench, "composerContext") {
                            Text(verbatim: "46%")
                                .font(RiffetFont.footnote.monospacedDigit())
                                .foregroundStyle(palette.fg3)
                        }
                        HStack(spacing: Space.xs) {
                            Text(verbatim: "Opus 5.5")
                                .font(RiffetFont.caption)
                                .foregroundStyle(palette.fg2)
                            ForEach(modelTags, id: \.self) { tag in
                                Text(verbatim: tag)
                                    .font(RiffetFont.footnote)
                                    .foregroundStyle(palette.fg3)
                            }
                            Image(icon: "chevron.down")
                                .font(RiffetFont.footnote)
                                .foregroundStyle(palette.fg4)
                        }
                        if sendLaterShown(workbench) {
                            Image(icon: "clock")
                                .font(RiffetFont.caption)
                                .foregroundStyle(palette.fg3)
                        }
                        Image(icon: "arrow.up")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.primaryFg)
                            .frame(width: Space.xl, height: Space.xl)
                            .background(palette.primary, in: Circle())
                    }
                }
                .padding(Space.md)
                .background(palette.bg, in: RoundedRectangle(cornerRadius: Radius.container, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                        .strokeBorder(palette.lineSoft, lineWidth: 1)
                )
            }
            .padding(Space.md)
            .background(palette.bgElevated, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Radius.card, style: .continuous)
                    .strokeBorder(palette.lineSoft, lineWidth: 1)
            )
            .animation(reduceMotion ? nil : Motion.fast, value: previewStateKey(workbench))
        }
        .frame(maxWidth: RiffetFormStyle.column, alignment: .leading)
        .padding(.horizontal, Space.xl)
        .padding(.top, Space.xs)
        .padding(.bottom, Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityHidden(true)
    }

    private func previewStateKey(_ workbench: Workbench) -> String {
        let ids = [
            "workingElapsed", "workingTokens", "workingRate",
            "footerTime", "footerModel", "footerTokens", "footerRate",
            "composerPermission", "composerContext", "composerFullscreen",
            "composerEffort", "composerFast", "composerMax", "composerContextWindow",
        ]
        return ids.map { shows(workbench, $0) ? "1" : "0" }.joined() + (sendLaterShown(workbench) ? "1" : "0")
    }

    private func form(_ workbench: Workbench) -> some View {
        Form {
            SettingsBlock("处理中") {
                toggle("计时", id: "workingElapsed", workbench)
                toggle("输出 token 数", id: "workingTokens", workbench)
                toggle("输出速度", id: "workingRate", workbench)
            }

            SettingsBlock("回复脚注") {
                toggle("时间", id: "footerTime", workbench)
                toggle("模型名", id: "footerModel", workbench)
                toggle("输出 token 数", id: "footerTokens", workbench)
                toggle("输出速度", id: "footerRate", workbench)
            }

            SettingsBlock("输入框") {
                SettingsRow("稍后发送") {
                    Toggle("稍后发送", isOn: sendLaterBinding(workbench, current: sendLaterShown(workbench)))
                        .labelsHidden()
                        .toggleStyle(.riffetSwitch)
                        .disabled(busy)
                }
                toggle("权限模式", id: "composerPermission", workbench)
                toggle("上下文用量", id: "composerContext", workbench)
                toggle("全屏编辑", id: "composerFullscreen", workbench)
            }

            SettingsBlock("模型按钮") {
                toggle("推理强度", id: "composerEffort", workbench)
                toggle("Fast", id: "composerFast", workbench)
                toggle("MAX", id: "composerMax", workbench)
                toggle("上下文窗口", id: "composerContextWindow", workbench)
                SettingsErrorText(message: error)
            }

            SettingsScopeFooter()
        }
        .riffetForm()
    }

    private func toggle(_ title: LocalizedStringResource, id: String, _ workbench: Workbench) -> some View {
        SettingsRow(title) {
            Toggle(String(localized: title), isOn: shownBinding(workbench, id: id))
                .labelsHidden()
                .toggleStyle(.riffetSwitch)
                .disabled(busy)
        }
    }

    /// On means shown. Only the changed element is sent; the server merges per key.
    private func shownBinding(_ workbench: Workbench, id: String) -> Binding<Bool> {
        let current = shows(workbench, id)
        return Binding(
            get: { current },
            set: { shown in
                guard shown != current else { return }
                pending[id] = shown
                Task { await save(workbench, SettingsPatch.make(sessionView: [id: shown]), clearingId: id) }
            }
        )
    }

    private func sendLaterBinding(_ workbench: Workbench, current: Bool) -> Binding<Bool> {
        Binding(get: { current }, set: { next in
            guard next != current else { return }
            pendingSendLater = next
            Task { await save(workbench, SettingsPatch.make(composerSendLater: next), clearingSendLater: true) }
        })
    }

    private func save(_ workbench: Workbench, _ body: AppSettingsUpdate, clearingId: String? = nil, clearingSendLater: Bool = false) async {
        busy = true
        error = nil
        do { try await SettingsStore.save(workbench, body) } catch { self.error = error.riffetMessage }
        if let clearingId { pending.removeValue(forKey: clearingId) }
        if clearingSendLater { pendingSendLater = nil }
        busy = false
    }
}
