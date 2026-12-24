import AppKit
import SwiftUI
import RiffetKit

/// The team members the sidebar lists (docs/TEAM.md §5.1): which conversation a member's row opens,
/// which ones it lists, and the new-conversation page of a member without one.
extension Workbench {
    /// The active members in the Web sidebar's order: the one arranged there, else pinned then creation.
    var sortedTeamMembers: [AgentMember] {
        if listPresentation.list === list { return listPresentation.sortedTeamMembers }
        return sortTeamMembers(members: teamMembers ?? [], order: settings?.teamMemberOrder)
    }

    var orderedTeamMembers: [AgentMember] {
        guard let order = pendingMemberOrder else { return sortedTeamMembers }
        return sortTeamMembers(members: teamMembers ?? [], order: order)
    }

    var canOrderMembers: Bool {
        connected && settings != nil && list.loaded && !list.unreachable && pendingMemberOrder == nil
    }

    func moveMember(_ id: String, to index: Int) {
        var ids = orderedTeamMembers.map(\.id)
        guard ids.indices.contains(index), let old = ids.firstIndex(of: id), index != old else { return }
        ids.insert(ids.remove(at: old), at: index)
        saveMemberOrder(ids)
    }

    func saveMemberOrder(_ ids: [String]) {
        guard canOrderMembers, let api = host.api, Set(ids) == Set(sortedTeamMembers.map(\.id)) else { return }
        let order = reorderTeamMembers(currentOrder: settings?.teamMemberOrder ?? [], nextVisibleIds: ids)
        pendingMemberOrder = order
        Task {
            defer { pendingMemberOrder = nil }
            do {
                let saved = try await api.setTeamMemberOrder(order: order)
                guard host.api === api else { return }
                listStore.applySavedSettings(settings: saved)
            } catch {
                guard host.api === api else { return }
                sessionMenuToast = .error(error.riffetMessage)
            }
        }
    }

    func member(of session: Session) -> AgentMember? {
        guard let members = teamMembers else { return nil }
        return memberOf(session: session, projects: list.projects, members: members)
    }

    /// The member's conversations as its row lists them: pinned first, then active, then recent.
    func listedSessions(of member: AgentMember) -> [Session] {
        memberSessions(member: member, sessions: list.sessions)
    }

    // MARK: Landing

    private var memberSessionsKey: String { "riffet.member-sessions|\(baseURL.absoluteString)" }

    private var rememberedMemberSessions: [String: String] {
        AppStateDefaults.dictionary(forKey: memberSessionsKey) as? [String: String] ?? [:]
    }

    /// Keeps [session] as the one its member's row opens next time.
    func rememberMemberSession(_ session: Session) {
        guard let member = member(of: session), rememberedMemberSessions[member.id] != session.id else { return }
        var remembered = rememberedMemberSessions
        remembered[member.id] = session.id
        AppStateDefaults.set(remembered, forKey: memberSessionsKey)
    }

    /// What the member's row opens: the conversation last open here, else the first in sidebar order; nil without any.
    func landingSession(of member: AgentMember) -> Session? {
        let owned = memberSessions(member: member, sessions: list.sessions)
        if let id = rememberedMemberSessions[member.id], let session = owned.first(where: { $0.id == id }) { return session }
        return owned.first
    }

    func openMember(_ member: AgentMember) {
        if role == .window {
            showInMain { $0.openMember(member) }
            return
        }
        if let session = landingSession(of: member) { open(session) } else { openNewConversationPage(of: member) }
    }

    /// The member's empty page, where its next conversation starts.
    func openNewConversationPage(of member: AgentMember) {
        if role == .window {
            showInMain { $0.openNewConversationPage(of: member) }
            return
        }
        memberPageId = member.id
        page = .assistant
    }

    /// The member whose new-conversation page is open.
    var memberOfPage: AgentMember? {
        memberPageId.flatMap { id in teamMembers?.first { $0.id == id } }
    }

    /// The member the row stands for is the current context: its page, or one of its conversations, is open
    /// (or picked by a click that has not opened yet).
    func isCurrent(_ member: AgentMember) -> Bool {
        if let picked = sidebar.picked {
            if picked.hasPrefix("member:") { return picked == "member:" + member.id }
            return session(id: picked).flatMap { self.member(of: $0) }?.id == member.id
        }
        if page == .assistant { return memberOfPage?.id == member.id }
        guard page == nil, attemptGroupSelection == nil, !showingHome, let selected else { return false }
        return self.member(of: selected)?.id == member.id
    }

    /// The conversation drawn selected in the list: the picked one, else the open one.
    var sidebarSelectedSessionId: String? {
        if let picked = sidebar.picked { return picked.hasPrefix("member:") ? nil : picked }
        guard page == nil, attemptGroupSelection == nil, !showingHome else { return nil }
        return selected?.id
    }

    /// Reports this Mac's time zone and UI language to `assistant` when either differs from the saved settings.
    func syncAssistantContextIfNeeded() {
        guard role == .main, connected, list.loaded, list.error == nil,
              !(teamMembers ?? []).isEmpty, let api = host.api else { return }
        let zone = TimeZone.current.identifier
        let locale = AppLanguage.running.rawValue
        let nextZone = settings?.assistant?.timeZone != zone ? zone : nil
        let nextLocale = settings?.assistant?.locale != locale ? locale : nil
        guard nextZone != nil || nextLocale != nil else { return }
        let key = "\(zone)|\(locale)"
        guard lastReportedAssistantContext != key else { return }
        lastReportedAssistantContext = key
        Task {
            if let saved = try? await api.reportAssistantContext(timeZone: nextZone, locale: nextLocale) {
                store.applySavedSettings(settings: saved)
            } else if lastReportedAssistantContext == key {
                lastReportedAssistantContext = nil
            }
        }
    }
}

// MARK: Avatar

/// A member's picture, its emoji, or for one without either the first letter of its name, in a small
/// circle without a ring.
struct MemberAvatar: View {
    let workbench: Workbench
    let member: AgentMember
    var size: CGFloat = 16
    @Environment(\.palette) private var palette
    @State private var image: NSImage?

    private var url: String? { workbench.host.api?.memberAvatarUrl(member: member) }

    var body: some View {
        ZStack {
            if let image = shown {
                Image(nsImage: image).resizable().interpolation(.high).scaledToFill()
            } else if member.avatar?.kind == "emoji", let emoji = member.avatar?.value, !emoji.isEmpty {
                Text(emoji).font(.riffet(size: size * 0.62))
            } else {
                Text(String(member.name.prefix(1)).uppercased())
                    .font(.riffet(size: size * 0.55, weight: .medium))
                    .foregroundStyle(palette.fg2)
            }
        }
        .frame(width: size, height: size)
        .background(palette.bgActive)
        .clipShape(Circle())
        .task(id: url) {
            guard let url else { image = nil; return }
            let loaded = await ImageLoader.shared.image(for: .url(url), projectId: nil)
            guard !Task.isCancelled else { return }
            image = loaded
        }
        .accessibilityHidden(true)
    }

    private var shown: NSImage? {
        guard let url else { return nil }
        return image ?? ImageLoader.shared.cached(for: .url(url), projectId: nil)
    }
}
