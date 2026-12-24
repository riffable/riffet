import SwiftUI
import RiffetKit

/// Keep the provider contract that was in force when the meter or slash command opened.
struct CompactThreshold: Identifiable {
    let id = UUID()
    let session: Session
    let name: String
    let minimum: Int32

    init?(session: Session, catalog: NativeSlashCatalog?) {
        guard let item = SlashRulesKt.autoCompactCommand(catalog: catalog), let rule = item.autoCompact else { return nil }
        self.session = session
        name = item.name
        minimum = rule.minTokens
    }

    func matches(_ current: Session) -> Bool {
        session.id == current.id && session.nativeSessionId == current.nativeSessionId &&
        session.agentID == current.agentID && session.backendProfileId == current.backendProfileId &&
        session.configRevision == current.configRevision && session.model == current.model && current.archivedAt == nil
    }
}

struct CompactThresholdSheet: View {
    let workbench: Workbench
    let target: CompactThreshold
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var input = ""
    @State private var error: String?
    @State private var saving = false

    private var value: String? { SlashRulesKt.parseAutoCompactValue(text: input, minTokens: target.minimum) }

    var body: some View {
        SheetScaffold(Text("自动压缩阈值"), width: .confirm,
            primary: SheetAction("应用", isEnabled: value != nil && !saving) {
                guard let value, !saving else { return }
                saving = true
                Task { await submit(value) }
            }, busy: saving, autoFocus: true) {
                VStack(alignment: .leading, spacing: Space.sm) {
                    TextField("900k", text: $input)
                        .textFieldStyle(RiffetFieldStyle())
                        .disabled(saving)
                        .onChange(of: input) { error = nil }
                    Text("最低 \(target.minimum) tokens，auto 恢复默认值")
                        .font(RiffetFont.caption)
                        .foregroundStyle(input.isEmpty || value != nil ? palette.fg3 : palette.danger)
                    if let error { NoticeBar(tone: .danger, symbol: "exclamationmark.circle", text: error) {} }
                }
            }
    }

    private func submit(_ value: String) async {
        defer { saving = false }
        error = nil
        do {
            let listing = try await workbench.store.slashCatalog(session: target.session)
            guard let current = workbench.selected, target.matches(current),
                  workbench.isObjectServerAvailable(current.id),
                  let command = CompactThreshold(session: current, catalog: listing),
                  command.minimum == target.minimum, command.name == target.name else {
                error = String(localized: "会话或模型已变更，请重新设置")
                return
            }
            let sent = try await workbench.store.send(text: "/\(command.name) \(value)", attachments: [], context: [], interrupt: false, onStored: nil)
            if sent.boolValue { dismiss() }
            else { error = workbench.sendState.error ?? String(localized: "未能应用自动压缩阈值") }
        } catch { self.error = error.riffetMessage }
    }
}
