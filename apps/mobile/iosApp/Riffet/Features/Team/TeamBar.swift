import SwiftUI
import RiffetKit

// The phone's team bar uses the system toolbar. The leading avatar switches members.
private enum TeamBarMetrics {
    static let avatar: CGFloat = 36
}

/// The current member's full avatar. A dot marks another member's pending request.
struct TeamBarAvatar: View {
    let workbench: Workbench
    let current: AgentMember
    let waiting: Bool
    let openMembers: () -> Void

    var body: some View {
        Button(action: openMembers) {
            MemberAvatarView(workbench: workbench, member: current, size: TeamBarMetrics.avatar)
                .overlay(alignment: .bottomLeading) {
                    if waiting { RiffetStatusDot(state: .waiting) }
                }
                .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
        .accessibilityLabel(String(localized: "切换成员", bundle: .riffet))
        .accessibilityValue(waiting ? String(localized: "待确认", bundle: .riffet) : "")
    }
}

/// The principal slot of the 团队 bar: the member's name and optional topic, opening the topic sheet where there
/// is one, else the members sheet.
struct TeamBarTitle: View {
    let current: AgentMember
    let topic: String?
    let openMembers: () -> Void
    let openTopics: () -> Void

    /// Wider than any bar: with `TeamBarAvatar` filling `.topBarLeading` and details on `.topBarTrailing`, the system
    /// bar clamps `.principal` cleanly between them so the title starts right beside the avatar.
    private static let ideal: CGFloat = 2_000

    var body: some View {
        Button(action: topic != nil ? openTopics : openMembers) {
            TeamBarName(name: current.name, topic: topic)
                .frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
        .accessibilityLabel([current.name, topic].compactMap { $0 }.joined(separator: "，"))
        .accessibilityHint(topic != nil ? String(localized: "话题", bundle: .riffet) : String(localized: "切换成员", bundle: .riffet))
        .frame(minWidth: 0, idealWidth: Self.ideal, maxWidth: .infinity, alignment: .leading)
    }
}

/// The name at the bar title's size and, for a fresh member, its topic under it with ⌄. The topic takes the width the
/// name leaves and never widens the title, so the topic has room for the chevron even when it truncates.
private struct TeamBarName: View {
    let name: String
    let topic: String?
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(name).riffetFont(.barTitle, weight: .medium).foregroundStyle(palette.fg).lineLimit(1)
            if let topic {
                // A line of the caption's height whose own width is nil: the topic is laid over it.
                Text(verbatim: " ").riffetFont(.caption).hidden()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .leading) {
                        HStack(spacing: RiffetMetrics.floatingGap / 2) {
                            Text(topic).riffetFont(.caption).foregroundStyle(palette.fg2).lineLimit(1)
                            Image(systemName: "chevron.down")
                                .riffetFont(.meta, weight: .semibold)
                                .imageScale(.small)
                                .foregroundStyle(palette.fg2)
                                .accessibilityHidden(true)
                        }
                    }
            }
        }
    }
}

// MARK: - Topics

/// Every topic of a fresh member by latest activity, the shown one checked (mobile.md §9.12, picker sheet §2.5): the
/// member's name as the title and + for a new topic at the bar's end; a row is the topic's title and its time.
struct TeamTopicSheet: View {
    let member: AgentMember
    let topics: [Session]
    let shownID: String?
    let pick: (String) -> Void
    let newTopic: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            RiffetList(rowHeight: RiffetMetrics.hitTarget, inSheet: true) {
                Section {
                    ForEach(topics, id: \.id) { topic in
                        Button { pick(topic.id); dismiss() } label: { row(topic) }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(topic.id == shownID ? .isSelected : [])
                    }
                }
            }
            .navigationTitle(member.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "关闭", bundle: .riffet), systemImage: "xmark") { dismiss() }
                        .labelStyle(.iconOnly)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { newTopic(); dismiss() } label: { Image(systemName: "plus") }
                        .accessibilityLabel(String(localized: "新话题", bundle: .riffet))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func row(_ topic: Session) -> some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            Image(systemName: "bubble.left")
                .riffetFont(.label)
                .foregroundStyle(palette.fg2)
                .frame(width: RiffetMetrics.iconSlot)
                .accessibilityHidden(true)
            Text(topic.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : topic.shownTitle)
                .riffetFont(.label).foregroundStyle(palette.fg).lineLimit(1)
            Spacer(minLength: RiffetMetrics.floatingGap)
            Text(sessionRowTime(SidebarModelKt.activityAt(session: topic))).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
            Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent)
                .opacity(topic.id == shownID ? 1 : 0)
                .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
}
