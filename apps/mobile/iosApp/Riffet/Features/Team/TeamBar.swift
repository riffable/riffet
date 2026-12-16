import SwiftUI
import RiffetKit

// The 团队 tab's bar on the phone (mobile.md §9.12): the stacked avatars and the two-line title in the system bar's
// principal slot, and the topic sheet of a fresh member. Android draws the same in `ui/team/TeamHeader.kt`.

/// The geometry of the stack: the current member's avatar in front, the first two others of the team's order behind
/// it to the left, each two thirds its size and showing only its left half, with its emoji moved into that half.
private enum TeamStack {
    static let front: CGFloat = 36
    static let back: CGFloat = front * 2 / 3
    /// The gap cut out around each avatar where it lies over another: the bar shows through, no outline is drawn.
    static let cut: CGFloat = 1.5
    /// The dot on the stack's lower left while another member waits on the reader.
    static let mark: CGFloat = 7
    /// How far each avatar behind is from the next one: the half that shows, and the cut.
    static let step: CGFloat = back / 2 + cut
    /// The emoji of an avatar behind sits in the middle of the part that shows.
    static let face: CGFloat = back / 4 - back / 2

    struct Spot { let x: CGFloat; let y: CGFloat; let size: CGFloat; let face: CGFloat }

    /// The front first, then the ones behind it nearest first.
    static func spots(behind: Int) -> [Spot] {
        let top = (front - back) / 2
        let rest = [Spot(x: step, y: top, size: back, face: face), Spot(x: 0, y: top, size: back, face: face)].suffix(behind)
        return [Spot(x: step * CGFloat(behind), y: 0, size: front, face: 0)] + rest
    }
    static func width(behind: Int) -> CGFloat { step * CGFloat(behind) + front }
}

/// What the bar's title says about a fresh member's topic (mobile.md §9.12): the topic shown, or 新话题 before its
/// first message. `pickable` puts ⌄ after it, once there is a topic to pick.
struct TeamTopicLine: Equatable {
    let label: String
    let pickable: Bool
}

/// The principal slot of the 团队 bar: the stack opens the members sheet; the title opens the topic sheet where there
/// is one, else the members sheet too. The name gives up avatars behind it before it is cut short.
struct TeamBarTitle: View {
    let workbench: Workbench
    let current: AgentMember
    /// The team in its order; the two behind the stack are the first two that are not `current`.
    let members: [AgentMember]
    let waiting: Bool
    let topic: TeamTopicLine?
    let openMembers: () -> Void
    let openTopics: () -> Void

    /// The title's ideal width, more than any bar has.
    private static let ideal: CGFloat = 2_000
    /// The slot's width and the name's, for how many avatars fit behind the front one.
    @State private var available: CGFloat = 0
    @State private var nameWidth: CGFloat = 0

    var body: some View {
        let behind = fitting
        let others = Array(members.filter { $0.id != current.id }.prefix(behind))
        // Wider than any bar: the system bar clamps the title to the room between its leading margin and the buttons,
        // so it starts at the leading edge as a conversation's title does, rather than centred.
        HStack(spacing: RiffetMetrics.floatingGap) {
            Button(action: openMembers) {
                TeamAvatarStack(workbench: workbench, current: current, behind: others, waiting: waiting)
                    .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle())
            .accessibilityLabel(String(localized: "切换成员", bundle: .riffet))
            .accessibilityValue(waiting ? String(localized: "待确认", bundle: .riffet) : "")
            Button(action: topic?.pickable == true ? openTopics : openMembers) {
                // Takes the rest of the slot, so the topic runs up to the buttons before it is cut short.
                TeamBarName(name: current.name, topic: topic)
                    .frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle())
            .accessibilityLabel([current.name, topic?.label].compactMap { $0 }.joined(separator: "，"))
            .accessibilityHint(topic?.pickable == true ? String(localized: "话题", bundle: .riffet) : String(localized: "切换成员", bundle: .riffet))
        }
        .frame(minWidth: 0, idealWidth: Self.ideal, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { available = $0 }
        .background(alignment: .leading) {
            Text(current.name).riffetFont(.barTitle, weight: .medium).fixedSize().hidden()
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { nameWidth = $0 }
        }
    }

    /// The most avatars behind (two at most) that leave the name whole; none, and the name cut short, when even that
    /// does not fit.
    private var fitting: Int {
        let most = max(0, min(2, members.count - 1))
        guard available > 0 else { return most }
        return (0...most).reversed().first { TeamStack.width(behind: $0) + RiffetMetrics.floatingGap + nameWidth <= available } ?? 0
    }
}

/// The name at the bar title's size and, for a fresh member, its topic under it with ⌄. The topic takes the width the
/// name leaves and never widens the title, so only the name decides how many avatars fit.
private struct TeamBarName: View {
    let name: String
    let topic: TeamTopicLine?
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(name).riffetFont(.barTitle, weight: .medium).foregroundStyle(palette.fg).lineLimit(1)
            if let topic {
                // A line of the caption's height whose own width is nil: the topic is laid over it.
                Text(verbatim: " ").riffetFont(.caption).hidden()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .leading) {
                        HStack(spacing: 2) {
                            Text(topic.label).riffetFont(.caption).foregroundStyle(palette.fg2).lineLimit(1)
                            if topic.pickable {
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
}

/// The current member in front and the ones behind it, each cutting a thin gap out of the avatars under it.
struct TeamAvatarStack: View {
    let workbench: Workbench
    let current: AgentMember
    let behind: [AgentMember]
    let waiting: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        let spots = TeamStack.spots(behind: behind.count)
        let cut = TeamStack.cut
        ZStack(alignment: .topLeading) {
            // Farthest first, so each nearer avatar cuts its gap out of the ones already drawn.
            ForEach(Array(behind.indices.reversed()), id: \.self) { index in
                let spot = spots[index + 1]
                piece(spot) { TeamStackAvatar(workbench: workbench, member: behind[index], size: spot.size, face: spot.face) }
            }
            piece(spots[0]) { TeamStackAvatar(workbench: workbench, member: current, size: spots[0].size, face: 0) }
            // The group's lower left corner, below the farthest avatar's face, with its own cut ring.
            if waiting {
                piece(TeamStack.Spot(x: 0, y: TeamStack.front - TeamStack.mark, size: TeamStack.mark, face: 0)) {
                    Circle().fill(palette.warning).frame(width: TeamStack.mark, height: TeamStack.mark)
                }
            }
        }
        // Room for the cut around the outermost avatars; pulled back by it so the farthest avatar's edge lines up
        // with the page's text.
        .frame(width: TeamStack.width(behind: behind.count) + cut * 2, height: TeamStack.front + cut * 2, alignment: .topLeading)
        .compositingGroup()
        .padding(.leading, -cut)
        .accessibilityHidden(true)
    }

    /// Clears a ring around [spot] out of what lies under it, then draws [content] there.
    private func piece<Content: View>(_ spot: TeamStack.Spot, @ViewBuilder content: () -> Content) -> some View {
        ZStack {
            Circle().fill(.black).frame(width: spot.size + TeamStack.cut * 2, height: spot.size + TeamStack.cut * 2)
                .blendMode(.destinationOut)
            content()
        }
        .frame(width: spot.size + TeamStack.cut * 2, height: spot.size + TeamStack.cut * 2)
        .offset(x: spot.x, y: spot.y)
    }
}

/// One avatar of the stack. A picture stays centred; an emoji or the default member's glyph moves by [face] into the
/// part of the disc that shows.
private struct TeamStackAvatar: View {
    let workbench: Workbench
    let member: AgentMember
    let size: CGFloat
    let face: CGFloat
    @Environment(\.palette) private var palette

    var body: some View {
        if workbench.api?.memberAvatarUrl(member: member) != nil {
            MemberAvatarView(workbench: workbench, member: member, size: size)
        } else {
            ZStack {
                TeamStackDisc()
                // Not clipped to the disc: a face moved into the crescent shows whole.
                Group {
                    // Sized to the disc as MemberAvatarView's are, smaller in a crescent so it shows whole there.
                    if let emoji = member.avatar?.value, member.avatar?.kind == "emoji", !emoji.isEmpty {
                        Text(emoji).font(.system(size: size * (face == 0 ? 0.5 : 0.38))).fixedSize() // design-rules: allow glyph sized to its disc like MemberAvatarView
                    } else {
                        Image(systemName: "cpu").font(.system(size: size * (face == 0 ? 0.46 : 0.4))).foregroundStyle(palette.fg2) // design-rules: allow glyph sized to its disc like MemberAvatarView
                    }
                }
                .offset(x: face)
            }
            .frame(width: size, height: size)
        }
    }
}

/// The disc behind an emoji or the default glyph: a step darker than the bar's active fill, as the settings bar's folded
/// avatar sits on (`SettingsBarAvatar`), so the avatars behind read on the white bar too.
private struct TeamStackDisc: View {
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ZStack {
            Circle().fill(palette.bgActive)
            Circle().fill(palette.bgMuted).blendMode(scheme == .light ? .multiply : .normal)
        }
        .compositingGroup()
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
                        Button { dismiss(); pick(topic.id) } label: { row(topic) }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(topic.id == shownID ? .isSelected : [])
                    }
                }
            }
            .navigationTitle(member.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { dismiss(); newTopic() } label: { Image(systemName: "plus") }
                        .accessibilityLabel(String(localized: "新话题", bundle: .riffet))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func row(_ topic: Session) -> some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            Text(topic.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : topic.shownTitle)
                .riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
            Spacer(minLength: RiffetMetrics.floatingGap)
            Text(sessionRowTime(SidebarModelKt.activityAt(session: topic))).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
            Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent)
                .opacity(topic.id == shownID ? 1 : 0)
                .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
}
