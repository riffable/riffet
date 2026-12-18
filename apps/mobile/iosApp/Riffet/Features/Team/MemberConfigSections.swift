import SwiftUI
import RiffetKit

/// 成员编辑页的「权限」分组：四个能力开关，调度在打开 orchestrate 后出现（web MemberConfigDialog 同序）。
struct MemberConfigCapabilitiesSection: View {
    let projectScope: Bool
    @Binding var capabilities: AgentMemberCapabilities
    @Binding var dispatch: String

    var body: some View {
        Section {
            if projectScope {
                MemberConfigSwitchRow(title: String(localized: "读写代码目录", bundle: .riffet),
                                      isOn: capabilities.workspace) { set(.workspace, $0) }
            }
            MemberConfigSwitchRow(title: String(localized: "调度", bundle: .riffet),
                                  detail: String(localized: "派任务给成员和 Agent 并跟进", bundle: .riffet),
                                  isOn: capabilities.orchestrate) { set(.orchestrate, $0) }
            if capabilities.orchestrate {
                RiffetPickerRow(title: String(localized: "开始任务前", bundle: .riffet), options: [
                    .init(id: "edits", title: String(localized: "改代码的先问我", bundle: .riffet)),
                    .init(id: "all", title: String(localized: "都先问我", bundle: .riffet)),
                ], selection: $dispatch)
            }
            MemberConfigSwitchRow(title: String(localized: "后台委托", bundle: .riffet),
                                  detail: String(localized: "创建定时或事件驱动的后台值守", bundle: .riffet),
                                  isOn: capabilities.delegations) { set(.delegations, $0) }
            MemberConfigSwitchRow(title: String(localized: "工作台管理", bundle: .riffet),
                                  detail: String(localized: "读取状态与修改外观设置", bundle: .riffet),
                                  isOn: capabilities.workbenchAdmin) { set(.workbenchAdmin, $0) }
        } header: {
            RiffetSectionTitle(String(localized: "权限", bundle: .riffet))
        }
    }

    private enum Capability { case workspace, orchestrate, delegations, workbenchAdmin }

    private func set(_ key: Capability, _ on: Bool) {
        let current = capabilities
        capabilities = AgentMemberCapabilities(
            workspace: key == .workspace ? on : current.workspace,
            orchestrate: key == .orchestrate ? on : current.orchestrate,
            delegations: key == .delegations ? on : current.delegations,
            workbenchAdmin: key == .workbenchAdmin ? on : current.workbenchAdmin
        )
    }
}

/// 带一行说明的开关；说明只写开关本身推不出的作用。
struct MemberConfigSwitchRow: View {
    let title: String
    var detail: String? = nil
    let isOn: Bool
    let onChange: (Bool) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Toggle(isOn: Binding(get: { isOn }, set: onChange)) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).riffetFont(.body).foregroundStyle(palette.fg)
                if let detail, !detail.isEmpty {
                    Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3)
                }
            }
        }
        .tint(palette.primary)
    }
}
