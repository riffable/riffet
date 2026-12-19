import SwiftUI
import RiffetKit

// Team members on the phone (docs/TEAM.md, mobile.md §9.12): what the 团队 tab, a member's pages and the
// conversation share. `Workbench.teamMembers` is nil when the server has none: every page then keeps the
// single 个人助理 it had before.

extension Workbench {
    /// Nil while the server declares no team members; else every active member, the default one included.
    var teamMembers: [AgentMember]? { list.teamMembers }
    func member(_ id: String) -> AgentMember? { list.teamMembers?.first { $0.id == id } }
    /// The member a conversation belongs to; nil for an ordinary one.
    func member(of session: Session) -> AgentMember? {
        guard let members = list.teamMembers else { return nil }
        return memberOf(session: session, projects: list.projects, members: members)
    }
    func project(of member: AgentMember) -> Project? { project(member.projectId) }
    /// The bound project's name of a `project` member, for the caption after its name.
    func boundProjectName(_ member: AgentMember) -> String? {
        guard member.scope.kind == "project" else { return nil }
        return project(member.scope.projectIds?.first ?? member.projectId)?.name
    }
    /// The Agents a member may run on, whatever its scope: the standing-member set (the server refuses the others).
    var memberBackends: [NativeBackendCatalogEntry] { backends.filter { AssistantKt.isStandingMemberAgent(entry: $0) } }
    func backend(wire: String?) -> NativeBackendId? {
        guard let wire else { return nil }
        return backends.first { $0.agent == wire.lowercased() }.flatMap { AgentID.builtin($0.agent) }
    }
    /// The settings a member's composer reads its opening model from: its saved choice in the Agent's place.
    func memberSettings(_ member: AgentMember) -> AppSettings? {
        guard let settings else { return nil }
        let offered = memberBackends
        if let target = member.target, target.backendId == "traex", !offered.contains(where: { $0.agent == "traex" }) {
            return settings.withAssistantChoice(choice: AssistantChoice(backendId: .traex, profileId: target.profileId, model: target.model))
        }
        let saved = member.target?.backendId.flatMap { wire in offered.first { $0.agent == wire } }
        guard let chosen = saved ?? offered.first(where: { $0.available }) ?? offered.first else { return settings }
        let kept = chosen.agent == saved?.agent && (member.target?.profileId == nil || chosen.profiles.contains { $0.id == member.target?.profileId })
        return settings.withAssistantChoice(choice: AssistantChoice.companion.of(agentId: chosen.agent, profileId: kept ? member.target?.profileId : nil,
                                                                                model: kept ? member.target?.model : nil))
    }

    func setPinned(_ member: AgentMember, _ pinned: Bool) async {
        guard let api else { return }
        do { store.applyTeamMember(member: try await api.setTeamMemberPinned(id: member.id, pinned: pinned)) }
        catch is CancellationError {} catch { RiffetToastCenter.shared.error(error.riffetMessage) }
    }
    /// True when it is archived.
    @discardableResult func archive(_ member: AgentMember) async -> Bool {
        guard let api else { return false }
        do { store.applyTeamMember(member: try await api.archiveTeamMember(id: member.id)); return true }
        catch is CancellationError { return false } catch { RiffetToastCenter.shared.error(error.riffetMessage); return false }
    }
    /// True when it is gone.
    func delete(_ member: AgentMember) async -> Bool {
        guard let api else { return false }
        do { try await api.deleteTeamMember(id: member.id); store.removeTeamMember(id: member.id); return true }
        catch is CancellationError { return false } catch { RiffetToastCenter.shared.error(error.riffetMessage); return false }
    }
    /// `send` with the members and Agents the message `@`-mentions, on every path: a plain send, an interrupt, the queue.
    func sendMentioning(_ text: String, attachments: [Attachment], context: [PromptContextReference], agents: [AgentMention], interrupt: Bool = false, enqueue: Bool = false, onStored: (() -> Void)? = nil) async -> Bool {
        do { return try await store.sendMentioning(text: text, attachments: attachments, context: context, agents: agents, interrupt: interrupt, enqueue: enqueue, onStored: onStored).boolValue }
        catch { self.error = error.riffetMessage; return false }
    }
}

/// How a page of the 团队 stack opens a conversation or leaves a member that is gone. Refreshed on each pass of
/// the root and handed down as the same object, so a closure change does not redraw every page.
final class TeamNavigator {
    var open: (String) -> Void = { _ in }
    var popToRoot: () -> Void = {}
    var switchMember: (String) -> Void = { _ in }
}

private struct TeamNavigatorKey: EnvironmentKey { static let defaultValue = TeamNavigator() }
extension EnvironmentValues {
    var teamNavigator: TeamNavigator {
        get { self[TeamNavigatorKey.self] }
        set { self[TeamNavigatorKey.self] = newValue }
    }
}

/// A member's circle: the picture, its emoji, or for the default member without either a machine glyph, on the
/// active surface. No outer ring (DECISIONS 2026-11-17).
struct MemberAvatarView: View {
    let workbench: Workbench
    let member: AgentMember?
    var size: CGFloat = RiffetMetrics.avatar
    @Environment(\.palette) private var palette

    var body: some View {
        if let member, let url = workbench.api?.memberAvatarUrl(member: member).flatMap(URL.init(string:)) {
            OwnerAvatarView(workbench: workbench, owner: nil, size: size, url: url)
        } else {
            ZStack {
                Circle().fill(palette.bgActive)
                if let emoji = member?.avatar?.value, member?.avatar?.kind == "emoji", !emoji.isEmpty {
                    Text(emoji).font(.system(size: size * 0.5))
                } else {
                    Image(systemName: "cpu").font(.system(size: size * 0.46)).foregroundStyle(palette.fg2)
                }
            }
            .frame(width: size, height: size)
            .accessibilityHidden(true)
        }
    }
}

/// A page title of a member: its small avatar, its name, and after it the bound project in caption size.
struct MemberBarTitle: View {
    let workbench: Workbench
    let member: AgentMember
    var status: String? = nil
    @Environment(\.palette) private var palette
    var body: some View {
        HStack(spacing: 8) {
            MemberAvatarView(workbench: workbench, member: member, size: 24)
            VStack(spacing: 0) {
                HStack(spacing: 6) {
                    Text(member.name).riffetFont(.barTitle).foregroundStyle(palette.fg).lineLimit(1)
                    if let project = workbench.boundProjectName(member) { Text(project).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
                }
                if let status, !status.isEmpty { Text(status).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// The row's clock: today the time, yesterday its name, within a week the weekday, else month/day.
func sessionRowTime(_ iso: String) -> String {
    guard let date = ServerTime.date(iso) else { return "" }
    let calendar = Calendar.current
    if calendar.isDateInToday(date) { return date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLocalization.shared.locale)) }
    if calendar.isDateInYesterday(date) { return String(localized: "昨天", bundle: .riffet) }
    if date >= calendar.date(byAdding: .day, value: -6, to: calendar.startOfDay(for: .now))! { return date.formatted(.dateTime.weekday(.abbreviated).locale(AppLocalization.shared.locale)) }
    let parts = calendar.dateComponents([.month, .day], from: date)
    return "\(parts.month ?? 0)/\(parts.day ?? 0)"
}

/// The small warning-outlined tag of a conversation that waits for the reader.
struct WaitingTag: View {
    @Environment(\.palette) private var palette
    var body: some View {
        Text(String(localized: "待确认", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.warning).lineLimit(1)
            .padding(.horizontal, RiffetMetrics.rowRadius - 2).frame(minHeight: 20)
            .overlay(Capsule().strokeBorder(palette.warning, lineWidth: 1))
    }
}

/// The one mark at the end of a conversation's row, the most urgent.
struct MemberMark: View {
    let mark: MemberRowMark
    @Environment(\.palette) private var palette
    var body: some View {
        switch mark {
        case .waiting: WaitingTag()
        case .running: ProgressView().controlSize(.small)
        case .unread: RiffetStatusDot(state: .unread)
        default: EmptyView()
        }
    }
}

// MARK: - Mentions

/// What the `@` menu of a conversation offers besides files and sessions: the other members, then the Agents.
/// Uses KMP `AgentMentionRulesKt` so ranking, boundary rules, and picker slots match Android and macOS.
struct MentionOptions {
    let members: [AgentMember]
    let agents: [NativeBackendCatalogEntry]
    let candidates: [AgentMentionCandidate]
    /// The Agent a member without a saved one runs on.
    let fallback: String
    let serverKey: String

    /// Nil without team members and without available non-chat agents, or in a quick chat.
    @MainActor static func make(workbench: Workbench, session: Session) -> MentionOptions? {
        guard session.agentID != AgentID.chat else { return nil }
        let own = workbench.member(of: session)?.id
        let allMembers = workbench.teamMembers ?? []
        let candidates = AgentMentionRulesKt.agentMentionCandidates(
            backends: workbench.backends,
            members: allMembers,
            currentMemberId: own
        )
        guard !candidates.isEmpty else { return nil }
        let fallback = AssistantKt.assistantStartAgent(catalog: workbench.backends) ?? "claude"
        return MentionOptions(
            members: sortTeamMembers(members: allMembers).filter { $0.id != own },
            agents: workbench.backends.filter { $0.available && $0.agent != AgentID.chat },
            candidates: candidates,
            fallback: fallback,
            serverKey: workbench.api?.baseUrl ?? ""
        )
    }

    func rankedMembers(query: String) -> [AgentMember] {
        let recent = MentionRecencyStore.recentKeys(serverKey: serverKey)
        return AgentMentionRulesKt.rankAgentMentionCandidates(
            candidates: candidates.filter { $0.isMember },
            query: query,
            recentKeys: recent
        ).compactMap { $0.member }
    }

    func rankedAgents(query: String) -> [NativeBackendCatalogEntry] {
        let recent = MentionRecencyStore.recentKeys(serverKey: serverKey)
        let byId = Dictionary(uniqueKeysWithValues: agents.map { ($0.agent, $0) })
        return AgentMentionRulesKt.rankAgentMentionCandidates(
            candidates: candidates.filter { !$0.isMember },
            query: query,
            recentKeys: recent
        ).compactMap { byId[$0.backendId] }
    }

    func mention(_ member: AgentMember) -> AgentMention {
        MentionRecencyStore.record(serverKey: serverKey, key: "member:\(member.id)")
        return AgentMention(backendId: member.target?.backendId ?? fallback, backendProfileId: nil, model: nil, memberId: member.id, label: member.name)
    }
    func mention(_ agent: NativeBackendCatalogEntry) -> AgentMention {
        MentionRecencyStore.record(serverKey: serverKey, key: "agent:\(agent.agent)")
        return AgentMention(backendId: agent.agent, backendProfileId: nil, model: nil, memberId: nil, label: agent.label)
    }
}

private enum MentionRecencyStore {
    private static let keyPrefix = "riffet.mention-recency|"
    static func recentKeys(serverKey: String) -> [String] {
        UserDefaults.standard.stringArray(forKey: keyPrefix + serverKey) ?? []
    }
    static func record(serverKey: String, key: String) {
        var next = recentKeys(serverKey: serverKey).filter { $0 != key }
        next.insert(key, at: 0)
        if next.count > 20 { next = Array(next.prefix(20)) }
        UserDefaults.standard.set(next, forKey: keyPrefix + serverKey)
    }
}

extension MessageDraft {
    /// The mentions whose `@name` is still written in the text (via KMP `activeMentionsInText`).
    func liveMentions() -> [AgentMention] {
        let clean = AgentMentionRulesKt.stripAgentPickerSlots(text: text)
        return AgentMentionRulesKt.activeMentionsInText(text: clean, mentions: mentions)
    }
    /// Backspace inside any `@mention` (suffix or mid-text) removes the entire mention token cleanly.
    func trimMention(from old: String, to new: String) {
        let oldUtf16 = old.utf16
        let newUtf16 = new.utf16
        guard !mentions.isEmpty, newUtf16.count < oldUtf16.count else { return }
        var diffStart = 0
        var oi = oldUtf16.startIndex
        var ni = newUtf16.startIndex
        while oi < oldUtf16.endIndex && ni < newUtf16.endIndex && oldUtf16[oi] == newUtf16[ni] {
            diffStart += 1
            oi = oldUtf16.index(after: oi)
            ni = newUtf16.index(after: ni)
        }
        let labels = mentions.map { AgentMentionRulesKt.agentMentionLabel(mention: $0, fallbackLabel: nil) }
        let ranges = AgentMentionRulesKt.mentionRanges(text: old, labels: labels)
        guard let hit = ranges.first(where: { diffStart >= Int($0.start) && diffStart < Int($0.end) }) else { return }
        let utf16Len = oldUtf16.count
        let startOffset = max(0, min(Int(hit.start), utf16Len))
        var endOffset = max(startOffset, min(Int(hit.end), utf16Len))
        let endProbe = oldUtf16.index(oldUtf16.startIndex, offsetBy: endOffset)
        if endOffset < utf16Len, oldUtf16[endProbe] == 0x20 { endOffset += 1 }
        let rawStart = oldUtf16.index(oldUtf16.startIndex, offsetBy: startOffset)
        let rawEnd = oldUtf16.index(oldUtf16.startIndex, offsetBy: endOffset)
        guard let startIdx = rawStart.samePosition(in: old),
              let endIdx = rawEnd.samePosition(in: old),
              startIdx <= endIdx else { return }
        var nextText = old
        nextText.removeSubrange(startIdx..<endIdx)
        let targetIndex = Int(hit.index)
        if mentions.indices.contains(targetIndex) {
            mentions.remove(at: targetIndex)
        }
        text = nextText
    }
    /// Replaces provider/model override on one selected Agent mention chip.
    func updateMention(at index: Int, profileId: String?, model: String?) {
        guard mentions.indices.contains(index) else { return }
        let current = mentions[index]
        mentions[index] = AgentMention(
            backendId: current.backendId,
            backendProfileId: profileId,
            model: model,
            memberId: current.memberId,
            label: current.label
        )
    }
}

/// Per-mention provider/model override sheet for iOS (parity with Android `AgentMentionModelSheet` and macOS menu).
struct AgentMentionOverrideSheet: View {
    let workbench: Workbench
    let mention: AgentMention
    let projectID: String?
    let onApply: (_ profileId: String?, _ model: String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var selectedProfile: String?
    @State private var selectedModel: String?
    @State private var catalog: NativeBackendCatalogEntry?

    init(
        workbench: Workbench,
        mention: AgentMention,
        projectID: String? = nil,
        onApply: @escaping (_ profileId: String?, _ model: String?) -> Void
    ) {
        self.workbench = workbench
        self.mention = mention
        self.projectID = projectID.flatMap { $0.isEmpty ? nil : $0 }
        self.onApply = onApply
        _selectedProfile = State(initialValue: mention.backendProfileId)
        _selectedModel = State(initialValue: mention.model)
    }

    var body: some View {
        let entry = catalog ?? workbench.backends.first { $0.agent == mention.backendId }
        let profiles = entry?.profiles ?? []
        let models = entry?.models ?? []
        NavigationStack {
            List {
                if !profiles.isEmpty {
                    Section(String(localized: "提供商", bundle: .riffet)) {
                        ForEach(profiles, id: \.id) { profile in
                            Button {
                                selectedProfile = profile.id
                            } label: {
                                HStack {
                                    Text(profile.name).foregroundStyle(palette.fg)
                                    Spacer()
                                    if selectedProfile == profile.id {
                                        Image(systemName: "checkmark").foregroundStyle(palette.accent)
                                    }
                                }
                            }
                        }
                    }
                }
                Section(String(localized: "模型", bundle: .riffet)) {
                    Button {
                        selectedModel = nil
                    } label: {
                        HStack {
                            Text(String(localized: "默认模型", bundle: .riffet)).foregroundStyle(palette.fg)
                            Spacer()
                            if selectedModel == nil {
                                Image(systemName: "checkmark").foregroundStyle(palette.accent)
                            }
                        }
                    }
                    ForEach(models, id: \.value) { model in
                        Button {
                            selectedModel = model.value
                        } label: {
                            HStack {
                                Text(model.label).foregroundStyle(palette.fg)
                                Spacer()
                                if selectedModel == model.value {
                                    Image(systemName: "checkmark").foregroundStyle(palette.accent)
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(mention.label ?? mention.backendId)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "取消", bundle: .riffet)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "确定", bundle: .riffet)) {
                        onApply(selectedProfile, selectedModel)
                        dismiss()
                    }
                }
            }
        }
        .task(id: selectedProfile) {
            let loaded = try? await workbench.loadCatalog(mention.backendId, profileID: selectedProfile, projectID: projectID)
            guard !Task.isCancelled else { return }
            if let loaded {
                catalog = loaded
                if let model = selectedModel, !loaded.models.contains(where: { $0.value == model }) {
                    selectedModel = nil
                }
            }
        }
    }
}
