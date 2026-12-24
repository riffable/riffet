import SwiftUI
import RiffetKit

/// A server edit owns its target and draft until the server accepts it.
private struct MetadataSheet<Content: View>: View {
    let title: Text
    var enabled = true
    let save: () async -> String?
    @ViewBuilder let content: Content
    @Environment(\.dismiss) private var dismiss
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        SheetScaffold(title, width: .confirm, primary: SheetAction("保存", isEnabled: enabled && !saving) {
            guard !saving else { return }
            saving = true
            error = nil
            Task {
                defer { saving = false }
                if let failure = await save() { error = failure }
                else { dismiss() }
            }
        }, busy: saving, autoFocus: true) {
            VStack(alignment: .leading, spacing: Space.md) {
                content.disabled(saving)
                if let error { NoticeBar(tone: .danger, symbol: "exclamationmark.circle", text: error) {} }
            }
        }
    }
}

extension View {
    func renameSessionSheet(workbench: Workbench, session: Session?, presented: Binding<Bool>, text: Binding<String>) -> some View {
        sheet(isPresented: presented) {
            if let session {
                MetadataSheet(title: Text("重命名会话"), enabled: !text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                    let value = text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !value.isEmpty, value != session.title else { return nil }
                    do { _ = try await workbench.updateThrowing(session, title: value); return nil }
                    catch { return error.riffetMessage }
                } content: {
                    TextField("标题", text: text).textFieldStyle(RiffetFieldStyle())
                }
            }
        }
    }

    func renameProjectSheet(workbench: Workbench, project: Project?, presented: Binding<Bool>, text: Binding<String>) -> some View {
        sheet(isPresented: presented) {
            if let project {
                MetadataSheet(title: Text("重命名项目"), enabled: !text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                    let value = text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !value.isEmpty, value != project.name else { return nil }
                    return await workbench.updateProject(project, name: value)
                } content: {
                    TextField("名称", text: text).textFieldStyle(RiffetFieldStyle())
                }
            }
        }
    }
}


/// Edits one project's or session's tags: type and press Return to add, or pick a suggested tag.
/// Presented in a `SheetScaffold`; the first field is focused on open.
struct TagEditor: View {
    let title: String
    let tags: [String]
    let suggestions: [String]
    let save: ([String]) async throws -> String?

    @Environment(\.palette) private var palette
    @State private var current: [String]
    @State private var input = ""

    init(title: String, tags: [String], suggestions: [String], save: @escaping ([String]) async throws -> String?) {
        self.title = title
        self.tags = tags
        self.suggestions = suggestions
        self.save = save
        _current = State(initialValue: tags)
    }

    var body: some View {
        MetadataSheet(title: Text(title), enabled: input.trimmingCharacters(in: .whitespacesAndNewlines).count <= 40) {
            add()
            do { return try await save(current) }
            catch { return error.riffetMessage }
        } content: {
            VStack(alignment: .leading, spacing: Space.md) {
                FlowLayout(spacing: Space.xs + Space.xxs) {
                    ForEach(current, id: \.self) { tag in
                        HStack(spacing: Space.xs) {
                            Text(tag).font(RiffetFont.caption)
                            Button { current.removeAll { $0 == tag } } label: {
                                Image(icon: "xmark").font(RiffetFont.footnote)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("移除")
                        }
                        .padding(.horizontal, Space.sm)
                        .frame(height: Space.xl)
                        .background(palette.bgMuted, in: Capsule())
                    }
                    if current.isEmpty {
                        Text("还没有标签").font(RiffetFont.caption).foregroundStyle(palette.fg4)
                    }
                }
                TextField("输入标签后按回车", text: $input)
                    .textFieldStyle(RiffetFieldStyle())
                    .onSubmit(add)
                let unused = suggestions.filter { !current.contains($0) }
                if !unused.isEmpty {
                    Text("已有标签").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                    FlowLayout(spacing: Space.xs + Space.xxs) {
                        ForEach(unused, id: \.self) { tag in
                            Button(tag) { current.append(tag) }.buttonStyle(ChipButtonStyle())
                        }
                    }
                }
            }
        }
    }

    private func add() {
        let tag = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard tag.count <= 40 else { return }
        guard !tag.isEmpty, !current.contains(tag) else { input = ""; return }
        current.append(tag)
        input = ""
    }
}
