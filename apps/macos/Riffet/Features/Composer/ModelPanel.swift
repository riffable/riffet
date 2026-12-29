import SwiftUI
import RiffetKit

struct ModelPanel: View {
    private struct ModelEntry: Identifiable {
        let id: String
        let info: ModelInfo
        let agentId: String?
        let provider: ProviderModels?
        let section: String?
        let isDefaultFallback: Bool
    }

    private struct ModelSection: Identifiable {
        let id: String
        let title: String?
        let items: [ModelEntry]
    }

    let catalog: [ModelInfo]
    let selection: String?
    let resolved: ParsedSelection
    let params: [ModelParam_]
    let loaded: NativeBackendUsage?
    var usageLoading = false
    var openDetails: (() -> Void)?
    var agents: [AgentModelsGroup] = []
    var memberWorkbench: Workbench?
    var startMember: ((AgentMember) -> Void)?
    var activeAgentId: String?
    var providers: [ProviderModels] = []
    var activeProviderId: String?
    var fixedProviderLabel: String?
    var providerSwitchNote: String?
    var modelFallback: NativeModelFallback?
    var remembered: [String: String] = [:]
    let choose: (String) -> Void
    var chooseInProvider: ((String, String) -> Void)?
    var retryProvider: ((String) -> Void)?
    var chooseAgentModel: ((String, String?, String) -> Void)?
    var selectAgentProvider: ((String, String?) -> Void)?
    var previewAgentProvider: ((String, String?) -> Void)?
    var retryAgentProvider: ((String, String?) -> Void)?

    @Environment(\.palette) private var palette
    @Environment(\.popupAvailableSize) private var availableSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var query = ""
    @State private var hoveredRowId: String?
    @State private var highlightIndex = 0
    @State private var viewingAgentId: String?
    @State private var viewingProviderId: String?
    @FocusState private var searchFocused: Bool

    private var members: [AgentMember] { memberWorkbench.map { $0.members(on: $0.homeServerId) } ?? [] }
    private var memberMatches: [AgentMember] {
        let query = trimmedQuery
        return query.isEmpty ? members : members.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }
    private var hasAgentColumn: Bool { !agents.isEmpty || !members.isEmpty }
    private var hasProviderTier: Bool {
        hasAgentColumn && agents.contains { $0.providers.count > 1 }
    }
    private var hasProviderColumn: Bool {
        hasProviderTier || (!hasAgentColumn && providers.count > 1)
    }

    private var shownAgent: AgentModelsGroup? {
        guard hasAgentColumn else { return nil }
        return agents.first { $0.agentId == (viewingAgentId ?? activeAgentId) } ?? agents.first
    }

    private var columnProviders: [ProviderModels] {
        if let shownAgent { return shownAgent.providers }
        return providers
    }

    private var shownProvider: ProviderModels? {
        let list = columnProviders
        guard !list.isEmpty else { return nil }
        let targetId = viewingProviderId ?? (shownAgent?.agentId == activeAgentId ? activeProviderId : shownAgent?.preferredProviderId)
        if let targetId, let hit = list.first(where: { $0.profileId == targetId }) { return hit }
        return list.first
    }

    /// Parameters and quota describe the agent + provider in use, so they stay off while another is previewed.
    private var isActiveProvider: Bool {
        if hasAgentColumn {
            guard shownAgent?.agentId == activeAgentId else { return false }
            guard let shownProvider else { return true }
            return shownProvider.profileId == activeProviderId || activeProviderId == nil
        }
        guard providers.count > 1 else { return true }
        return shownProvider?.profileId == activeProviderId
    }

    private var activeModels: [ModelInfo] {
        if hasAgentColumn,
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

    private var selectedEffort: String? {
        params.first { paramKind(param: $0) == .effort }?.value
    }

    private var orderedParams: [ModelParam_] {
        (isActiveProvider ? params : []).sorted { Self.order($0) < Self.order($1) }
    }

    private var hasAccountUsage: Bool {
        guard isActiveProvider, let account = loaded?.account else { return false }
        return ModelAccountUsage.hasContent(account: account)
    }

    private var hasSupplement: Bool {
        guard isActiveProvider else { return false }
        return !usageSupplement(usage: loaded, creditsValue: ModelUsageCopy.creditsValue).isEmpty || openDetails != nil
    }

    private var showsFooter: Bool {
        isActiveProvider && (!orderedParams.isEmpty || hasAccountUsage || hasSupplement)
    }

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    private var filteredEntries: [ModelEntry] {
        let needle = trimmedQuery
        if !needle.isEmpty {
            if hasAgentColumn {
                var results: [ModelEntry] = []
                for group in agents {
                    let multi = group.providers.count > 1
                    for provider in group.providers {
                        let source = multi ? "\(group.label) · \(provider.profile.name)" : group.label
                        for info in provider.models ?? [] {
                            let haystack = "\(cleanLabel(value: info.name)) \(info.value) \(source)".lowercased()
                            if haystack.contains(needle) {
                                results.append(ModelEntry(
                                    id: "\(group.agentId)\u{0000}\(provider.profileId)\u{0000}\(info.value)",
                                    info: info,
                                    agentId: group.agentId,
                                    provider: provider,
                                    section: source,
                                    isDefaultFallback: false
                                ))
                            }
                        }
                    }
                }
                return results
            }
            if providers.count > 1 {
                var results: [ModelEntry] = []
                for provider in providers {
                    for info in provider.models ?? [] {
                        let haystack = "\(cleanLabel(value: info.name)) \(info.value) \(provider.profile.name)".lowercased()
                        if haystack.contains(needle) {
                            results.append(ModelEntry(
                                id: "\(provider.profileId)\u{0000}\(info.value)",
                                info: info,
                                agentId: nil,
                                provider: provider,
                                section: provider.profile.name,
                                isDefaultFallback: false
                            ))
                        }
                    }
                }
                return results
            }
            return catalog.compactMap { info in
                let haystack = "\(cleanLabel(value: info.name)) \(info.value)".lowercased()
                guard haystack.contains(needle) else { return nil }
                return ModelEntry(id: info.value, info: info, agentId: nil, provider: nil, section: nil, isDefaultFallback: false)
            }
        }

        if let provider = shownProvider {
            let list = provider.models ?? []
            if list.isEmpty, hasAgentColumn, provider.available, provider.models != nil {
                let placeholder = ModelInfo(value: "", name: String(localized: "默认模型"), configOptions: [], nativeVariants: nil, contextWindow: nil, aliases: nil, costMultiplier: nil)
                return [ModelEntry(
                    id: "\(provider.id)\u{0000}__default__",
                    info: placeholder,
                    agentId: shownAgent?.agentId,
                    provider: provider,
                    section: nil,
                    isDefaultFallback: true
                )]
            }
            return list.map { info in
                ModelEntry(
                    id: "\(provider.id)\u{0000}\(info.value)",
                    info: info,
                    agentId: shownAgent?.agentId,
                    provider: provider,
                    section: nil,
                    isDefaultFallback: false
                )
            }
        }

        return catalog.map { info in
            ModelEntry(
                id: info.value,
                info: info,
                agentId: nil,
                provider: nil,
                section: fixedProviderLabel,
                isDefaultFallback: false
            )
        }
    }

    private var sections: [ModelSection] {
        var out: [ModelSection] = []
        for entry in filteredEntries {
            if let last = out.last, last.title == entry.section {
                out[out.count - 1] = ModelSection(id: last.id, title: last.title, items: last.items + [entry])
            } else {
                out.append(ModelSection(id: "\(out.count):\(entry.section ?? "")", title: entry.section, items: [entry]))
            }
        }
        return out
    }

    private var panelWidth: CGFloat {
        let preferred: CGFloat = if hasAgentColumn {
            hasProviderTier ? 640 : 500
        } else if providers.count > 1 {
            440
        } else {
            340
        }
        return min(preferred, availableSize.width)
    }

    private var columnListHeight: CGFloat {
        let maxList: CGFloat = 264
        if hasAgentColumn || providers.count > 1 {
            let maxRows: Int = if hasAgentColumn {
                agents.reduce(agents.count + members.count) { best, group in
                    let providerRows = max(best, group.providers.count)
                    return group.providers.reduce(providerRows) { max($0, $1.models?.count ?? 4) }
                }
            } else {
                providers.reduce(providers.count) { max($0, $1.models?.count ?? 1) }
            }
            let natural = CGFloat(max(3, maxRows)) * 30 + Space.md
            return min(maxList, natural, max(120, availableSize.height - 220))
        }
        let natural = CGFloat(max(1, catalog.count)) * 30 + Space.md
        return min(maxList, natural, max(100, availableSize.height - 220))
    }

    var body: some View {
        let entries = filteredEntries
        VStack(alignment: .leading, spacing: 0) {
            if let providerSwitchNote, !providerSwitchNote.isEmpty {
                Text(providerSwitchNote)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Space.md)
                    .padding(.vertical, Space.xs + Space.xxs)
                    .background(palette.bgSubtle.opacity(0.5))
                PanelRule()
            }

            if let fallback = modelFallback, isActiveProvider {
                fallbackBanner(fallback)
                PanelRule()
            }

            if hasAgentColumn || hasProviderColumn {
                HStack(alignment: .top, spacing: 0) {
                    if hasAgentColumn {
                        agentColumn
                            .frame(width: 152)
                        verticalRule
                    }
                    if hasProviderColumn {
                        providerColumn
                            .frame(width: hasAgentColumn ? 144 : 148)
                        verticalRule
                    }
                    modelPane(entries: entries)
                }
            } else {
                modelPane(entries: entries)
            }

            if showsFooter {
                PanelRule()
                footerSection
            }
        }
        .frame(width: panelWidth, alignment: .leading)
        .onAppear {
            viewingAgentId = activeAgentId
            viewingProviderId = activeProviderId
            syncDefaultHighlight(entries: entries)
            DispatchQueue.main.async { searchFocused = true }
        }
        .onChange(of: activeAgentId) { _, next in
            viewingAgentId = next
            viewingProviderId = activeProviderId
        }
        .onChange(of: activeProviderId) { _, next in
            if viewingAgentId == nil || viewingAgentId == activeAgentId {
                viewingProviderId = next
            }
        }
        .onChange(of: query) { _, _ in
            highlightIndex = 0
        }
    }

    private var verticalRule: some View {
        Rectangle()
            .fill(palette.line)
            .frame(width: 1, height: columnListHeight + 35)
    }

    // MARK: Fallback banner

    private func fallbackBanner(_ fallback: NativeModelFallback) -> some View {
        let summary = modelFallbackSummary(fallback, catalog: activeModels)
        return HStack(alignment: .top, spacing: Space.sm) {
            Image(icon: "exclamationmark.triangle")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.warning)
                .padding(.top, Space.xxs)
            VStack(alignment: .leading, spacing: Space.xxs) {
                Text(verbatim: summary)
                    .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                    .foregroundStyle(palette.fg)
                    .fixedSize(horizontal: false, vertical: true)
                if let reason = fallback.reason, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(verbatim: reason)
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .tip(reason)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm)
        .background(palette.warningSoft.opacity(0.55))
    }

    // MARK: Columns

    private var agentColumn: some View {
        ScrollView {
            VStack(spacing: Space.xxs) {
                ForEach(agents) { group in
                    agentRow(group)
                }
                if let memberWorkbench, !memberMatches.isEmpty {
                    if !agents.isEmpty { PanelRule().padding(.vertical, Space.xs) }
                    ForEach(memberMatches, id: \.id) { member in
                        Button { startMember?(member) } label: {
                            HStack(spacing: Space.sm) {
                                MemberAvatar(workbench: memberWorkbench, member: member, size: iconColumn, serverId: memberWorkbench.homeServerId)
                                Text(member.name).font(RiffetFont.label).lineLimit(1).foregroundStyle(palette.fg)
                                Spacer(minLength: 0)
                            }
                            .frame(height: DisplayPreferences.shared.style.layout.sidebarRow)
                            .padding(.horizontal, Space.sm)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(HoverRowStyle())
                    }
                }
            }
            .padding(Space.xs)
        }
        .frame(height: columnListHeight + 35)
    }

    private func agentRow(_ group: AgentModelsGroup) -> some View {
        let active = group.agentId == activeAgentId
        let shown = group.agentId == shownAgent?.agentId
        return Button {
            selectAgent(group)
        } label: {
            HStack(spacing: Space.xs + Space.xxs) {
                AgentIcon(id: group.agentId, size: 14, color: agentMarkColor(group.agentId, palette))
                Text(verbatim: group.label)
                    .font(RiffetFont.label)
                    .foregroundStyle(group.isUnusable && !shown ? palette.fg4 : palette.fg)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 0)
                Image(icon: "checkmark")
                    .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                    .foregroundStyle(palette.fg2)
                    .opacity(active ? 1 : 0)
                    .frame(width: Space.md)
            }
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 30)
            .background(shown ? palette.bgHover : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private var providerColumn: some View {
        ScrollView {
            VStack(spacing: Space.xxs) {
                ForEach(columnProviders) { provider in
                    providerRow(provider)
                }
            }
            .padding(Space.xs)
        }
        .frame(height: columnListHeight + 35)
    }

    private func providerRow(_ provider: ProviderModels) -> some View {
        let active = (!hasAgentColumn || shownAgent?.agentId == activeAgentId) && provider.profileId == activeProviderId
        let shown = provider.profileId == shownProvider?.profileId
        return Button {
            selectProvider(provider)
        } label: {
            HStack(spacing: Space.xs) {
                Text(verbatim: provider.profile.name)
                    .font(RiffetFont.label)
                    .foregroundStyle(provider.isUnusable && !shown ? palette.fg4 : palette.fg)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 0)
                Image(icon: "checkmark")
                    .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                    .foregroundStyle(palette.fg2)
                    .opacity(active ? 1 : 0)
                    .frame(width: Space.md)
            }
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 30)
            .background(shown ? palette.bgHover : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    // MARK: Search + Model list

    private func modelPane(entries: [ModelEntry]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            searchBar(entries: entries)
            PanelRule()
            modelList(entries: entries)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func searchBar(entries: [ModelEntry]) -> some View {
        HStack(spacing: Space.xs + Space.xxs) {
            Image(icon: "magnifyingglass")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg4)
            TextField(members.isEmpty ? LocalizedStringKey("搜索模型") : LocalizedStringKey("搜索模型或成员"), text: $query)
                .textFieldStyle(.plain)
                .font(RiffetFont.label)
                .foregroundStyle(palette.fg)
                .focused($searchFocused)
                .onSubmit {
                    if entries.indices.contains(highlightIndex) {
                        commit(entries[highlightIndex])
                    } else if !trimmedQuery.isEmpty, let member = memberMatches.first {
                        startMember?(member)
                    }
                }
                .onKeyPress(.downArrow) {
                    guard !entries.isEmpty else { return .ignored }
                    highlightIndex = (highlightIndex + 1) % entries.count
                    return .handled
                }
                .onKeyPress(.upArrow) {
                    guard !entries.isEmpty else { return .ignored }
                    highlightIndex = (highlightIndex - 1 + entries.count) % entries.count
                    return .handled
                }
            if !query.isEmpty {
                Button {
                    query = ""
                    searchFocused = true
                } label: {
                    Image(icon: "xmark.circle.fill")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg4)
                }
                .buttonStyle(IconButtonStyle(size: Space.xl))
                .tip("清除搜索")
                .accessibilityLabel("清除搜索")
            }
        }
        .padding(.horizontal, Space.md)
        .frame(height: 34)
    }

    private func modelList(entries: [ModelEntry]) -> some View {
        let grouped = sections
        let flatIndex = Dictionary(entries.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: Space.xxs) {
                    if trimmedQuery.isEmpty, let provider = shownProvider, provider.models == nil {
                        providerLoadingOrError(provider)
                    } else if entries.isEmpty {
                        emptyModelList
                    } else {
                        ForEach(grouped) { section in
                            if let title = section.title, !title.isEmpty {
                                Text(verbatim: title)
                                    .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                                    .foregroundStyle(palette.fg3)
                                    .lineLimit(1)
                                    .padding(.horizontal, Space.sm)
                                    .padding(.top, section.id == grouped.first?.id ? Space.xs : Space.sm)
                                    .padding(.bottom, Space.xxs)
                            }
                            ForEach(section.items) { entry in
                                let index = flatIndex[entry.id] ?? -1
                                modelRow(entry, highlighted: index == highlightIndex)
                                    .id(entry.id)
                            }
                        }
                    }

                    if trimmedQuery.isEmpty, hasAgentColumn, !isActiveProvider,
                       let provider = shownProvider, !entries.isEmpty,
                       let issue = provider.issue, !issue.isEmpty {
                        Text(verbatim: issue)
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, Space.sm)
                            .padding(.vertical, Space.xs)
                    }
                }
                .padding(Space.xs)
            }
            .frame(height: columnListHeight)
            .frame(maxWidth: .infinity)
            .onChange(of: highlightIndex) { _, next in
                if entries.indices.contains(next) {
                    proxy.scrollTo(entries[next].id, anchor: .center)
                }
            }
            .onAppear {
                if entries.indices.contains(highlightIndex) {
                    proxy.scrollTo(entries[highlightIndex].id, anchor: .center)
                }
            }
        }
    }

    @ViewBuilder
    private func providerLoadingOrError(_ provider: ProviderModels) -> some View {
        if let issue = provider.issue, !issue.isEmpty {
            VStack(alignment: .leading, spacing: Space.sm) {
                HStack(alignment: .top, spacing: Space.sm) {
                    Image(icon: "exclamationmark.triangle")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.danger)
                        .padding(.top, Space.xxs)
                    Text(verbatim: issue)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(Space.sm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.dangerSoft.opacity(0.45), in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))

                if let retryAction = retryAction(for: provider) {
                    Button("重试", action: retryAction)
                        .buttonStyle(ChipButtonStyle())
                }
            }
            .padding(Space.xs)
        } else {
            HStack(spacing: Space.sm) {
                Spinner(size: .mini)
                Text("正在加载…")
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
            }
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 30)
        }
    }

    @ViewBuilder
    private var emptyModelList: some View {
        if !trimmedQuery.isEmpty {
            Text("没有匹配的模型")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg3)
                .frame(maxWidth: .infinity)
                .padding(.vertical, Space.xl)
        } else if let provider = shownProvider, let issue = provider.issue, !issue.isEmpty {
            providerLoadingOrError(provider)
        } else {
            Text("没有可用模型")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg3)
                .frame(maxWidth: .infinity)
                .padding(.vertical, Space.xl)
        }
    }

    private func modelRow(_ entry: ModelEntry, highlighted: Bool) -> some View {
        let isCurrent = isSelectedEntry(entry)
        let showsUsage = isActiveEntry(entry)
        let status = showsUsage ? modelUsageStatus(usage: loaded, info: entry.info, selectedEffort: selectedEffort, isSelected: isCurrent) : nil
        let multiplier = formatCostMultiplier(value: status?.costMultiplier ?? entry.info.costMultiplier)
        return Button {
            commit(entry)
        } label: {
            HStack(spacing: Space.sm) {
                Text(verbatim: entry.isDefaultFallback ? entry.info.name : cleanLabel(value: entry.info.name))
                    .font(RiffetFont.label)
                    .foregroundStyle(isCurrent ? palette.fg : palette.fg2)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: Space.sm)
                if let status {
                    ModelStatusTags(status: status)
                }
                if let multiplier {
                    Text(verbatim: multiplier).font(RiffetFont.footnote).monospacedDigit().foregroundStyle(palette.fg3)
                        .lineLimit(1)
                        .tip(String(localized: "消耗倍率"))
                }
                Image(icon: "checkmark")
                    .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                    .foregroundStyle(palette.fg2)
                    .opacity(isCurrent ? 1 : 0)
                    .frame(width: Space.md + Space.xxs)
            }
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 30)
            .background(
                (hoveredRowId == entry.id || highlighted) ? palette.bgHover : .clear,
                in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isCurrent ? .isSelected : [])
        .onHover { entered in
            hoveredRowId = entered ? entry.id : (hoveredRowId == entry.id ? nil : hoveredRowId)
        }
    }

    // MARK: Unified Parameters + Compact Quota Footer

    private var footerSection: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            if !orderedParams.isEmpty {
                VStack(spacing: Space.xs) {
                    ForEach(orderedParams, id: \.id) { paramRow($0) }
                }
            }
            if hasAccountUsage || hasSupplement {
                VStack(alignment: .leading, spacing: Space.xs) {
                    if let account = loaded?.account, ModelAccountUsage.hasContent(account: account) {
                        ModelAccountUsage(account: account, refreshing: usageLoading)
                    }
                    ModelUsageSupplement(usage: loaded, openDetails: openDetails)
                }
            }
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm + Space.xxs)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.bgSubtle.opacity(0.5))
    }

    private func paramRow(_ param: ModelParam_) -> some View {
        let kind = paramKind(param: param)
        let title = paramTitle(param: param)
        return HStack(spacing: Space.sm) {
            Text(verbatim: title)
                .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                .foregroundStyle(palette.fg2)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: Space.sm)
            switch kind {
            case .fast, .toggle:
                Toggle(title, isOn: Binding(
                    get: { isOn(param: param) },
                    set: { applyParam(param, value: toggledValue(param: param, on: $0, fallback: nil)) }
                ))
                .toggleStyle(.riffetSwitch)
                .controlSize(.mini)
                .labelsHidden()
                .tint(palette.primary)
                .accessibilityValue(Text(verbatim: isOn(param: param) ? "On" : "Off"))
            default:
                ChoiceMenu(options: (kind == .max ? param.options : listValues(param: param)).map { option in
                    ChoiceOption(
                        title: optionLabel(param: param, value: option.value),
                        selected: param.value == option.value
                    ) { applyParam(param, value: option.value) }
                }) {
                    HStack(spacing: Space.xs) {
                        Text(verbatim: optionLabel(param: param, value: param.value)).lineLimit(1)
                        Image(icon: "chevron.down")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg4)
                    }
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg)
                    .padding(.horizontal, Space.sm)
                    .frame(height: Space.xl)
                    .contentShape(Rectangle())
                }
                .fixedSize()
                .accessibilityLabel(title)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: Space.xl + Space.xs)
    }

    // MARK: Actions

    private func selectAgent(_ group: AgentModelsGroup) {
        viewingAgentId = group.agentId
        query = ""
        highlightIndex = 0
        let target: ProviderModels? = if group.agentId == activeAgentId,
                                         let inForce = group.providers.first(where: { $0.profileId == activeProviderId }) {
            inForce
        } else {
            group.providers.first(where: { $0.profileId == group.preferredProviderId && !$0.isUnusable })
                ?? group.providers.first(where: { !$0.isUnusable })
                ?? group.providers.first(where: { $0.profileId == group.preferredProviderId })
                ?? group.providers.first
        }
        viewingProviderId = target?.profileId
        if let target {
            previewAgentProvider?(group.agentId, target.profileId)
            if !target.isUnusable, (group.agentId != activeAgentId || target.profileId != activeProviderId) {
                selectAgentProvider?(group.agentId, target.profileId)
            }
        }
    }

    private func selectProvider(_ provider: ProviderModels) {
        viewingProviderId = provider.profileId
        query = ""
        highlightIndex = 0
        if hasAgentColumn, let agentId = shownAgent?.agentId {
            previewAgentProvider?(agentId, provider.profileId)
            if !provider.isUnusable, (agentId != activeAgentId || provider.profileId != activeProviderId) {
                selectAgentProvider?(agentId, provider.profileId)
            }
        }
    }

    private func retryAction(for provider: ProviderModels) -> (() -> Void)? {
        if hasAgentColumn, let agentId = shownAgent?.agentId, let retryAgentProvider {
            return { retryAgentProvider(agentId, provider.profileId) }
        }
        if let retryProvider {
            return { retryProvider(provider.profileId) }
        }
        return nil
    }

    private func isActiveEntry(_ entry: ModelEntry) -> Bool {
        if hasAgentColumn {
            let agentMatches = entry.agentId == activeAgentId
            let providerMatches = entry.provider?.profileId == activeProviderId || activeProviderId == nil
            return agentMatches && providerMatches
        }
        if providers.count > 1 {
            return entry.provider?.profileId == activeProviderId
        }
        return true
    }

    private func isSelectedEntry(_ entry: ModelEntry) -> Bool {
        guard isActiveEntry(entry) else { return false }
        if entry.isDefaultFallback { return resolved.model.isEmpty }
        return entry.info.value == resolved.model
    }

    private func commit(_ entry: ModelEntry) {
        if isSelectedEntry(entry) { return }
        if hasAgentColumn, let agentId = entry.agentId, let chooseAgentModel {
            let targetCatalog = entry.provider?.models ?? []
            let profileId = entry.provider?.profileId
            let value = entry.isDefaultFallback
                ? ""
                : pickedModelSelection(
                    catalog: targetCatalog,
                    model: entry.info.value,
                    current: resolved.params,
                    remembered: entry.provider?.rememberedModel
                )
            chooseAgentModel(agentId, profileId, value)
            query = ""
            return
        }
        let targetCatalog = entry.provider?.models ?? catalog
        let targetProviderId = entry.provider?.profileId
        let value = pickedModelSelection(
            catalog: targetCatalog,
            model: entry.info.value,
            current: resolved.params,
            remembered: remembered[targetProviderId ?? activeProviderId ?? ""]
        )
        if let targetProviderId, targetProviderId != activeProviderId, let chooseInProvider {
            chooseInProvider(targetProviderId, value)
        } else {
            choose(value)
        }
        query = ""
    }

    private func applyParam(_ param: ModelParam_, value: String) {
        choose(selectionWithParam(catalog: activeModels, currentSelection: selection ?? resolved.model, paramId: param.id, value: value))
    }

    private func syncDefaultHighlight(entries: [ModelEntry]) {
        if let idx = entries.firstIndex(where: { isSelectedEntry($0) }) {
            highlightIndex = idx
        } else {
            highlightIndex = 0
        }
    }

    private static func order(_ param: ModelParam_) -> Int {
        switch paramKind(param: param) {
        case .effort: 0
        case .toggle: 1
        case .select: 2
        case .fast: 3
        case .max: 4
        }
    }
}
