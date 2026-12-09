import SwiftUI
import UserNotifications
import RiffetKit

struct NotificationSettingsView: View {
    let workbench: Workbench?
    @Environment(\.palette) private var palette
    @State private var error: String?
    private var authorization: UNAuthorizationStatus { RiffetNotifications.shared.authorization }
    var body: some View {
        RiffetForm {
            Section {
                Toggle(isOn: Binding(
                    get: { [.authorized, .provisional, .ephemeral].contains(authorization) },
                    set: { on in
                        if on && authorization == .notDetermined {
                            Task { do { _ = try await RiffetNotifications.shared.requestAuthorization() } catch { self.error = error.riffetMessage } }
                        } else {
                            Task { await RiffetNotifications.shared.openSettings() }
                        }
                    }
                )) {
                    SettingsRowLabel(title: String(localized: "任务提醒", bundle: .riffet), symbol: "bell")
                }.tint(palette.primary)
            } footer: { Text(pushStatus) }
            // The way out to the system's page is its own group: a card holds one kind of row (mobile.md §2.4).
            if authorization == .denied {
                Section {
                    RiffetActionRow(verbatim: String(localized: "去系统设置", bundle: .riffet)) {
                        Task { await RiffetNotifications.shared.openSettings() }
                    }
                } footer: { Text(String(localized: "系统通知已关闭", bundle: .riffet)) }
            }
            RiffetNotice.section(.error, error ?? workbench?.notificationError)
        }
        .navigationTitle(String(localized: "通知", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .task {
            await RiffetNotifications.shared.refreshAuthorization()
            RiffetPush.shared.report(force: true)
        }
        .onDisappear { error = nil; if let shown = workbench?.notificationError { workbench?.consumeNotificationError(shown) } }
    }
}

extension NotificationSettingsView {
    /// This server's answer about reaching the phone in the background; a server without push says nothing.
    private var pushStatus: String {
        guard let baseURL = workbench?.baseURL, let push = RiffetPush.shared.route(for: baseURL) else {
            return String(localized: "App 被挂起后不再收到提醒。", bundle: .riffet)
        }
        if push.route == "direct" { return String(localized: "后台推送：可用", bundle: .riffet) }
        let reason: String? = switch push.reason {
        case "no_key": String(localized: "服务器未配置推送密钥", bundle: .riffet)
        case "no_token": String(localized: "未允许通知", bundle: .riffet)
        // The server's own wording of a failed send is not the reader's language: it says unavailable, no more.
        default: nil
        }
        guard let reason, !reason.isEmpty else { return String(localized: "后台推送：不可用", bundle: .riffet) }
        return String(localized: "后台推送：不可用（\(reason)）", bundle: .riffet)
    }
}

/// Server-wide file access and the editor the server opens files with.
struct FilesSettingsView: View {
    let workbench: Workbench
    @Environment(\.palette) private var palette
    @State private var saving = false
    @State private var editingEditor = false
    @State private var error: String?
    private var savedEditor: String { workbench.settings?.editorCommand ?? "" }
    var body: some View {
        RiffetForm {
            Section {
                Toggle("允许预览项目外的文件", isOn: Binding(
                    get: { workbench.settings?.allowOutsideRead?.boolValue != false },
                    set: { value in Task { error = await save(managementSettingsPatch(allowOutsideRead: value)) } }
                )).tint(palette.primary).disabled(saving)
            } header: { RiffetSectionTitle(String(localized: "文件访问", bundle: .riffet)) } footer: { Text(String(localized: "只读；文件树和搜索仍限项目内", bundle: .riffet)) }

            // One value, edited on its own page (mobile.md §2.3), not a field inside the card.
            Section {
                Button { editingEditor = true } label: {
                    SettingsRowLabel(title: String(localized: "编辑器命令", bundle: .riffet),
                                     value: savedEditor.isEmpty ? String(localized: "未设置", bundle: .riffet) : savedEditor)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
            }

            RiffetNotice.section(.error, error)
        }
        .navigationTitle(String(localized: "文件与编辑器", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $editingEditor) {
            EditorCommandPage(saved: savedEditor) { await save(managementSettingsPatch(editorCommand: $0)) }
        }
    }
    /// The reason it failed, or nil once saved.
    private func save(_ patch: AppSettingsUpdate) async -> String? {
        guard !saving, let api = workbench.api else { return nil }
        saving = true
        defer { saving = false }
        do {
            let saved = try await api.updateSettings(body: patch)
            workbench.store.applySavedSettings(settings: saved)
            return nil
        } catch { return error.riffetMessage }
    }
}

/// 编辑器命令 as an edit page: the one field, its note under it, save in the bar; leaving with a change asks first.
private struct EditorCommandPage: View {
    let saved: String
    /// The reason it failed, or nil once saved.
    let save: (String) async -> String?
    @State private var draft: String
    @State private var error: String?

    init(saved: String, save: @escaping (String) async -> String?) {
        self.saved = saved
        self.save = save
        _draft = State(initialValue: saved)
    }

    private var value: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        RiffetEditPage(title: String(localized: "编辑器命令", bundle: .riffet), dirty: value != saved.trimmingCharacters(in: .whitespacesAndNewlines),
                       save: { error = await save(value); return error == nil }) {
            Section {
                RiffetField(prompt: "cursor", text: $draft, mono: true)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            } footer: { Text("在服务器电脑上打开文件时使用。") }
            RiffetNotice.section(.error, error)
        }
    }
}

struct InteractionSettingsView: View {
    let workbench: Workbench?
    @Environment(\.palette) private var palette
    @AppStorage("riffet.ios.biometricApprovals") private var biometric = false
    @State private var savingInput = false
    @State private var error: String?
    private var runningBehavior: String { workbench?.settings?.composerRunningBehavior == "steer" ? "steer" : "queue" }
    var body: some View {
        RiffetForm {
            if workbench != nil {
                Section {
                    Picker(String(localized: "运行中发送的消息", bundle: .riffet), selection: Binding(
                        get: { runningBehavior }, set: { value in Task { await saveRunningBehavior(value) } }
                    )) {
                        Text("排队").tag("queue")
                        Text("补充到当前任务").tag("steer")
                    }
                    .pickerStyle(.menu).tint(palette.fg3)
                    .disabled(savingInput)
                    .accessibilityIdentifier("composerRunningBehavior")
                } footer: { Text(String(localized: "保存在服务器", bundle: .riffet)) }
            }
            Section {
                Toggle(isOn: Binding(get: { biometric }, set: { enabled in
                    if !enabled { biometric = false; return }
                    Task {
                        do {
                            let allowed = try await AppModel.shared.host.authenticate(reason: String(localized: "开启操作确认前的身份验证", bundle: .riffet))
                            biometric = allowed.boolValue
                            if !biometric { error = String(localized: "没有完成身份验证，设置未开启", bundle: .riffet) }
                        } catch { self.error = error.riffetMessage }
                    }
                })) {
                    SettingsRowLabel(title: String(localized: "确认操作前验证本人", bundle: .riffet), symbol: "faceid")
                }.tint(palette.primary)
            }
            RiffetNotice.section(.error, error)
        }
        .navigationTitle(String(localized: "交互与输入", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
    }

    private func saveRunningBehavior(_ value: String) async {
        guard !savingInput, let workbench, let api = workbench.api else { return }
        guard value != (workbench.settings?.composerRunningBehavior == "steer" ? "steer" : "queue") else { return }
        savingInput = true
        defer { savingInput = false }
        do {
            let saved = try await api.updateSettings(body: managementSettingsPatch(composerRunningBehavior: value))
            workbench.store.applySavedSettings(settings: saved)
            error = nil
        } catch { self.error = error.riffetMessage }
    }
}

struct AboutSettingsView: View {
    let version: String
    @Environment(\.palette) private var palette
    private static let repositoryURL = URL(string: "https://github.com/riffable/riffet")!

    var body: some View {
        RiffetForm {
            Section {
                SettingsRowLabel(title: String(localized: "版本", bundle: .riffet), value: version)
            }
            Section {
                Link(destination: Self.repositoryURL) {
                    HStack(spacing: RiffetMetrics.floatingGap) {
                        SettingsRowLabel(title: "GitHub", value: "riffable/riffet")
                        Image(systemName: "arrow.up.right")
                            .riffetFont(.label)
                            .foregroundStyle(palette.fg4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .navigationTitle(String(localized: "关于 Riffet", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
    }
}
