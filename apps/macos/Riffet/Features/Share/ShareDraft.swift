import SwiftUI

/// Editable values never write back to the transcript, mark, preferences or model catalog.
struct ShareExportDraft {
    var source: ShareSource
    var prompt: String?
    var model: String?

    mutating func replace(with messages: [ShareSource.Message]) {
        guard !messages.isEmpty, messages.count != 1 || !messages[0].current else { return }
        // A replacement is no longer the turn that opened the editor. A standalone
        // question is literal text, even if its example contains Markdown images.
        if messages.count == 1, messages[0].user {
            source.kind = .span
            source.text = messages[0].text
        } else {
            source.text = messages.map { message in
                guard message.user else { return message.text }
                // Quote each line and keep literal image syntax and example fences inert.
                let quoted = message.text
                    .replacingOccurrences(of: "![", with: "!\\[")
                    .replacingOccurrences(of: "`", with: "\\`")
                    .replacingOccurrences(of: "~", with: "\\~")
                return quoted.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map { "> " + $0 }.joined(separator: "\n")
            }.joined(separator: "\n\n---\n\n")
        }
        source.messages = nil
        source.fullText = nil
        source.quote = nil
        source.prompt = nil
        source.runId = nil
        source.model = nil
        source.at = nil
        source.agent = nil
        prompt = nil
        model = nil
    }

    mutating func mask(_ value: String) {
        guard !value.isEmpty else { return }
        func hide(_ text: String) -> String {
            text.replacingOccurrences(of: value, with: "████", options: .caseInsensitive)
        }
        source.messages = nil
        source.fullText = nil
        source.quote = nil
        source.text = hide(source.text)
        source.sessionTitle = hide(source.sessionTitle)
        source.agent = source.agent.map(hide)
        source.project = source.project.map(hide)
        source.note = source.note.map(hide)
        prompt = prompt.map(hide)
        model = model.map(hide)
    }

    var suggestions: [String] {
        let types: NSTextCheckingResult.CheckingType = [.phoneNumber, .link]
        guard let detector = try? NSDataDetector(types: types.rawValue) else { return [] }
        let corpus = [source.text, source.sessionTitle, source.note, prompt].compactMap { $0 }.joined(separator: "\n")
        var seen = Set<String>()
        return detector.matches(in: corpus, range: NSRange(corpus.startIndex..., in: corpus)).compactMap { result in
            guard let range = Range(result.range, in: corpus) else { return nil }
            let value = String(corpus[range])
            return seen.insert(value).inserted ? value : nil
        }
    }
}

struct ShareExportDraftEditor: View {
    let original: ShareExportDraft
    let apply: (ShareExportDraft, Bool) -> Void
    @State private var draft: ShareExportDraft
    @State private var term = ""
    @State private var messages: [ShareSource.Message] = []
    @State private var selection = Set<Int>()
    @State private var detected: [String] = []
    @State private var combined = false
    @Environment(\.dismiss) private var dismiss

    init(_ original: ShareExportDraft, apply: @escaping (ShareExportDraft, Bool) -> Void) {
        self.original = original
        self.apply = apply
        _draft = State(initialValue: original)
    }

    var body: some View {
        SheetScaffold("编辑与脱敏", detail: "只修改本次导出的副本。", width: .content,
                      primary: SheetAction("应用", isEnabled: !draft.source.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
            if draft.source.text != original.source.text {
                draft.source.messages = nil
                draft.source.fullText = nil
                draft.source.quote = nil
            }
            apply(draft, combined)
            dismiss()
        }) {
            VStack(alignment: .leading, spacing: Space.md) {
                if let load = draft.source.messages, draft.source.text == original.source.text {
                    Button("选择会话消息") {
                        messages = load()
                        selection = Set(messages.indices.filter { messages[$0].current })
                    }.buttonStyle(SolidButtonStyle())
                }
                TextField("会话标题", text: $draft.source.sessionTitle).textFieldStyle(RiffetFieldStyle())
                TextEditor(text: $draft.source.text).riffetEditor(minHeight: 200).accessibilityLabel("正文")
                HStack {
                    TextField("要隐藏的文字", text: $term).textFieldStyle(RiffetFieldStyle())
                    Button("全部遮盖") { draft.mask(term); term = ""; detected = [] }
                        .buttonStyle(SolidButtonStyle()).disabled(term.isEmpty)
                    Button("查找电话与链接") { detected = draft.suggestions }
                        .buttonStyle(SolidButtonStyle())
                }
                ForEach(detected, id: \.self) { match in
                    HStack {
                        Text(match).lineLimit(1).truncationMode(.middle)
                        Spacer()
                        Button("遮盖") {
                            draft.mask(match)
                            detected.removeAll { $0 == match }
                        }.buttonStyle(SolidButtonStyle())
                    }
                }
            }
            .font(RiffetFont.label)
        }
        .sheet(isPresented: Binding(get: { !messages.isEmpty }, set: { if !$0 { messages = [] } })) {
            SheetScaffold("选择会话消息", width: .form, primary: SheetAction("替换正文", isEnabled: !selection.isEmpty) {
                let selected = selection.sorted().map { messages[$0] }
                draft.replace(with: selected)
                messages = []
                detected = []
                combined = draft.source.messages == nil
            }) {
                LazyVStack(alignment: .leading, spacing: Space.md) {
                    ForEach(messages.indices, id: \.self) { index in
                        let message = messages[index]
                        Toggle(isOn: Binding(get: { selection.contains(index) }, set: {
                            if $0 { selection.insert(index) } else { selection.remove(index) }
                        })) {
                            Text(message.text).lineLimit(2).font(RiffetFont.label)
                        }
                        .toggleStyle(.riffetCheckbox)
                    }
                }
            }
        }
    }
}
