import SwiftUI
import RiffetKit

/// A deletion waiting for the reader's word: the conversation, what the server said it removes, and
/// how the confirmation is going.
@MainActor
@Observable
final class SessionDeletion: Identifiable {
    let session: Session
    var preview: SessionDeletionPreview
    var submitting = false
    var error: String?

    init(session: Session, preview: SessionDeletionPreview) {
        self.session = session
        self.preview = preview
    }
}

/// The deletion's confirmation, a sheet the workbench holds open: a failed delete stays in it.
private struct SessionDeletionDialog: ViewModifier {
    let workbench: Workbench

    func body(content: Content) -> some View {
        content
            .sheet(item: Binding(get: { workbench.deletion }, set: { workbench.deletion = $0 })) { request in
                SessionDeletionSheet(workbench: workbench, request: request)
            }
            .noticeSheet("操作失败", message: Binding(get: { workbench.deletionError }, set: { workbench.deletionError = $0 }))
    }
}

extension View {
    func sessionDeletionDialog(_ workbench: Workbench) -> some View {
        modifier(SessionDeletionDialog(workbench: workbench))
    }
}

private struct SessionDeletionSheet: View {
    let workbench: Workbench
    let request: SessionDeletion
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    var body: some View {
        let effects = request.preview.effects
        SheetScaffold(
            "删除会话？",
            width: .confirm,
            primary: SheetAction("删除", kind: .danger, isEnabled: !request.submitting) {
                Task { await workbench.confirmDeletion(request) }
            },
            busy: request.submitting
        ) {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("所有设备都会移除，无法恢复。项目文件和 CLI 历史保留。")
                if effects.discussions > 0 { Text("同时删除 \(Int(effects.discussions)) 个侧边聊天。") }
                if effects.schedules > 0 { Text("\(Int(effects.schedules)) 个定时计划继续运行。") }
                if let error = request.error {
                    Text(error).font(.riffet(size: S(12))).foregroundStyle(palette.danger)
                }
            }
            .font(.riffet(size: S(13)))
            .foregroundStyle(palette.fg2)
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
