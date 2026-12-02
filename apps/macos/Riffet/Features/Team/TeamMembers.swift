import AppKit
import SwiftUI
import RiffetKit

/// The team members the sidebar lists (docs/TEAM.md §5.1): which conversation a member's row opens,
/// which ones it lists, and the new-conversation page of a member without one.
extension Workbench {
    /// The server has active members: the sidebar draws the 团队 group, and it stands in for 个人助理.
    var showsTeamGroup: Bool { teamMembers?.contains { $0.archivedAt == nil } == true }

    /// The active members in the Web sidebar's order: the one arranged there, else pinned, the default member,
    /// then creation.
    var sortedTeamMembers: [AgentMember] { sortTeamMembers(members: teamMembers ?? [], order: settings?.teamMemberOrder) }

    func member(of session: Session) -> AgentMember? {
        guard let members = teamMembers else { return nil }
        return memberOf(session: session, projects: list.projects, members: members)
    }

    /// The member's conversations as its row lists them: a continuous member's main one first, then by activity.
    func listedSessions(of member: AgentMember) -> [Session] {
        let all = memberSessions(member: member, sessions: list.sessions)
        guard member.continuous, let main = memberMain(member: member, projects: list.projects, sessions: list.sessions) else { return all }
        return [main] + all.filter { $0.id != main.id }
    }

    // MARK: Landing

    private var memberSessionsKey: String { "riffet.member-sessions|\(baseURL.absoluteString)" }

    private var rememberedMemberSessions: [String: String] {
        UserDefaults.standard.dictionary(forKey: memberSessionsKey) as? [String: String] ?? [:]
    }

    /// Keeps [session] as the one its member's row opens next time.
    func rememberMemberSession(_ session: Session) {
        guard let member = member(of: session), rememberedMemberSessions[member.id] != session.id else { return }
        var remembered = rememberedMemberSessions
        remembered[member.id] = session.id
        UserDefaults.standard.set(remembered, forKey: memberSessionsKey)
    }

    /// What the member's row opens: the conversation last open here, its main one, its newest; nil without any.
    func landingSession(of member: AgentMember) -> Session? {
        let owned = memberSessions(member: member, sessions: list.sessions)
        if let id = rememberedMemberSessions[member.id], let session = owned.first(where: { $0.id == id }) { return session }
        return memberMain(member: member, projects: list.projects, sessions: list.sessions) ?? owned.first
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
        memberPageId = member.isDefault ? nil : member.id
        page = .assistant
        if member.isDefault { Task { await assistant.refresh() } }
    }

    /// The member whose new-conversation page is open.
    var memberOfPage: AgentMember? {
        memberPageId.flatMap { id in teamMembers?.first { $0.id == id } } ?? defaultTeamMember
    }

    /// The member the row stands for is the current context: its page, or one of its conversations, is open
    /// (or picked by a click that has not opened yet).
    func isCurrent(_ member: AgentMember) -> Bool {
        if let picked = sidebar.picked {
            if picked.hasPrefix("member:") { return picked == "member:" + member.id }
            return list.sessions.first { $0.id == picked }.flatMap { self.member(of: $0) }?.id == member.id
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
}

// MARK: Avatar

/// A member's picture, its emoji, or for one without either the first letter of its name (a bot for the
/// default member), in a small circle without a ring.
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
            } else if member.isDefault {
                Image(icon: "person.crop.square").font(.riffet(size: size * 0.6)).foregroundStyle(palette.fg2)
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
