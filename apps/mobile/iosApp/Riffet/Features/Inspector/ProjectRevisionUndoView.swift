import SwiftUI
import RiffetKit

struct ProjectRevisionUndoView: View {
    let inspection: RevisionFileInspection
    let onFinished: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var prepared: PreparedRevisionUndo?
    @State private var error: String?
    @State private var previewReady = false
    @State private var applying = false
    @State private var sent = false

    var body: some View {
        VStack(spacing: 0) {
            if let error {
                RiffetNotice(kind: .error, message: error, boxed: true)
                    .padding(.horizontal, RiffetMetrics.pageInset)
            }
            if let prepared {
                Text(verbatim: inspection.path)
                    .riffetFont(.mono).textSelection(.enabled)
                    .padding(.horizontal, RiffetMetrics.pageInset)
                    .padding(.vertical, RiffetPanelMetrics.gap)
                UnifiedDiffView(before: prepared.preview.before, after: prepared.preview.after) { previewReady = $0 }
                    .riffetTypeBoundary()
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(gitText("Undo Preview"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(gitText(sent ? "Close" : "Cancel")) { dismiss() }.disabled(applying)
            }
            ToolbarItem(placement: .confirmationAction) {
                if applying { ProgressView() }
                else {
                    Button(gitText("Undo"), role: .destructive) { Task { await apply() } }
                        .disabled(!previewReady || sent)
                }
            }
        }
        .interactiveDismissDisabled(applying)
        .task {
            do {
                let loaded = try await inspection.prepareUndo()
                if !Task.isCancelled { prepared = loaded }
            } catch {
                if !Task.isCancelled {
                    self.error = error.riffetCode == nil ? gitText("Undo preview unavailable") : gitMessage(error)
                }
            }
        }
    }

    private func apply() async {
        guard let prepared, previewReady, !sent else { return }
        applying = true
        sent = true
        defer { applying = false }
        do {
            guard let result = try await prepared.confirm() else {
                error = gitText("Undo result unknown. Check the file and its history before trying again.")
                onFinished()
                return
            }
            onFinished()
            if result.recorded?.boolValue == true {
                RiffetToastCenter.shared.show(gitText("Change undone"), kind: .success)
            } else {
                RiffetToastCenter.shared.show(gitText("Change undone. History could not be updated."), kind: .info)
            }
            dismiss()
        } catch {
            self.error = gitMessage(error)
        }
    }
}
