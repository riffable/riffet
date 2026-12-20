import SwiftUI
import RiffetKit

/// The plugin indexes this server reads: switch one off, add an address, remove one that is not built in.
struct PluginSourcesSheet: View {
    let store: PluginManagementStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var address = ""
    @State private var removing: PluginSource?

    private var sources: [PluginSource] { store.marketList?.sources ?? [] }
    private var trimmed: String { address.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        SheetScaffold(
            "插件源",
            surface: .grouped,
            primary: SheetAction("关闭") { dismiss() },
            cancelTitle: nil,
            busy: store.sourceBusy
        ) {
            Form {
                Section {
                    ForEach(sources, id: \.id) { source in row(source) }
                }
                Section {
                    HStack(spacing: Space.md) {
                        TextField("插件源", text: $address, prompt: Text(verbatim: "https://"))
                            .labelsHidden().onSubmit(add)
                        Button("添加", action: add).buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(trimmed.isEmpty || store.sourceBusy)
                    }
                    if let message = store.sourceError {
                        Text(message).font(RiffetFont.label).foregroundStyle(palette.danger).textSelection(.enabled)
                    }
                }
            }
            .riffetForm()
            .scrollContentBackground(.hidden)
            .frame(minHeight: 0, idealHeight: 320, maxHeight: .infinity)
        }
        .onAppear { store.sourceError = nil }
        .confirmSheet(
            item: $removing,
            title: { _ in Text("移除插件源？") },
            message: { _ in Text("已安装的插件保留，不再收到更新。") },
            action: { target in SheetAction("移除", kind: .danger) { Task { await store.removeSource(target.id) } } }
        )
    }

    private func row(_ source: PluginSource) -> some View {
        HStack(spacing: Space.md) {
            VStack(alignment: .leading, spacing: Space.xxs) {
                Text(PluginManagementStore.displayName(source)).font(RiffetFont.label).foregroundStyle(palette.fg).lineLimit(1)
                Text(source.url).font(RiffetFont.caption).foregroundStyle(palette.fg3).lineLimit(1).truncationMode(.middle)
                if let error = source.error, source.enabled {
                    Text(error).font(RiffetFont.caption).foregroundStyle(palette.danger).lineLimit(2)
                } else if let count = source.plugins {
                    Text("\(Int(count.intValue)) 个插件").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                }
            }
            Spacer(minLength: Space.md)
            CopyButton(text: source.url, help: String(localized: "复制地址"))
            if !source.builtin && !source.fixed {
                Button { removing = source } label: { Image(icon: "trash") }
                    .buttonStyle(IconButtonStyle(size: 26))
                    .tip("移除").accessibilityLabel("移除")
                    .disabled(store.sourceBusy)
            }
            Toggle(PluginManagementStore.displayName(source), isOn: Binding(
                get: { source.enabled },
                set: { value in Task { await store.setSource(source.id, enabled: value) } }
            ))
            .labelsHidden().toggleStyle(.riffetSwitch).controlSize(.mini)
            .disabled(store.sourceBusy)
        }
    }

    private func add() {
        guard !trimmed.isEmpty, !store.sourceBusy else { return }
        Task { if await store.addSource(trimmed) { address = "" } }
    }
}
