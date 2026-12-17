import SwiftUI

/// Edits one project's or session's tags: type and press Return to add, or pick a suggested tag.
/// Presented in a `SheetScaffold`; the first field is focused on open.
struct TagEditor: View {
    let title: String
    let tags: [String]
    let suggestions: [String]
    let save: ([String]) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var current: [String]
    @State private var input = ""

    init(title: String, tags: [String], suggestions: [String], save: @escaping ([String]) -> Void) {
        self.title = title
        self.tags = tags
        self.suggestions = suggestions
        self.save = save
        _current = State(initialValue: tags)
    }

    var body: some View {
        SheetScaffold(
            Text(title),
            width: .confirm,
            primary: SheetAction("保存") { add(); save(current); dismiss() },
            autoFocus: true,
            content: {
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
        )
    }

    private func add() {
        let tag = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !tag.isEmpty, !current.contains(tag), tag.count <= 40 else { input = ""; return }
        current.append(tag)
        input = ""
    }
}
