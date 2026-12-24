import SwiftUI
import RiffetKit

/// The same catalog and parameter rules as the other clients, presented as a compact Mac menu.
struct ModelControls: View {
    let catalog: [ModelInfo]
    let selection: String?
    var usage: (() async -> NativeBackendUsage?)?
    var usageDetailsWorkbench: Workbench?
    var usageRevision: Int64 = 0
    var usageAvailable = true
    /// The catalog is still being read: the chip shows a spinner, and with nothing to list
    /// yet (outside an agent picker) it does not open.
    var loading = false
    /// Agents offered in the new-session three-column picker (`Agent | 提供商 | 模型`).
    var agents: [AgentModelsGroup] = []
    var memberWorkbench: Workbench?
    var activeAgentId: String?
    /// Every provider of the agent being started or compatible continuation providers of an open
    /// conversation. Empty keeps the panel a single model list.
    var providers: [ProviderModels] = []
    var activeProviderId: String?
    /// The fixed provider name shown when an open conversation has no compatible continuations.
    var fixedProviderLabel: String?
    /// Privacy consequence shown at the top of an open conversation's multi-provider picker.
    var providerSwitchNote: String?
    /// Active model fallback reported by the provider while keeping the user's configured selection.
    var modelFallback: NativeModelFallback?
    /// Agent icon shown ahead of the model name on the unified new-session trigger.
    var leadingAgentId: String?
    /// Trigger label fallback when the agent offers no models or no model is selected yet.
    var fallbackLabel: String?
    /// Shows compact non-default parameter tags (`High`, `Fast`, `MAX`) after the model name.
    var showsParamTags = true
    /// A model of another provider: the caller switches provider and model in one write.
    var chooseInProvider: ((String, String) -> Void)?
    /// Re-reads one provider's catalog after it failed or answered with nothing.
    var retryProvider: ((String) -> Void)?
    /// Picks a model under any agent/provider in the three-column new-session menu.
    var chooseAgentModel: ((String, String?, String) -> Void)?
    /// Immediately switches agent/provider in the new-session menu while keeping the menu open.
    var selectAgentProvider: ((String, String?) -> Void)?
    /// Previews another agent/provider in the new-session menu so its catalog can be loaded lazily.
    var previewAgentProvider: ((String, String?) -> Void)?
    /// Retries loading one agent/provider catalog after an error.
    var retryAgentProvider: ((String, String?) -> Void)?
    /// The agent, provider and session these figures belong to. Two backends can share a profile
    /// id, so `activeProviderId` alone cannot tell a switch.
    var scope: String = ""
    /// Names the stored quota reading shown before the fresh one lands; stable across launches,
    /// unlike [scope]. Nil keeps readings in memory only.
    var usageStoreKey: String?
    /// Each provider's last full selection (provider id to selection): picking its remembered
    /// model brings its parameters back.
    var remembered: [String: String] = [:]
    /// Re-reads the catalogs as the popup opens, so model membership is as fresh as the quota read.
    var refresh: (() async -> Void)?
    /// Runs whenever the popup opens (e.g. re-probing CLI availability in the new-session picker).
    var onOpen: (() async -> Void)?
    /// Where the panel opens: above a composer at the window's foot, below one high on the page.
    var popupEdge: PopupEdge = .above
    /// Horizontal anchor edge: `.leading` when left-aligned in the toolbar, `.trailing` next to Send.
    var popupAlignment: HorizontalAlignment = .trailing
    let choose: (String) -> Void

    @Environment(\.palette) private var palette
    @Environment(\.compactControls) private var compact
    @State private var open = false
    @State private var loaded: NativeBackendUsage?
    @State private var usageLoading = false
    /// The agent, provider and session [loaded] describes: reopening the popup keeps its figures
    /// on the rows until the new read lands, another provider's are dropped at once.
    @State private var loadedKey: String?
    @State private var details: UsageDetailsDestination?

    private var usageKey: String { "\(usageStoreKey ?? "")|\(scope)|\(activeAgentId ?? "")|\(activeProviderId ?? "")" }
    private var readKey: String? {
        guard open else { return nil }
        return "\(usageKey)|\(usageRevision)|\(usageAvailable)|\(PluginsStore.shared.revision)"
    }

    private var summaryEnabled: Bool {
        loaded?.summary?.details.map { details in
            usageDetailsWorkbench?.plugins.contains { $0.id == details.pluginId && $0.enabled } ?? true
        } ?? true
    }

    private var shownUsage: NativeBackendUsage? {
        guard loadedKey == usageKey else { return nil }
        return summaryEnabled && usageAvailable ? loaded : withoutUsageSupplement(usage: loaded)
    }

    private var destination: UsageDetailsDestination? {
        UsageDetailsDestination(workbench: usageDetailsWorkbench, details: shownUsage?.summary?.details)
    }

    /// The models the current selection is read against. Right after choosing another provider's
    /// model the main catalog can still be a request behind, so prefer the loaded provider list.
    private var activeModels: [ModelInfo] {
        if let activeAgentId,
           let group = agents.first(where: { $0.agentId == activeAgentId }),
           let provider = group.providers.first(where: { $0.profileId == activeProviderId }) ?? group.providers.first,
           let models = provider.models {
            return models
        }
        if let activeProviderId, let provider = providers.first(where: { $0.profileId == activeProviderId }), let models = provider.models {
            return models
        }
        return catalog
    }

    var body: some View {
        let resolved = resolveModelSelection(catalog: activeModels, selection: selection)
        let params = catalogParams(catalog: activeModels, model: resolved.model, overrides: resolved.params)
        let tags = selectionTags(params: params)
        let tagList = showsParamTags && !compact
            ? [tags.effort, tags.fast ? "Fast" : nil, tags.max ? "MAX" : nil, tags.context].compactMap { $0 }
            : []
        let fallbackActual = modelFallback.map { displayModelLabel($0.model, catalog: activeModels) }
        let fallbackLine = modelFallback.map { modelFallbackSummary($0, catalog: activeModels) }
        let normalLabel = modelLabel(catalog: activeModels, value: selection)
            .ifEmpty(fallbackLabel ?? String(localized: "选择模型"))
        let triggerText = fallbackActual.flatMap { $0.isEmpty ? nil : $0 } ?? normalLabel
        let normalSummary = modelSelectionSummary(catalog: activeModels, selection: selection)
            .ifEmpty(fallbackLabel ?? String(localized: "选择模型"))
        let summaryText = fallbackLine.map { line in
            let suffix = [tags.effort, tags.fast ? "Fast" : nil, tags.max ? "MAX" : nil, tags.context].compactMap { $0 }
            return ([line] + suffix).joined(separator: " · ")
        } ?? normalSummary
        let canOpen = !agents.isEmpty || !providers.isEmpty || !loading || !catalog.isEmpty

        Button {
            if !open, usage != nil, loadedKey != usageKey {
                // The stored reading is on the rows from the first frame; another scope's is dropped.
                loaded = usageStoreKey.flatMap { storedModelUsage.load(scope: $0) }
                loadedKey = usageKey
            }
            open.toggle()
        } label: {
            HStack(spacing: Space.xs + Space.xxs) {
                if let leadingAgentId, !leadingAgentId.isEmpty {
                    AgentIcon(id: leadingAgentId, size: 14, color: agentMarkColor(leadingAgentId, palette))
                }
                Text(verbatim: triggerText)
                    .foregroundStyle(modelFallback != nil ? palette.warning : palette.fg2)
                    .lineLimit(1)
                    .frame(maxWidth: compact ? 120 : 200, alignment: .leading)
                    .fixedSize(horizontal: true, vertical: false)
                if !tagList.isEmpty {
                    Text(verbatim: "· " + tagList.joined(separator: " · "))
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                if modelFallback != nil {
                    Image(icon: "exclamationmark.triangle")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.warning)
                }
                if loading { Spinner(size: .mini) }
            }
        }
        .buttonStyle(ChipButtonStyle(active: open))
        .disabled(!canOpen)
        .tip(summaryText)
        .accessibilityLabel("选择模型")
        .accessibilityValue(summaryText)
        .anchoredPopup(
            isPresented: $open,
            edge: popupEdge,
            alignment: popupAlignment,
            maxWidth: 680,
            inset: PopoverSurface<EmptyView>.inset
        ) {
            PopoverSurface {
                ModelPanel(
                    catalog: catalog,
                    selection: selection,
                    resolved: resolved,
                    params: params,
                    loaded: shownUsage,
                    usageLoading: usageLoading,
                    openDetails: destination.map { target in { details = target; open = false } },
                    agents: agents,
                    memberWorkbench: memberWorkbench,
                    startMember: { member in
                        open = false
                        guard let wb = memberWorkbench else { return }
                        if wb.homeServerId.isEmpty { wb.openNewConversationPage(of: member) }
                        else { wb.openLinkedMember(member, on: wb.homeServerId, project: wb.homeTaskProjectId) }
                    },
                    activeAgentId: activeAgentId,
                    providers: providers,
                    activeProviderId: activeProviderId,
                    fixedProviderLabel: fixedProviderLabel,
                    providerSwitchNote: providerSwitchNote,
                    modelFallback: modelFallback,
                    remembered: remembered,
                    choose: choose,
                    chooseInProvider: chooseInProvider,
                    retryProvider: retryProvider,
                    chooseAgentModel: chooseAgentModel,
                    selectAgentProvider: selectAgentProvider,
                    previewAgentProvider: previewAgentProvider,
                    retryAgentProvider: retryAgentProvider
                )
            }
        }
        .sheet(item: $details) { destination in
            UsageDetailsSheet(destination: destination) { target in
                guard loadedKey == usageKey, loaded?.summary?.details == destination.details,
                      activeProviderId == nil || activeProviderId == target.profileId else { return }
                loaded = nil
                if let usageStoreKey { storedModelUsage.invalidate(scope: usageStoreKey) }
            }
        }
        .onChange(of: usageRevision) { _, _ in loaded = withoutUsageSupplement(usage: loaded) }
        .onChange(of: summaryEnabled) { _, enabled in
            if !enabled { loaded = withoutUsageSupplement(usage: loaded) }
        }
        // Re-probes availability once per popup open, independent of switching agents inside it.
        .task(id: open) {
            guard open else { return }
            await onOpen?()
        }
        // Directory and quota reads are independent; a slow catalog must not delay current quota.
        .task(id: open ? usageKey : nil) {
            guard open else { return }
            await refresh?()
        }
        // A provider switch writes a new usage read, so the popup's own quota follows it too.
        .task(id: readKey) {
            guard open else { return }
            let key = usageKey
            // Drop another provider's figures before awaiting the new read; this one's stay until
            // their replacement lands.
            if loadedKey != key {
                loaded = usageStoreKey.flatMap { storedModelUsage.load(scope: $0) }
                loadedKey = key
            }
            guard usageAvailable, !Task.isCancelled, let usage else { return }
            usageLoading = true
            defer { usageLoading = false }
            let snapshot = await usage()
            guard !Task.isCancelled else { return }
            if let snapshot {
                loaded = snapshot
                if let usageStoreKey { storedModelUsage.save(scope: usageStoreKey, usage: snapshot) }
            }
        }
    }
}

/// Quota readings kept across launches, so a picker shows the last figures before its read lands (shared client).
let storedModelUsage = ModelUsageStore(preferences: createAppPreferences())
