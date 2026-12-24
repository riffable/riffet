import AppKit
import SwiftUI
import RiffetKit

/// Persisted per-mention model selection and recent `@Agent`/`@成员` recency order.
/// Mirrors `readRememberedAgentMentionModel` / `rememberAgentMentionModel` in `agentMentions.tsx`.
@MainActor
enum RememberedAgentMentionStore {
    struct Choice: Codable, Equatable {
        var backendProfileId: String?
        var model: String?
    }

    private static let modelKey = "riffet.agentMentionModel.v1"
    private static let recentKey = "riffet.agentMentionRecent.v1"
    private static let modelCap = 32
    private static let recentCap = 24

    private static func scopeKey(serverKey: String, backendId: String) -> String {
        "\(serverKey):\(backendId)"
    }

    private static func readModelEntries() -> [(key: String, value: Choice)] {
        guard let data = AppStateDefaults.data(forKey: modelKey),
              let decoded = try? JSONDecoder().decode([StoredChoice].self, from: data) else { return [] }
        return decoded.map { ($0.key, Choice(backendProfileId: $0.backendProfileId, model: $0.model)) }
    }

    private struct StoredChoice: Codable {
        let key: String
        let backendProfileId: String?
        let model: String?
    }

    static func read(serverKey: String, backendId: String, backends: [NativeBackendCatalogEntry]) -> Choice? {
        let target = scopeKey(serverKey: serverKey, backendId: backendId)
        guard let saved = readModelEntries().first(where: { $0.key == target })?.value else { return nil }
        let entry = backends.first { $0.agent == backendId }
        let profile = saved.backendProfileId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let validProfile: String? = if let profile, !profile.isEmpty {
            entry == nil || entry?.profiles.contains(where: { $0.id == profile }) == true ? profile : nil
        } else {
            nil
        }
        // Drop a model tied to a profile that no longer exists so the mention falls back cleanly.
        if let profile, !profile.isEmpty, validProfile == nil { return nil }
        let model = saved.model?.trimmingCharacters(in: .whitespacesAndNewlines)
        let validModel = model?.isEmpty == false ? model : nil
        guard validProfile != nil || validModel != nil else { return nil }
        return Choice(backendProfileId: validProfile, model: validModel)
    }

    static func save(serverKey: String, backendId: String, choice: Choice) {
        let target = scopeKey(serverKey: serverKey, backendId: backendId)
        var entries = readModelEntries().filter { $0.key != target }
        let profile = choice.backendProfileId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = choice.model?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanProfile = profile?.isEmpty == false ? profile : nil
        let cleanModel = model?.isEmpty == false ? model : nil
        if cleanProfile != nil || cleanModel != nil {
            entries.append((target, Choice(backendProfileId: cleanProfile, model: cleanModel)))
        }
        if entries.count > modelCap { entries = Array(entries.suffix(modelCap)) }
        let payload = entries.map { StoredChoice(key: $0.key, backendProfileId: $0.value.backendProfileId, model: $0.value.model) }
        if let data = try? JSONEncoder().encode(payload) {
            AppStateDefaults.set(data, forKey: modelKey)
        }
    }

    static func recentKeys(serverKey: String) -> [String] {
        AppStateDefaults.stringArray(forKey: "\(recentKey)|\(serverKey)") ?? []
    }

    static func recordRecent(serverKey: String, key: String) {
        var list = recentKeys(serverKey: serverKey).filter { $0 != key }
        list.insert(key, at: 0)
        if list.count > recentCap { list = Array(list.prefix(recentCap)) }
        AppStateDefaults.set(list, forKey: "\(recentKey)|\(serverKey)")
    }
}

/// Snapshot driving inline `/command`, `/skill`, and `@mention` highlights in `ComposerTextView`.
struct ComposerHighlightSpec: Equatable {
    let mentions: [AgentMention]
    let slashItems: [NativeSlashItem]
    let inlineSkills: Bool
    let paletteRevision: String

    var mentionLabels: [String] {
        mentions.map { agentMentionLabel(mention: $0, fallbackLabel: nil) }
    }
}

/// Builds and presents the drawn model & parameter menu anchored right at an inline `@Agent` chevron.
@MainActor
enum AgentMentionModelMenu {
    static func present(
        mention: AgentMention,
        workbench: Workbench,
        projectId: String?,
        anchorRect: NSRect,
        in view: NSView,
        onSelect: @escaping (AgentMention) -> Void
    ) {
        let serverKey = workbench.mentionServerKey
        let backendId = mention.backendId
        let backendEntry = workbench.agents(for: projectId).first { $0.agent == backendId }
        let profiles = backendEntry?.profiles ?? []
        let activeProfileId = mention.backendProfileId
            ?? profiles.first(where: { $0.isDefault?.boolValue == true })?.id
            ?? profiles.first?.id
        let cachedEntry = workbench.catalogs.cached(backendId, profileId: activeProfileId, projectId: projectId) ?? backendEntry

        Task { @MainActor in
            let loadedEntry: NativeBackendCatalogEntry?
            if let cachedEntry, !cachedEntry.models.isEmpty {
                loadedEntry = cachedEntry
            } else {
                loadedEntry = (try? await workbench.catalogs.loadCatalog(backendId, profileId: activeProfileId, projectId: projectId, reload: false)) ?? cachedEntry
            }
            guard view.window != nil else { return }
            let menu = buildMenu(
                mention: mention,
                entry: loadedEntry,
                profiles: profiles,
                activeProfileId: activeProfileId,
                serverKey: serverKey,
                onSelect: onSelect
            )
            menu.popUpStyled(at: NSPoint(x: anchorRect.minX, y: anchorRect.maxY + Space.xs), in: view, aboveAnchor: true)
        }
    }

    private static func buildMenu(
        mention: AgentMention,
        entry: NativeBackendCatalogEntry?,
        profiles: [NativeBackendProfile],
        activeProfileId: String?,
        serverKey: String,
        onSelect: @escaping (AgentMention) -> Void
    ) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let models = entry?.models ?? []
        let isAuto = mention.model == nil && mention.backendProfileId == nil

        func commit(profileId: String?, model: String?) {
            RememberedAgentMentionStore.save(
                serverKey: serverKey,
                backendId: mention.backendId,
                choice: .init(backendProfileId: profileId, model: model)
            )
            onSelect(AgentMention(
                backendId: mention.backendId,
                backendProfileId: profileId,
                model: model,
                memberId: mention.memberId,
                label: mention.label
            ))
        }

        let headerTitle = entry?.label ?? backendLabel(mention.backendId)
        menu.addItem(.sectionHeader(title: headerTitle))

        let autoItem = MenuAction.item(String(localized: "自动")) {
            commit(profileId: nil, model: nil)
        }
        autoItem.subtitle = String(localized: "由调用方选择模型与参数")
        autoItem.state = isAuto ? .on : .off
        menu.addItem(autoItem)

        if profiles.count > 1 {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: String(localized: "提供商")))
            for profile in profiles {
                let id = profile.id
                let item = MenuAction.item(profile.name) {
                    commit(profileId: id, model: mention.model)
                }
                item.state = (mention.backendProfileId ?? activeProfileId) == id && !isAuto ? .on : .off
                menu.addItem(item)
            }
        }

        if !models.isEmpty {
            let resolved = resolveModelSelection(catalog: models, selection: mention.model)
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: String(localized: "模型")))
            for info in models {
                let value = info.value
                let item = MenuAction.item(info.name) {
                    let next = catalogSelection(catalog: models, model: value, overrides: resolved.params, preferredParam: nil)
                    commit(profileId: mention.backendProfileId ?? activeProfileId, model: next)
                }
                if let window = info.contextWindow?.int64Value, window > 0 {
                    item.subtitle = "\(SlashCardBuilder.compactTokens(window)) ctx"
                }
                item.state = mention.model != nil && resolved.model == value ? .on : .off
                menu.addItem(item)
            }

            if let selectedModel = mention.model {
                let params = catalogParams(catalog: models, model: resolved.model, overrides: resolved.params)
                if !params.isEmpty {
                    menu.addItem(.separator())
                    menu.addItem(.sectionHeader(title: String(localized: "参数")))
                    for param in params {
                        let sub = NSMenu()
                        sub.autoenablesItems = false
                        for option in param.options {
                            let optionValue = option.value
                            let optionItem = MenuAction.item(option.label) {
                                var nextParams = resolved.params
                                nextParams[param.id] = optionValue
                                let next = catalogSelection(catalog: models, model: resolved.model, overrides: nextParams, preferredParam: param.id)
                                commit(profileId: mention.backendProfileId ?? activeProfileId, model: next)
                            }
                            optionItem.state = param.value == optionValue ? .on : .off
                            sub.addItem(optionItem)
                        }
                        let parent = NSMenuItem(title: param.name, action: nil, keyEquivalent: "")
                        parent.submenu = sub
                        let currentLabel = param.options.first { $0.value == param.value }?.label
                        parent.subtitle = currentLabel ?? selectedModel
                        menu.addItem(parent)
                    }
                }
            }
        }
        return menu
    }
}

/// Builds capability-aligned workbench `/` quick commands and runs them for the open conversation.
@MainActor
enum WorkbenchSlashCommands {
    static func actions(workbench: Workbench, session: Session?, catalog: NativeBackendCatalogEntry?, slash: NativeSlashCatalog?, working: Bool) -> [WorkbenchSlashAction] {
        guard let session else { return [] }
        let quickChat = session.agentID == AgentDirectory.quickChat
        let assistant = workbench.isAssistantSession(session)
        let archived = session.archivedAt != nil
        let caps = catalog?.capabilities
        let planId = slash?.slashPolicy?.planMode ?? caps?.slashPolicy?.planMode ?? "plan"
        let hasPlanMode = caps?.supportsModeSelection == true && caps?.modes.contains(where: { $0.id == planId }) == true
        let canDiscuss = !quickChat && !archived && caps?.supportsDiscussion?.boolValue == true
        let canHandoff = !working && !quickChat && !assistant && !archived && session.handedOffTo == nil
        let supportsUsage = !quickChat && caps?.supportsUsage?.boolValue != false
        let supportsMcp = !quickChat && !session.projectId.isEmpty && caps?.supportsMcpQuery?.boolValue != false
        let hasGoal = session.goal != nil || slash?.items.contains(where: { $0.goal != nil && !$0.isSkill }) == true

        return [
            WorkbenchSlashAction(name: "side", description: String(localized: "在侧边讨论"), hint: String(localized: "[问题]"), query: false, enabled: canDiscuss),
            WorkbenchSlashAction(name: "btw", description: String(localized: "在侧边讨论"), hint: String(localized: "[问题]"), query: false, enabled: canDiscuss),
            WorkbenchSlashAction(name: "plan", description: String(localized: "进入计划模式"), hint: "[off | task]", query: false, enabled: !working && hasPlanMode && !archived),
            WorkbenchSlashAction(name: "handoff", description: String(localized: "交接会话…"), hint: nil, query: false, enabled: canHandoff),
            WorkbenchSlashAction(name: "context", description: String(localized: "上下文用量"), hint: nil, query: true, enabled: !quickChat),
            WorkbenchSlashAction(name: "usage", description: String(localized: "账号额度"), hint: nil, query: true, enabled: supportsUsage),
            WorkbenchSlashAction(name: "status", description: String(localized: "会话状态"), hint: nil, query: true, enabled: true),
            WorkbenchSlashAction(name: "mcp", description: String(localized: "MCP 服务"), hint: nil, query: true, enabled: supportsMcp),
            WorkbenchSlashAction(name: "skills", description: String(localized: "会话技能"), hint: nil, query: true, enabled: !quickChat),
            WorkbenchSlashAction(name: "help", description: String(localized: "可用命令"), hint: nil, query: true, enabled: true),
            WorkbenchSlashAction(name: "goal", description: String(localized: "查看或设置目标"), hint: nil, query: true, enabled: hasGoal),
        ]
    }

    static func mergedItems(workbench: Workbench, session: Session?, catalog: NativeBackendCatalogEntry?, slash: NativeSlashCatalog?, working: Bool) -> [NativeSlashItem] {
        let local = actions(workbench: workbench, session: session, catalog: catalog, slash: slash, working: working)
        return mergeWorkbenchSlashItems(catalog: slash, actions: local)
    }

    /// Executes a local workbench `/` command when applicable; returns `true` if handled locally.
    static func handle(
        text: String,
        workbench: Workbench,
        composer: ComposerModel,
        slash: NativeSlashCatalog?,
        working: Bool,
        sendPrompt: @escaping (_ prompt: String) -> Void
    ) -> Bool {
        guard let session = workbench.selected,
              let parsed = parseLeadingSlashCommand(text: text) else { return false }
        let name = parsed.name
        let args = parsed.args
        let catalog = workbench.catalogs.cached(for: session)
        let caps = catalog?.capabilities
        let providerEntry = slash?.items.first { $0.name == name }

        // Provider skills or file-backed commands always belong to the backend.
        if providerEntry?.isSkill == true || providerEntry?.path != nil { return false }

        // Query commands with arguments pass through to the CLI when the provider accepts them.
        let queryNames: Set<String> = ["context", "usage", "status", "mcp", "skills", "help", "goal"]
        if queryNames.contains(name) {
            if !args.isEmpty { return false }
            if providerEntry?.result == "conversation", name != "goal" { return false }
            let enabled = actions(workbench: workbench, session: session, catalog: catalog, slash: slash, working: working)
                .first { $0.name == name }?.enabled ?? false
            guard enabled else {
                composer.notice = String(localized: "当前会话无法使用 /\(name)")
                return true
            }
            composer.clear()
            composer.flushDraft()
            workbench.callSplit.openSlashCard(name: name, in: workbench, session: session, catalog: catalog, slash: slash)
            return true
        }

        switch name {
        case "handoff":
            guard args.isEmpty else {
                composer.notice = String(localized: "这条命令不接受参数")
                return true
            }
            let enabled = actions(workbench: workbench, session: session, catalog: catalog, slash: slash, working: working)
                .first { $0.name == "handoff" }?.enabled ?? false
            guard enabled else {
                composer.notice = String(localized: "当前会话无法使用 /\(name)")
                return true
            }
            composer.clear()
            composer.flushDraft()
            workbench.callSplit.handoffSessionId = session.id
            return true

        case "plan":
            let planId = slash?.slashPolicy?.planMode ?? caps?.slashPolicy?.planMode ?? "plan"
            let hasPlan = caps?.supportsModeSelection == true && caps?.modes.contains(where: { $0.id == planId }) == true
            guard !working, hasPlan, session.archivedAt == nil else {
                composer.notice = String(localized: "当前会话无法使用 /\(name)")
                return true
            }
            let defaultMode = caps?.defaultMode ?? caps?.modes.first(where: { $0.id != planId })?.id ?? "agent"
            let targetMode = args == "off" ? defaultMode : planId
            if args == "off", targetMode == planId {
                composer.notice = String(localized: "请在权限菜单中选择工作模式")
                return true
            }
            if !args.isEmpty, args != "off", parseLeadingSlashCommand(text: args) != nil {
                composer.notice = String(localized: "请先切换到计划模式，再单独发送命令")
                return true
            }
            Task { @MainActor in
                await workbench.setMode(targetMode, for: session.id)
                if args.isEmpty || args == "off" {
                    composer.clear()
                    composer.flushDraft()
                    workbench.notice = SessionNotice(
                        sessionId: session.id,
                        text: targetMode == planId ? String(localized: "已进入计划模式") : String(localized: "已退出计划模式")
                    )
                } else {
                    composer.replace(text: args, caret: (args as NSString).length)
                    sendPrompt(args)
                }
            }
            return true

        case "side", "btw":
            let enabled = actions(workbench: workbench, session: session, catalog: catalog, slash: slash, working: working)
                .first { $0.name == name }?.enabled ?? false
            guard enabled else {
                composer.notice = String(localized: "当前会话无法使用 /\(name)")
                return true
            }
            let question = args.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !question.isEmpty else {
                composer.notice = String(localized: "请输入要在侧边讨论的问题")
                return true
            }
            guard let answer = workbench.timeline.last(where: { item in
                guard let assistant = item as? TimelineItemAssistant else { return false }
                return assistant.text.rangeOfCharacter(from: .alphanumerics) != nil
            }) as? TimelineItemAssistant else {
                composer.notice = String(localized: "还没有可供讨论的回答")
                return true
            }
            let messageId = answer.event.nativeId ?? answer.event.projectionKey
            let exact = String(answer.text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(240))
            let anchor = MarkAnchor(
                messageId: messageId,
                aliases: answer.event.nativeAliases,
                runId: answer.event.base.runId,
                nativeTurnId: nil,
                sequence: KotlinLong(value: answer.event.base.sequence),
                generation: workbench.history?.generation
            )
            let quote = MarkQuote(exact: exact, prefix: "", suffix: "", start: nil, end: nil)
            let body = DiscussionCreateInput(
                anchor: anchor,
                quote: quote,
                clientSessionId: UUID().uuidString,
                commandId: UUID().uuidString,
                text: question,
                model: nil
            )
            composer.clear()
            composer.flushDraft()
            Task { @MainActor in
                do {
                    guard let api = workbench.host.api else { return }
                    let created = try await api.createDiscussion(sessionId: session.id, body: body)
                    workbench.openCall(sessionId: created.session.id)
                } catch {
                    composer.notice = error.riffetMessage
                }
            }
            return true

        default:
            return false
        }
    }
}

/// Pure helper isolating `@` mention candidate ranking, grouping, and selection handling from `ComposerView`.
@MainActor
enum ComposerMentionResolver {
    static func supportsAgentMentions(workbench: Workbench?) -> Bool {
        guard let workbench, let session = workbench.selected, session.agentID != AgentDirectory.quickChat else { return false }
        if workbench.isRemoteSession(session) && session.agentMemberId != nil { return false }
        let caps = workbench.catalogs.cached(for: session)?.capabilities
        return caps?.supportsRiffetTools == true || session.agentMemberId != nil
    }

    static func groups(
        query: String,
        workbench: Workbench?,
        sessions: [Session],
        files: [FileEntry]
    ) -> [ComposerMentionGroup] {
        let recent = workbench.map { RememberedAgentMentionStore.recentKeys(serverKey: $0.mentionServerKey) } ?? []
        let allAgents: [AgentMentionCandidate] = if supportsAgentMentions(workbench: workbench), let workbench {
            agentMentionCandidates(
                backends: workbench.agents(for: workbench.currentProjectId),
                members: workbench.isRemoteProject(workbench.currentProject) ? [] : workbench.sortedTeamMembers,
                currentMemberId: workbench.selected?.agentMemberId
            )
        } else {
            []
        }
        let rankedMembers = rankAgentMentionCandidates(candidates: allAgents.filter(\.isMember), query: query, recentKeys: recent)
        let rankedAgents = rankAgentMentionCandidates(candidates: allAgents.filter { !$0.isMember }, query: query, recentKeys: recent)
        let memberTier: Int32 = rankedMembers.first.map { query.isEmpty ? AgentMentionRulesKt.MENTION_TIER_NONE : mentionAgentTier(candidate: $0, query: query) } ?? -1
        let agentTier: Int32 = rankedAgents.first.map { query.isEmpty ? AgentMentionRulesKt.MENTION_TIER_NONE : mentionAgentTier(candidate: $0, query: query) } ?? -1
        let sessionTier: Int32 = sessions.first.map { query.isEmpty ? AgentMentionRulesKt.MENTION_TIER_NONE : max(mentionNameTier(name: $0.shownTitle, query: query.lowercased()), AgentMentionRulesKt.MENTION_TIER_SECONDARY) } ?? -1
        let fileTier: Int32 = files.first.map { query.isEmpty ? AgentMentionRulesKt.MENTION_TIER_NONE : mentionFileTier(fileName: $0.name, query: query) } ?? -1

        let order = orderMentionGroupKinds(memberTier: memberTier, agentTier: agentTier, sessionTier: sessionTier, fileTier: fileTier)
        var groups: [ComposerMentionGroup] = []
        var offset = 0
        for kind in order {
            let rows: [ComposerMentionRow] = switch kind {
            case .member: rankedMembers.map { .member($0) }
            case .agent: rankedAgents.map { .agent($0) }
            case .session: sessions.map { .session($0) }
            case .file: files.map { .file($0) }
            }
            guard !rows.isEmpty else { continue }
            groups.append(ComposerMentionGroup(kind: kind, rows: rows, startIndex: offset))
            offset += rows.count
        }
        return groups
    }

    static func applyPick(
        row: ComposerMentionRow,
        start: Int,
        model: ComposerModel,
        features: ComposerFeatures,
        workbench: Workbench?
    ) {
        let ns = model.text as NSString
        let replaceRange = NSRange(location: start, length: max(0, model.caret - start))
        switch row {
        case let .member(candidate):
            let mention = AgentMention(backendId: candidate.backendId, backendProfileId: nil, model: nil, memberId: candidate.member?.id, label: candidate.label)
            let insert = "@\(candidate.label) "
            model.addAgentMention(mention)
            if let workbench { RememberedAgentMentionStore.recordRecent(serverKey: workbench.mentionServerKey, key: candidate.key) }
            model.replace(text: ns.replacingCharacters(in: replaceRange, with: insert), caret: start + (insert as NSString).length)
        case let .agent(candidate):
            let remembered = workbench.flatMap { RememberedAgentMentionStore.read(serverKey: $0.mentionServerKey, backendId: candidate.backendId, backends: $0.agents(for: $0.currentProjectId)) }
            let mention = AgentMention(backendId: candidate.backendId, backendProfileId: remembered?.backendProfileId, model: remembered?.model, memberId: nil, label: candidate.label)
            let insert = "@\(candidate.label)\(AgentMentionRulesKt.AGENT_PICKER_SLOT) "
            model.addAgentMention(mention)
            if let workbench { RememberedAgentMentionStore.recordRecent(serverKey: workbench.mentionServerKey, key: candidate.key) }
            model.replace(text: ns.replacingCharacters(in: replaceRange, with: insert), caret: start + (insert as NSString).length)
        case let .session(session):
            features.addSessionReference?(session)
            model.replace(text: ns.replacingCharacters(in: replaceRange, with: ""), caret: start)
        case let .file(file):
            features.addReference?(file.path)
            model.replace(text: ns.replacingCharacters(in: replaceRange, with: ""), caret: start)
        }
    }
}
