import SwiftUI
import RiffetKit

/// 会话: which optional parts of the conversation the Mac shows, stored on the server. Only the
/// elements this client draws have a switch; the list on the server also holds the ones it does not.
struct SessionViewSettings: View {
    @Environment(AppModel.self) private var model
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        if let workbench = model.workbench {
            form(workbench)
        } else {
            NeedsServerView()
        }
    }

    private func form(_ workbench: Workbench) -> some View {
        Form {
            SettingsBlock("处理中") {
                toggle("计时", id: "workingElapsed", workbench)
                toggle("输出速度", id: "workingRate", workbench)
            }

            SettingsBlock("回复脚注") {
                toggle("时间", id: "footerTime", workbench)
                toggle("输出速度", id: "footerRate", workbench)
            }

            SettingsBlock("输入框") {
                SettingsRow("稍后发送") {
                    Toggle("稍后发送", isOn: sendLaterBinding(workbench, current: workbench.settings?.composerSendLater?.boolValue == true))
                        .labelsHidden()
                        .toggleStyle(.riffetSwitch)
                        .disabled(busy)
                }
                toggle("权限模式", id: "composerPermission", workbench)
                toggle("上下文用量", id: "composerContext", workbench)
                toggle("全屏编辑", id: "composerFullscreen", workbench)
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
        let current = workbench.settings?.sessionViewShows(id) ?? true
        return Binding(
            get: { current },
            set: { shown in
                guard shown != current else { return }
                Task { await save(workbench, SettingsPatch.make(sessionView: [id: shown])) }
            }
        )
    }

    private func sendLaterBinding(_ workbench: Workbench, current: Bool) -> Binding<Bool> {
        Binding(get: { current }, set: { next in
            guard next != current else { return }
            Task { await save(workbench, SettingsPatch.make(composerSendLater: next)) }
        })
    }

    private func save(_ workbench: Workbench, _ body: AppSettingsUpdate) async {
        busy = true
        error = nil
        do { try await SettingsStore.save(workbench, body) } catch { self.error = error.riffetMessage }
        busy = false
    }
}
