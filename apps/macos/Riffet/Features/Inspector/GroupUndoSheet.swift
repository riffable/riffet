import SwiftUI
import RiffetKit

/// Keep the preview and its single-use confirmation together for every group of files.
struct GroupUndoSheet: View {
    let title: Text
    let isCurrent: () -> Bool
    let prepare: () async throws -> PreparedGroupUndo
    let changed: (RevisionUndoResult) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var prepared: PreparedGroupUndo?
    @State private var error: String?
    @State private var applying = false
    @State private var index = 0
    @State private var ready = false

    private var files: [UndoGroupFile] { prepared?.preview.files ?? [] }
    var body: some View {
        SheetScaffold(title, width: .content, surface: .flush,
            primary: SheetAction("全部撤销", kind: .danger, isEnabled: isCurrent() && ready && !applying && error == nil) {
                Task { await apply() }
            }, busy: applying) {
                VStack(spacing: Space.sm) {
                    if let error { GitInlineError(message: error) }
                    if files.indices.contains(index) {
                        let file = files[index]
                        HStack(spacing: Space.sm) {
                            Menu {
                                ForEach(files.indices, id: \.self) { i in
                                    Button(files[i].path) { if i != index { ready = false; index = i } }
                                }
                            } label: { Text(file.path).lineLimit(1).truncationMode(.middle) }
                            .menuStyle(.borderlessButton)
                            Text("\(files.count) 个文件").font(RiffetFont.caption)
                        }
                        .padding(.horizontal, Space.md)
                        FullDiffView(before: file.before, after: file.after, onReady: {
                            if files.indices.contains(index), files[index].path == file.path { ready = true }
                        }).id(file.path)
                    } else if error == nil { Spinner(size: .regular) }
                }
                .frame(maxWidth: .infinity, minHeight: 300, idealHeight: 560, maxHeight: .infinity)
            }
            .interactiveDismissDisabled(applying)
            .task {
                guard isCurrent() else { error = String(localized: "服务器未连接"); return }
                do {
                    let result = try await prepare()
                    guard !Task.isCancelled, isCurrent() else { return }
                    if result.preview.files.isEmpty { error = String(localized: "没有可撤销的文件改动") }
                    else { prepared = result }
                } catch { self.error = error.riffetMessage }
            }
    }

    private func apply() async {
        guard let prepared, isCurrent(), ready, !applying, error == nil else { return }
        applying = true
        defer { applying = false }
        do {
            guard let result = try await prepared.confirm() else {
                error = String(localized: "撤销结果未确认，请检查文件历史")
                return
            }
            guard isCurrent() else { dismiss(); return }
            changed(result)
            dismiss()
        } catch { self.error = error.riffetMessage }
    }
}
