import SwiftUI
import RiffetKit

/// A plugin's own page (docs/PLUGIN_ARCHITECTURE.md「插件页」): what the plugin builds, drawn with the settings'
/// native rows. Each change is saved at once and answered with the page read again; one change at a time.
@MainActor @Observable
final class PluginPageModel {
    private(set) var page: PluginPage?
    private(set) var path: String?
    private(set) var error: String?
    private(set) var message: String?
    private(set) var busy = false
    private(set) var usageInvalidation: AccountUsageInvalidation?
    /// Bumped with each page read, so a refresh is scheduled once per answer.
    private(set) var revision = 0
    @ObservationIgnored private var serial = 0

    static var locale: String { AppLocale.current.identifier(.bcp47) }

    func load(_ api: RiffetApi, plugin: String, path: String?, quiet: Bool = false) async {
        serial += 1
        let reading = serial
        if !quiet { self.path = path; page = nil; error = nil; message = nil }
        do {
            let answer = try await api.readPluginPage(id: plugin, locale: Self.locale, path: path, kinds: PluginPageForm.kinds)
            if !Task.isCancelled, reading == serial, !busy { page = answer.page; revision += 1 }
        } catch { if !Task.isCancelled, reading == serial, !quiet { self.error = error.riffetMessage } }
    }

    func change(_ run: () async throws -> PluginPageResponse) async -> Bool {
        guard !busy else { return false }
        serial += 1
        busy = true; error = nil; message = nil; usageInvalidation = nil
        defer { busy = false }
        do {
            let answer = try await run()
            page = answer.page; message = answer.message; usageInvalidation = answer.usageInvalidation; revision += 1
            return true
        } catch { self.error = error.riffetMessage; return false }
    }

    func rejectChange() { error = String(localized: "操作未完成") }
}

struct PluginPageForm: View {
    static let kinds = ["meter", "link"]

    let api: RiffetApi
    let plugin: PluginDescriptor
    var disabled = false
    var root: String?
    var isCurrent: () -> Bool = { true }
    @State private var subpages: [String] = []
    private var path: String? { subpages.last ?? root }
    /// After a saved change: the plugin's status may have changed with it.
    var onUsageChanged: (AccountUsageInvalidation) -> Void = { _ in }
    var onChanged: () -> Void = {}
    @State private var model = PluginPageModel()
    @State private var confirming: PendingButton?
    @Environment(\.palette) private var palette

    private struct PageKey: Hashable {
        let api: ObjectIdentifier
        let plugin: String
        let path: String?
    }

    private struct PendingButton {
        let key: PageKey
        let button: PluginPageButton
    }

    private var pageKey: PageKey { PageKey(api: ObjectIdentifier(api), plugin: plugin.id, path: path) }

    var body: some View {
        Form {
            if !subpages.isEmpty {
                Section {
                    Button { subpages.removeLast() } label: {
                        Label("返回", icon: "chevron.left")
                    }
                    .buttonStyle(.riffetLink)
                    .disabled(model.busy)
                }
            }
            if let text = model.error ?? model.message {
                Section { Text(text).font(RiffetFont.label).foregroundStyle(model.error == nil ? palette.fg3 : palette.danger).textSelection(.enabled) }
            }
            if model.path == path, let page = model.page {
                let sections = page.sections.filter { !$0.items.isEmpty }
                if sections.isEmpty, model.error == nil, model.message == nil {
                    Section { SettingsEmptyState(title: String(localized: "暂无内容"), message: "") }
                }
                ForEach(sections, id: \.id) { section in
                    Section {
                        ForEach(Array(section.items.enumerated()), id: \.offset) { _, item in
                            PluginPageRow(item: item, heading: section.title, locked: disabled || model.busy, set: set, press: press, open: subpages.count < Int(PluginPageControllerKt.PLUGIN_PAGE_MAX_DEPTH) ? { subpages.append($0) } : nil)
                        }
                    } header: {
                        if let title = section.title { SettingsSectionHeader(title: title) }
                    } footer: {
                        if let footer = section.footer { Text(footer).font(RiffetFont.caption).foregroundStyle(palette.fg3) }
                    }
                }
            } else if model.error == nil {
                Section { Spinner(size: .small).frame(maxWidth: .infinity) }
            }
        }
        .riffetForm()
        .scrollContentBackground(.hidden)
        .onChange(of: pageKey) { _, _ in confirming = nil }
        .task(id: pageKey) {
            guard isCurrent() else { return }
            await model.load(api, plugin: plugin.id, path: path)
        }
        // State that changes on its own (a download): read again while the page asks for it.
        .task(id: model.revision) {
            guard let delay = model.page?.refreshMs?.intValue else { return }
            do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
            guard isCurrent() else { return }
            await model.load(api, plugin: plugin.id, path: path, quiet: true)
        }
        .confirmSheet(
            item: $confirming,
            title: { Text(verbatim: $0.button.confirm ?? "") },
            message: { item in item.button.confirmDetail.map { Text(verbatim: $0) } },
            action: { pending in
                SheetAction(verbatim: pending.button.label, kind: pending.button.destructive ? .danger : .primary) { run(pending) }
            }
        )
    }

    private func set(_ change: PluginPageValue) {
        guard !disabled, isCurrent() else { return }
        let id = plugin.id, locale = PluginPageModel.locale, path = path
        Task {
            let saved = await model.change {
                switch change {
                case let .text(key, value): try await api.setPluginPageText(id: id, key: key, value: value, locale: locale, path: path, kinds: Self.kinds)
                case let .toggle(key, on): try await api.setPluginPageToggle(id: id, key: key, on: on, locale: locale, path: path, kinds: Self.kinds)
                case let .list(key, values): try await api.setPluginPageList(id: id, key: key, values: values, locale: locale, path: path, kinds: Self.kinds)
                }
            }
            if saved { reportChange() }
        }
    }

    private func press(_ button: PluginPageButton) {
        let pending = PendingButton(key: pageKey, button: button)
        if button.confirm != nil { confirming = pending } else { run(pending) }
    }

    private func run(_ pending: PendingButton) {
        Task {
            let button = pending.button
            guard !disabled, isCurrent(), pageKey == pending.key,
                  model.path == pending.key.path, model.page?.offers(button: button) == true else {
                model.rejectChange()
                return
            }
            if await model.change({
                try await api.runPluginPageButton(id: pending.key.plugin, locale: PluginPageModel.locale, path: pending.key.path,
                                                  action: button.action, item: button.item, kinds: Self.kinds)
            }), isCurrent() { reportChange() }
        }
    }
    private func reportChange() {
        if let target = model.usageInvalidation { onUsageChanged(target) }
        onChanged()
    }

}

enum PluginPageValue {
    case text(String, String?)
    case toggle(String, Bool)
    case list(String, [String])
}

private struct PluginPageRow: View {
    let item: PluginPageItem
    /// The section's title: a choice named the same does not say it again.
    let heading: String?
    let locked: Bool
    let set: (PluginPageValue) -> Void
    let press: (PluginPageButton) -> Void
    let open: ((String) -> Void)?
    @Environment(\.openURL) private var openURL
    @Environment(\.palette) private var palette

    var body: some View {
        switch item.kind {
        case "choice": choice
        case "toggle":
            SettingsRow(item.label, detail: item.detail) {
                Toggle(item.label, isOn: Binding(get: { item.on }, set: { on in set(.toggle(item.key ?? "", on)) }))
                    .labelsHidden().toggleStyle(.riffetSwitch).controlSize(.small).disabled(locked)
            }
        case "text": PluginPageTextRow(item: item, locked: locked, set: set)
        case "list": PluginPageListRow(item: item, locked: locked, set: set)
        case "row":
            SettingsRow(item.label, detail: item.detail) {
                HStack(spacing: Space.md) {
                    if let value = item.value { Text(value).font(RiffetFont.label).monospacedDigit().foregroundStyle(palette.fg2) }
                    ForEach(Array(item.buttons.enumerated()), id: \.offset) { _, button in pageButton(button) }
                }
            }
        case "meter":
            let percent = min(max(item.percent?.doubleValue ?? 0, 0), 100)
            let quota = item.sense == "quota"
            let shown = quota ? 100 - percent : percent
            let figure = item.value ?? shown.formatted(.number.precision(.fractionLength(0))) + "%"
            let tone = !quota ? palette.fg2 : shown <= 0 ? palette.danger : shown < 20 ? palette.warning : palette.fg2
            SettingsRow(item.label, detail: item.detail) {
                HStack(spacing: Space.md) {
                    Text(verbatim: figure).monospacedDigit().foregroundStyle(tone)
                    ForEach(Array(item.buttons.enumerated()), id: \.offset) { _, button in pageButton(button) }
                }
            }
            ProgressBar(value: shown / 100, label: Text(verbatim: item.label))
        case "link":
            Button {
                if let path = item.page { open?(path) }
                else if let raw = item.url, let url = URL(string: raw), url.scheme == "https" { openURL(url) }
            } label: {
                SettingsRow(item.label, detail: item.detail) { Image(icon: "chevron.right").foregroundStyle(palette.fg3) }
            }
            .buttonStyle(.plain)
            .disabled(locked || (item.page != nil && open == nil))
        case "buttons":
            HStack(spacing: Space.sm) { ForEach(Array(item.buttons.enumerated()), id: \.offset) { _, button in pageButton(button) } }
        default: EmptyView()
        }
    }

    @ViewBuilder private var choice: some View {
        if item.label != heading {
            Text(item.label).font(RiffetFont.label).foregroundStyle(palette.fg)
        }
        ForEach(item.options, id: \.value) { option in
            let selected = option.value == item.value
            HStack(spacing: Space.md) {
                Button {
                    if !selected { set(.text(item.key ?? "", option.value)) }
                } label: {
                    HStack(spacing: Space.sm) {
                        Image(icon: selected ? "largecircle.fill.circle" : "circle")
                            .foregroundStyle(selected ? palette.accent : palette.fg3)
                        Text(option.label).foregroundStyle(palette.fg)
                        Spacer(minLength: Space.md)
                        if let detail = option.detail { Text(detail).font(RiffetFont.caption).foregroundStyle(palette.fg3) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(locked || option.disabled)
                .opacity(option.disabled ? 0.5 : 1)
                .accessibilityAddTraits(selected ? [.isSelected] : [])
                if let button = option.button { pageButton(button) }
            }
        }
    }

    private func pageButton(_ button: PluginPageButton) -> some View {
        Button(button.label) { press(button) }.buttonStyle(SolidButtonStyle(kind: button.destructive ? .danger : .secondary)).controlSize(.small).disabled(locked || button.disabled)
    }
}

/// Saved on Return or when focus leaves, if it changed.
private struct PluginPageTextRow: View {
    let item: PluginPageItem
    let locked: Bool
    let set: (PluginPageValue) -> Void
    @State private var draft = ""
    @FocusState private var focused: Bool

    var body: some View {
        SettingsRow(item.label) {
            HStack(spacing: Space.sm) {
                Group {
                    if item.secret {
                        SecureField(item.set ? String(localized: "已设置") : (item.placeholder ?? ""), text: $draft)
                    } else {
                        TextField(item.placeholder ?? "", text: $draft)
                    }
                }
                .textFieldStyle(RiffetFieldStyle()).labelsHidden().frame(maxWidth: 320)
                .focused($focused).onSubmit(commit).disabled(locked)
                if item.secret && item.set { Button("清除") { set(.text(item.key ?? "", nil)) }.buttonStyle(SolidButtonStyle(kind: .secondary)).controlSize(.small).disabled(locked) }
            }
        }
        .onAppear { if !item.secret { draft = item.value ?? "" } }
        .onChange(of: item.value) { _, value in if !item.secret, !focused { draft = value ?? "" } }
        .onChange(of: focused) { _, now in if !now { commit() } }
    }

    private func commit() {
        let value = draft.trimmingCharacters(in: .whitespaces)
        if item.secret ? value.isEmpty : value == (item.value ?? "").trimmingCharacters(in: .whitespaces) { return }
        set(.text(item.key ?? "", value.isEmpty ? nil : value))
        if item.secret { draft = "" }
    }
}

/// The list is sent whole after each addition or removal.
private struct PluginPageListRow: View {
    let item: PluginPageItem
    let locked: Bool
    let set: (PluginPageValue) -> Void
    @State private var draft = ""
    @FocusState private var focused: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        SettingsFieldRow(item.label) {
            VStack(alignment: .leading, spacing: Space.sm) {
                ForEach(item.values, id: \.self) { value in
                    HStack {
                        Text(value).font(RiffetFont.label).foregroundStyle(palette.fg).textSelection(.enabled)
                        Spacer()
                        Button { set(.list(item.key ?? "", item.values.filter { $0 != value })) } label: {
                            Image(icon: "xmark").font(RiffetFont.footnote)
                        }
                        .buttonStyle(IconButtonStyle(size: 20)).disabled(locked)
                        .tip(String(localized: "移除 \(value)")).accessibilityLabel(String(localized: "移除 \(value)"))
                    }
                }
                TextField(item.placeholder ?? "", text: $draft)
                    .textFieldStyle(RiffetFieldStyle()).frame(maxWidth: 320)
                    .focused($focused).onSubmit(add).disabled(locked)
            }
        }
        .onChange(of: focused) { _, now in if !now { add() } }
    }

    private func add() {
        let values = draft.split(whereSeparator: { $0 == "," || $0.isWhitespace }).map(String.init).filter { !$0.isEmpty && !item.values.contains($0) }
        draft = ""
        if !values.isEmpty { set(.list(item.key ?? "", item.values + values)) }
    }
}

/// Keeps the plugin subpage on the same entry server as the usage read.
struct UsageDetailsDestination: Identifiable {
    let workbench: Workbench
    let api: RiffetApi
    let details: AccountUsageDetails
    var id: String { "\(ObjectIdentifier(api))|\(details.pluginId)|\(details.path ?? "")" }

    @MainActor init?(workbench: Workbench?, details: AccountUsageDetails?) {
        guard let workbench, let details, workbench.connected, !workbench.list.unreachable,
              let api = workbench.accountUsageAPI,
              workbench.plugins.contains(where: { $0.id == details.pluginId && $0.enabled }) else { return nil }
        self.workbench = workbench
        self.api = api
        self.details = details
    }

    @MainActor var isCurrent: Bool {
        workbench.host.api === api && !workbench.list.unreachable &&
            workbench.plugins.contains { $0.id == details.pluginId && $0.enabled }
    }
}

extension Workbench {
    /// A workbench may still be on screen while its shared host installs the next connection.
    var accountUsageAPI: RiffetApi? {
        guard let api = host.api, URL(string: api.baseUrl) == baseURL else { return nil }
        return api
    }
}

struct UsageDetailsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let destination: UsageDetailsDestination
    var onUsageChanged: (AccountUsageInvalidation) -> Void = { _ in }
    @Environment(\.palette) private var palette

    var body: some View {
        let workbench = destination.workbench
        let plugin = workbench.plugins.first { $0.id == destination.details.pluginId && $0.enabled }
        SheetScaffold(plugin.map { Text(verbatim: $0.displayTitle) } ?? Text("查看详情"), scrolls: false,
                      primary: SheetAction("关闭") { dismiss() }, cancelTitle: nil) {
            if destination.isCurrent, let plugin {
                PluginPageForm(api: destination.api, plugin: plugin, root: destination.details.path,
                               isCurrent: { destination.isCurrent }, onUsageChanged: onUsageChanged)
            } else {
                Text("额度不可用").foregroundStyle(palette.fg3).font(RiffetFont.caption)
            }
        }
    }
}
