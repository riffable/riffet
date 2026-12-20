import AppKit
import Foundation
import Observation
import RiffetKit

/// Owned by the workbench, so a configuration draft survives visits to another page.
@MainActor @Observable
final class PluginManagementStore {
    var items: [PluginDescriptor] = []
    var selectedID = ""
    var query = ""
    var filter = "all"
    var draft: [String: String] = [:]
    var baseline: PluginDescriptor?
    private var inventoryError: String?
    private var operationError: String?
    var error: String? { operationError ?? inventoryError }
    var busy = false
    /// The requested switch value while that plugin is being updated.
    private(set) var switching: [String: Bool] = [:]
    var loading = false
    var recovery = false
    var diagnostics: [PluginDiagnostic] = []
    /// READMEs by package revision and language. An empty value falls back to the description.
    var readmes: [String: String] = [:]
    var logs: [PluginLogEntry] = []
    @ObservationIgnored private var readSerial = 0
    private(set) var grant: PluginGrantRequired?
    var trustedInstall = false
    private enum InstallTarget {
        case link(id: String, version: String?, source: String?, updating: Bool)
        case release(PluginMarketOffer, updating: Bool)
        case package(Data, name: String)
    }
    private var installTarget: InstallTarget?
    var updating: Bool {
        if case let .release(_, updating) = installTarget { return updating }
        return false
    }
    private var api: RiffetApi?
    @ObservationIgnored private var serverKey: String?
    @ObservationIgnored private var generation = 0
    /// The public plugin index as the server lists it; nil until first loaded.
    var marketList: PluginMarketList?
    var marketLoading = false
    var marketError: String?
    /// The source the market list is narrowed to; "all" is every enabled one.
    var marketSource = "all"
    var sourceBusy = false
    var sourceError: String?
    @ObservationIgnored private var marketSerial = 0
    var connected: Bool { api != nil }
    /// For the plugin's own page, which talks to the server itself.
    var client: RiffetApi? { api }
    var dirty: Bool { !draft.isEmpty }
    var selected: PluginDescriptor? { items.first { Self.key($0) == selectedID || $0.id == selectedID } }
    static func key(_ plugin: PluginDescriptor) -> String {
        let identity = (plugin.source ?? "builtin") + ":" + plugin.id
        return plugin.source == "development" ? identity + ":" + (plugin.developmentPath ?? "") : identity
    }
    static func canRemove(_ plugin: PluginDescriptor) -> Bool {
        plugin.source == "installed" && plugin.installed != nil
            || plugin.source == "development" && plugin.developmentPath?.isEmpty == false
    }

    func connect(_ next: RiffetApi?) async {
        // Reopening this page is not a new connection. Keep in-flight writes and
        // their generation alive so a second operation cannot overtake them.
        if api === next {
            if !busy { await refresh() }
            return
        }
        generation += 1
        let current = generation
        busy = false; loading = false; marketLoading = false; sourceBusy = false; sourceError = nil
        switching = [:]
        readmes = [:]
        // The first link can arrive before the page connects. An offer already read on a
        // previous connection must be requested again.
        if serverKey != nil { clearInstall() }
        if let next, serverKey != next.baseUrl {
            serverKey = next.baseUrl
            marketList = nil; marketSource = "all"; marketError = nil
            items = []; recovery = false; inventoryError = nil; operationError = nil
            collapse()
        }
        api = next
        await refresh()
        if current == generation, case let .link(id, version, source, updating) = installTarget {
            installTarget = nil
            await requestMarketInstall(id: id, version: version, source: source, updating: updating)
        }
    }

    /// From the plugin market page: the release is shown for confirmation, never installed by the link alone.
    func requestMarketInstall(id: String, version: String?, source: String? = nil, updating: Bool = false) async {
        guard !busy, !dirty, !sourceBusy, installTarget == nil else { return }
        guard api != nil else {
            if serverKey == nil { installTarget = .link(id: id, version: version, source: source, updating: updating) }
            return
        }
        let current = generation
        await run(refresh: false) { api in
            let offer = try await api.marketPluginOffer(id: id, version: version, source: source)
            guard current == self.generation, !Task.isCancelled else { return }
            let changesInstalledVersion = self.items.contains {
                $0.id == offer.id && $0.marketSourceID == offer.sourceId && $0.installed?.selected != offer.version
            }
            self.installTarget = .release(offer, updating: updating || changesInstalledVersion)
            self.grant = offer.grant
        }
    }
    func loadMarket(refresh: Bool = false) async {
        guard let api, !sourceBusy else { return }
        let current = generation
        marketSerial += 1
        let reading = marketSerial
        marketLoading = true
        defer { if current == generation, reading == marketSerial { marketLoading = false } }
        do {
            let list = try await api.marketPlugins(refresh: refresh)
            guard current == generation, reading == marketSerial, !Task.isCancelled else { return }
            marketList = list; marketError = nil; keepSourceFilter()
        } catch { if current == generation, reading == marketSerial, !Task.isCancelled { marketError = error.riffetMessage } }
    }
    /// Sources that feed the list, in the server's order.
    var enabledSources: [PluginSource] { (marketList?.sources ?? []).filter(\.enabled) }
    /// Names are shown only when there is more than one source to tell apart.
    var multipleSources: Bool { enabledSources.count > 1 }
    func sourceName(_ id: String) -> String {
        marketList?.sources.first { $0.id == id }.map(Self.displayName) ?? id
    }
    func update(for plugin: PluginDescriptor) -> PluginMarketEntry? {
        guard connected, marketError == nil, inventoryError == nil, let source = plugin.marketSourceID,
              let installed = plugin.installed, enabledSources.contains(where: { $0.id == source && $0.error == nil })
        else { return nil }
        return marketList?.plugins.first {
            $0.id == plugin.id && $0.sourceId == source && $0.compatible && $0.update
                && $0.installed?.sameSource == true && $0.installed?.version == installed.selected
        }
    }
    private static func installedKey(_ items: [PluginDescriptor]) -> [String] {
        items.compactMap { plugin -> String? in
            guard let version = plugin.installed?.selected else { return nil }
            return "\(plugin.id)@\(version)|\(plugin.marketSourceID ?? "")"
        }.sorted()
    }
    static func displayName(_ source: PluginSource) -> String {
        if let name = source.name, !name.isEmpty { return name }
        if source.builtin { return "Riffet" }
        if let host = URL(string: source.url)?.host(), !host.isEmpty { return host }
        return source.url
    }
    private func keepSourceFilter() {
        if marketSource != "all", !enabledSources.contains(where: { $0.id == marketSource }) { marketSource = "all" }
    }
    /// Source changes answer with the whole list, which replaces the one shown.
    private func changeSources(_ action: (RiffetApi) async throws -> PluginMarketList) async -> Bool {
        guard let api, !sourceBusy, !busy, installTarget == nil else { return false }
        let current = generation
        marketSerial += 1
        marketLoading = false
        sourceBusy = true; sourceError = nil
        defer { if current == generation { sourceBusy = false } }
        do {
            let list = try await action(api)
            guard current == generation else { return false }
            marketList = list; marketError = nil; keepSourceFilter()
            return true
        } catch { if current == generation { sourceError = error.riffetMessage }; return false }
    }
    func addSource(_ url: String) async -> Bool { await changeSources { try await $0.addPluginSource(url: url) } }
    func setSource(_ id: String, enabled: Bool) async { _ = await changeSources { try await $0.setPluginSourceEnabled(id: id, enabled: enabled) } }
    func removeSource(_ id: String) async { _ = await changeSources { try await $0.removePluginSource(id: id) } }

    func select(_ plugin: PluginDescriptor) { selectedID = Self.key(plugin); baseline = plugin; draft = [:]; diagnostics = []; logs = [] }
    func collapse() { selectedID = ""; baseline = nil; draft = [:]; diagnostics = []; logs = [] }
    func discard() { draft = [:]; baseline = selected }

    func refresh(clearError: Bool = false, detect: Bool = false) async {
        guard let api else { return }
        if clearError || detect { operationError = nil }
        let current = generation
        readSerial += 1
        let reading = readSerial
        loading = true
        defer { if current == generation, reading == readSerial { loading = false } }
        do {
            if detect { _ = try await api.refreshPlugins() }
            guard current == generation, reading == readSerial, !Task.isCancelled else { return }
            let inventory = try await api.pluginInventory()
            let loaded = inventory.integrations
            guard current == generation, reading == readSerial, !Task.isCancelled else { return }
            recovery = inventory.recovery
            // The market marks what is installed as of its read: a change to the installed list reads it again.
            let installedChanged = Self.installedKey(items) != Self.installedKey(loaded)
            if loaded != items { items = loaded }
            inventoryError = nil
            if !readmes.isEmpty {
                let live = Set(loaded.map(Self.readmeKey))
                let retained = readmes.filter { live.contains($0.key) }
                if retained.count != readmes.count { readmes = retained }
            }
            if installedChanged, marketList != nil {
                Task { if current == self.generation { await self.loadMarket() } }
            }
            if !dirty && !busy { baseline = selected }
            PluginsStore.shared.update(loaded, from: api)
        } catch { if current == generation, reading == readSerial, !Task.isCancelled { inventoryError = error.riffetMessage } }
    }

    private func run(refresh: Bool = true, _ action: (RiffetApi) async throws -> Void) async {
        guard let api, !busy, !sourceBusy else { return }
        let current = generation
        busy = true; operationError = nil
        defer { if current == generation { busy = false } }
        do { try await action(api); if refresh, current == generation { await self.refresh() } }
        catch { if current == generation, !Task.isCancelled { operationError = error.riffetMessage } }
    }
    func setEnabled(_ enabled: Bool, for plugin: PluginDescriptor) async {
        let key = Self.key(plugin)
        guard let api, !busy, !dirty, !sourceBusy, installTarget == nil, switching[key] == nil,
              let currentPlugin = items.first(where: { Self.key($0) == key }),
              !currentPlugin.rejected, currentPlugin.stopping == nil, currentPlugin.enabled != enabled
        else { return }
        let current = generation
        switching[key] = enabled
        operationError = nil
        defer { if current == generation { switching.removeValue(forKey: key) } }
        do {
            let saved = try await api.updatePlugin(id: currentPlugin.id, update: PluginUpdate(
                enablement: enabled ? "on" : "off", settings: nil, force: nil, configRevision: nil
            ))
            guard current == generation else { return }
            if Self.key(saved) == key, let index = items.firstIndex(where: { Self.key($0) == key }), items[index] != saved {
                items[index] = saved
            }
            // A read begun before the patch may still be on the wire. Starting a new read
            // invalidates that response before it can overwrite the patched descriptor.
            await refresh()
        } catch {
            if current == generation, !Task.isCancelled { operationError = error.riffetMessage }
        }
    }

    func enable(_ value: String, force: Bool = false, plugin: PluginDescriptor? = nil) async {
        guard let selected = plugin ?? selected, switching[Self.key(selected)] == nil else { return }
        await run { api in _ = try await api.updatePlugin(id: selected.id, update: PluginUpdate(enablement: value, settings: nil, force: KotlinBoolean(bool: force), configRevision: nil)) }
    }
    func save() async {
        guard let selected, !selected.rejected, let baseline, dirty else { return }
        let values = draft, current = generation
        await run { api in
            let saved = try await api.updatePlugin(id: selected.id, update: PluginUpdate(enablement: nil, settings: values, force: nil, configRevision: baseline.configRevision))
            if current == self.generation { self.baseline = saved; self.draft = [:] }
        }
    }
    func readLogs() async {
        guard let selected else { return }
        let current = generation, key = Self.key(selected)
        await run { api in
            let logs = try await api.pluginLogs(id: selected.id).logs
            if current == self.generation, key == self.selected.map(Self.key) { self.logs = logs }
        }
    }

    func choosePackage() async {
        guard !dirty, installTarget == nil else { return }
        let current = generation
        await run(refresh: false) { api in
            let panel = NSOpenPanel()
            panel.canChooseDirectories = false
            panel.allowsMultipleSelection = false
            guard await panel.begin() == .OK, current == self.generation, !Task.isCancelled, let url = panel.url else { return }
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            let limit = Int(BudgetsKt.PLUGIN_PACKAGE_BUDGET_ARCHIVE_BYTES)
            let bytes = try await Task.detached(priority: .userInitiated) {
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                return try handle.read(upToCount: limit + 1) ?? Data()
            }.value
            guard current == self.generation, !Task.isCancelled else { return }
            guard bytes.count <= limit else {
                self.operationError = String(localized: "插件包不能超过 32 MB")
                return
            }
            let target = InstallTarget.package(bytes, name: url.lastPathComponent)
            self.installTarget = target
            try await self.install(target, api: api, current: current, capabilities: [], trusted: false)
        }
    }

    func install(grant capabilities: [String], trusted: Bool = false) async {
        guard !dirty, let grant, let target = installTarget, capabilities == grant.capabilities,
              !grant.trustedRequired || (trusted && grant.trustedAllowed) else { return }
        let current = generation
        await run(refresh: false) { api in
            try await self.install(target, api: api, current: current, capabilities: capabilities, trusted: trusted && grant.trustedAllowed)
        }
    }

    private func install(_ target: InstallTarget, api: RiffetApi, current: Int, capabilities: [String], trusted: Bool) async throws {
        do {
            let result: PluginInstallationResult
            switch target {
            case let .package(data, name):
                result = try await api.installPluginPackage(bytes: byteArrayFromData(data: data), fileName: name, grant: capabilities, trusted: trusted)
            case let .release(offer, _):
                result = try await api.installMarketPlugin(id: offer.id, version: offer.version, source: offer.sourceId, grant: capabilities, trusted: trusted)
            case .link:
                return
            }
            guard current == generation else { return }
            if let nextGrant = result.grant {
                grant = nextGrant
                trustedInstall = false
            } else {
                let opensDetails = !updating
                if let plugin = result.plugin, opensDetails {
                    query = ""; filter = "all"
                    select(plugin)
                }
                clearInstall()
                await refresh()
            }
        } catch {
            if current == generation { clearInstall() }
            throw error
        }
    }

    func cancelInstall() {
        if !busy { clearInstall() }
    }

    private func clearInstall() { grant = nil; installTarget = nil; trustedInstall = false }
    func selectVersion(_ version: String) async {
        guard let selected else { return }
        await run { api in _ = try await api.selectPluginVersion(id: selected.id, version: version) }
    }
    func uninstall(_ version: String) async {
        guard let selected else { return }
        await run { api in _ = try await api.uninstallPluginVersion(id: selected.id, version: version) }
    }
    func remove(_ plugin: PluginDescriptor) async {
        guard !dirty, Self.canRemove(plugin), let selected, Self.key(selected) == Self.key(plugin) else { return }
        let current = generation
        await run { api in
            _ = try await api.uninstallPlugin(id: plugin.id, source: plugin.source, path: plugin.developmentPath)
            guard current == self.generation else { return }
            if Self.key(plugin) == self.selectedID || plugin.id == self.selectedID { self.collapse() }
        }
    }
    func diagnose() async {
        guard let selected else { return }
        let current = generation, key = Self.key(selected)
        await run { api in
            let result = try await api.pluginDiagnostics(id: selected.id)
            if current == self.generation, key == self.selected.map(Self.key) { self.diagnostics = result }
        }
    }
    static func readmeKey(_ plugin: PluginDescriptor) -> String {
        [key(plugin), plugin.installed?.selected ?? plugin.version ?? "", plugin.selectedPackage?.integrity ?? "", PluginPageModel.locale].joined(separator: "|")
    }
    /// A changed package gets its own README. An older read can only populate its original revision.
    func loadReadme(_ plugin: PluginDescriptor) async {
        let key = Self.readmeKey(plugin)
        guard let api, readmes[key] == nil, !plugin.rejected else { return }
        let current = generation
        let text = (try? await api.pluginReadme(id: plugin.id, locale: PluginPageModel.locale))?.readme ?? ""
        guard current == generation, !Task.isCancelled, items.contains(where: { Self.readmeKey($0) == key }) else { return }
        readmes[key] = text
    }
    func setRecovery(_ enabled: Bool) async { await run { api in _ = try await api.setPluginRecovery(enabled: enabled) } }
    func reload() async { guard let selected else { return }; await run { api in _ = try await api.reloadPlugin(id: selected.id) } }
    func deleteData() async {
        guard let selected else { return }
        await run { api in _ = try await api.deletePluginData(id: selected.id) }
    }
}

extension PluginDescriptor {
    fileprivate var selectedPackage: InstalledPluginVersion? {
        guard let installed else { return nil }
        return installed.versions.first { $0.version == installed.selected }
    }

    /// The prefix and source formats match the server's market records. Older indexes omit the source.
    var marketSourceID: String? {
        guard source == "installed", let record = selectedPackage?.source, record.hasPrefix("market:"),
              let separator = record.firstIndex(of: "@"), record.index(after: separator) != record.endIndex
        else { return nil }
        let origin = record[record.index(record.startIndex, offsetBy: "market:".count)..<separator]
        let pieces = origin.split(separator: "/", omittingEmptySubsequences: false)
        if pieces.count == 1, pieces[0] == id { return RiffetApiPluginsKt.PLUGIN_SOURCE_BUILTIN }
        if pieces.count == 2, !pieces[0].isEmpty, pieces[1] == id { return String(pieces[0]) }
        return nil
    }

}
