import SwiftUI

/// The Web-only settings rows that replaced the frozen native panes retired in Pack M1
/// (mac-scope §3.5: Agent / 模型提供商 / 项目配置 / 机器人). The one catalog feeds both the
/// settings sidebar and the command palette, and de-duplicates against `WebSettingsRow.all` so a
/// section added there later is not listed twice.
extension WebSettingsRow {
    @MainActor static var packM1: [WebSettingsRow] {
        [
            WebSettingsRow(section: "backends", title: String(localized: "Agent"), symbol: "sparkles", group: .models),
            WebSettingsRow(section: "providers", title: String(localized: "模型提供商"), symbol: "network", group: .models),
            WebSettingsRow(section: "projects", title: String(localized: "项目配置"), symbol: "folder", group: .models),
            WebSettingsRow(section: "channels", title: String(localized: "机器人"), symbol: "paperplane", group: .features),
        ]
    }

    /// Every Web settings row the Mac exposes: the original Web-only rows plus the Pack M1
    /// retirements, keyed by the Web section id.
    @MainActor static var macCatalog: [WebSettingsRow] {
        var seen = Set<String>()
        return (all + packM1).filter { seen.insert($0.section).inserted }
    }
}
