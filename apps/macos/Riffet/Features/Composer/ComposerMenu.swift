import SwiftUI
import RiffetKit

/// What a composer can offer beyond plain text, supplied by the page that hosts it.
struct ComposerFeatures {
    /// The `/` menu's commands and skills (`SlashRules.kt`).
    var slash: NativeSlashCatalog?
    /// Called as the `/` menu opens, so a stale catalog is refreshed like the web's.
    var onSlashOpen: (() -> Void)?
    /// Shown next to a typed command the catalog does not list.
    var unknownCommandHint: String?
    /// `@` file search in the project; nil turns `@` mentions off.
    var searchFiles: ((String) async -> [FileEntry])?
    var references: [PromptContextReference] = []
    var addReference: ((String) -> Void)?
    var removeReference: ((PromptContextReference) -> Void)?
    var sessionCandidates: [Session] = []
    var sessionProjects: [Project] = []
    var currentSessionId: String?
    var projectId: String?
    var addSessionReference: ((Session) -> Void)?
    var openSessionReference: ((String) -> Void)?
    /// Plain Return sends (default; off when `composerEnterBehavior == "newline"`).
    var enterSends = true
    /// Presentation only; SessionComposer chooses and preserves the actual send intent.
    var steersWhileRunning = false
    var enqueue: (() -> Void)?
    /// Sends the draft as a turn of this conversation at a later time (the clock button beside send); nil where it does not apply.
    var sendLater: ((Date) -> Void)?
    /// The menu opens below the card (the home page's hero composer) instead of above it.
    var menuBelow = false
    /// The fullscreen editor toggle is switched off (`composerFullscreen`); it still shows while fullscreen is on.
    var hidesFullscreen = false
}

/// One candidate row inside the `@` mention menu, ordered dynamically by relevance and recency.
enum ComposerMentionRow {
    case member(AgentMentionCandidate)
    case agent(AgentMentionCandidate)
    case session(Session)
    case file(FileEntry)
}

struct ComposerMentionGroup {
    let kind: MentionGroupKind
    let rows: [ComposerMentionRow]
    let startIndex: Int

    var title: String {
        switch kind {
        case .member: String(localized: "团队成员")
        case .agent: "Agent"
        case .session: String(localized: "会话")
        case .file: String(localized: "引用文件")
        }
    }
}

/// The live `/` or `@` token under the caret (`Composer.tsx`'s `detectTrigger`).
enum ComposerTrigger: Equatable {
    case slash(query: String, start: Int, leading: Bool)
    case mention(query: String, start: Int)

    var query: String {
        switch self {
        case let .slash(query, _, _), let .mention(query, _): query
        }
    }

    static func detect(_ text: String, caret: Int, committedMentions: [MentionRange] = []) -> ComposerTrigger? {
        let ns = text as NSString
        guard caret >= 0, caret <= ns.length else { return nil }
        if let mention = detectMentionTrigger(text: text, caret: Int32(caret), committedRanges: committedMentions) {
            return .mention(query: mention.query, start: Int(mention.start))
        }
        if let slash = detectSlashTrigger(text: text, caret: Int32(caret)) {
            return .slash(query: slash.query, start: Int(slash.start), leading: slash.leading)
        }
        return nil
    }
}

/// The popover above (or below) the composer card: commands and skills for `/`, members/Agents/sessions/files for `@`.
struct ComposerMenuView: View {
    let trigger: ComposerTrigger
    let groups: [(skills: Bool, items: [NativeSlashItem])]
    let unknownCommand: String?
    let unknownHint: String
    let mentionGroups: [ComposerMentionGroup]
    let filesLoading: Bool
    let supportsFiles: Bool
    let projects: [Project]
    let workbench: Workbench?
    let highlight: Int
    let choose: (Int) -> Void
    let hover: (Int) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) { rows }
                    .padding(Space.xs)
            }
            .scrollIndicators(.automatic)
            .frame(maxHeight: 300)
            .fixedSize(horizontal: false, vertical: true)
            .onChange(of: highlight) { _, value in proxy.scrollTo(value) }
        }
        .floatingSurface(cornerRadius: Radius.menu)
    }

    @ViewBuilder
    private var rows: some View {
        switch trigger {
        case .slash:
            let offsets = groups.indices.map { index in groups[..<index].reduce(0) { $0 + $1.items.count } }
            ForEach(groups.indices, id: \.self) { groupIndex in
                if groups.count > 1 { section(groups[groupIndex].skills ? "Skills" : String(localized: "命令"), first: groupIndex == 0) }
                ForEach(Array(groups[groupIndex].items.enumerated()), id: \.offset) { itemIndex, item in
                    let index = offsets[groupIndex] + itemIndex
                    slashRow(index, item: item, isSkill: groups[groupIndex].skills)
                        .tip(item.description_ ?? "")
                }
            }
            if let unknownCommand {
                row(groups.reduce(0) { $0 + $1.items.count }, title: "/\(unknownCommand)", detail: unknownHint, monoTitle: true) {
                    Image(icon: "questionmark.circle")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .frame(width: Space.lg)
                }
            }
        case .mention:
            let showHeadings = mentionGroups.count > 1 || mentionGroups.first?.kind != .file
            ForEach(Array(mentionGroups.enumerated()), id: \.offset) { groupIndex, group in
                if showHeadings || (group.kind == .file && supportsFiles) {
                    let title = group.kind == .file && filesLoading ? String(localized: "正在搜索文件…") : group.title
                    section(title, first: groupIndex == 0)
                }
                ForEach(Array(group.rows.enumerated()), id: \.offset) { itemIndex, item in
                    let index = group.startIndex + itemIndex
                    mentionRow(index, item: item)
                }
            }
            if mentionGroups.isEmpty {
                if filesLoading {
                    HStack(spacing: Space.sm) {
                        Spinner(size: .mini)
                        Text("正在搜索文件…")
                            .font(RiffetFont.label)
                            .foregroundStyle(palette.fg3)
                    }
                    .padding(.horizontal, Space.sm)
                    .frame(height: Space.xxl)
                } else {
                    Text(supportsFiles ? (trigger.query.isEmpty ? "输入名称或文件名进行搜索" : "没有匹配项") : "没有匹配的候选")
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg3)
                        .padding(.horizontal, Space.sm)
                        .frame(height: Space.xxl)
                }
            }
        }
    }

    private func slashRow(_ index: Int, item: NativeSlashItem, isSkill: Bool) -> some View {
        let symbol = slashSymbol(for: item.name, isSkill: isSkill)
        return row(index, title: "/\(item.name)", detail: item.description_ ?? item.hint, monoTitle: true) {
            Image(icon: symbol)
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg3)
                .frame(width: Space.lg)
        }
    }

    private func slashSymbol(for name: String, isSkill: Bool) -> String {
        if isSkill { return "sparkles" }
        switch name {
        case "side", "btw": return "bubble.left.and.bubble.right"
        case "plan": return "list.bullet.clipboard"
        case "handoff": return "arrow.left.arrow.right"
        case "context": return "gauge.with.dots.needle.67percent"
        case "usage": return "speedometer"
        case "status": return "info.circle"
        case "mcp": return "puzzlepiece.extension"
        case "skills": return "sparkles"
        case "goal": return "target"
        default: return "command"
        }
    }

    @ViewBuilder
    private func mentionRow(_ index: Int, item: ComposerMentionRow) -> some View {
        switch item {
        case let .member(candidate):
            row(index, title: candidate.label, detail: candidate.member?.description_) {
                if let member = candidate.member, let workbench {
                    MemberAvatar(workbench: workbench, member: member, size: Space.lg)
                } else {
                    Image(icon: "person.crop.circle")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .frame(width: Space.lg)
                }
            }
        case let .agent(candidate):
            row(index, title: candidate.label, detail: candidate.backendId != candidate.label.lowercased() ? candidate.backendId : nil) {
                AgentIcon(id: candidate.backendId, size: RiffetTextSize.base.size, color: agentMarkColor(candidate.backendId, palette) ?? palette.fg2)
                    .frame(width: Space.lg)
            }
        case let .session(session):
            let detail = [projects.first(where: { $0.id == session.projectId })?.name, session.agent.map(backendLabel)]
                .compactMap { $0 }.joined(separator: " · ")
            row(index, title: session.shownTitle, detail: detail) {
                if let agent = session.agent {
                    AgentIcon(id: agent, size: RiffetTextSize.base.size, color: agentMarkColor(agent, palette) ?? palette.fg3)
                        .frame(width: Space.lg)
                } else {
                    Image(icon: "text.bubble")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .frame(width: Space.lg)
                }
            }
        case let .file(file):
            row(index, title: file.name, detail: (file.path as NSString).deletingLastPathComponent, detailHead: true) {
                Image(icon: FileSymbols.symbol(file.name))
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .frame(width: Space.lg)
            }
        }
    }

    private func section(_ title: String, first: Bool) -> some View {
        Text(title)
            .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
            .foregroundStyle(palette.fg3)
            .padding(.horizontal, Space.sm)
            .padding(.top, first ? Space.xs : Space.sm)
            .padding(.bottom, Space.xs)
    }

    /// Restrained Riffet list row: neutral `bgActive` selection instead of system blue (riffet-style.md §4).
    private func row<Icon: View>(
        _ index: Int,
        title: String,
        detail: String?,
        detailHead: Bool = false,
        monoTitle: Bool = false,
        @ViewBuilder icon: () -> Icon
    ) -> some View {
        let selected = index == highlight
        return HStack(spacing: Space.sm) {
            icon()
            Text(title)
                .font(monoTitle ? RiffetFont.codeSmall : RiffetFont.label)
                .foregroundStyle(selected ? palette.fg : palette.fg2)
                .lineLimit(1)
                .layoutPriority(1)
            if let detail, !detail.isEmpty {
                Text(detail)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
                    .truncationMode(detailHead ? .head : .tail)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Space.sm)
        .frame(height: Space.xxl)
        .background(selected ? palette.bgActive : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .contentShape(Rectangle())
        .onHover { if $0 { hover(index) } }
        .onTapGesture { choose(index) }
        .id(index)
    }
}

/// A file the next message cites, as a removable chip in the attachment rail.
struct ReferenceChip: View {
    let reference: PromptContextReference
    let remove: () -> Void
    var open: (() -> Void)? = nil
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 0) {
            if let open {
                Button(action: open) { label.contentShape(Rectangle()) }
                    .buttonStyle(.plain)
            } else {
                label
            }
            Button(action: remove) {
                Image(icon: "xmark").font(RiffetFont.footnote)
            }
            .buttonStyle(IconButtonStyle(size: Space.xl))
            .tip("移除引用")
            .accessibilityLabel("移除引用")
        }
        .padding(.leading, Space.sm)
        .padding(.trailing, Space.xs)
        .frame(height: Space.xl + Space.xs)
        .background(palette.markSoft.opacity(0.55), in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    }

    private var label: some View {
        HStack(spacing: Space.xs) {
            Image(icon: reference.kind == "session" ? "text.bubble" : "at")
                .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                .foregroundStyle(palette.mark)
                .accessibilityHidden(true)
            Text(reference.kind == "session" ? reference.title ?? reference.sessionId ?? "" : (reference.path as NSString).lastPathComponent + (reference.line.map { ":\($0.int64Value)" } ?? ""))
                .font(RiffetFont.codeSmall)
                .foregroundStyle(palette.fg)
                .lineLimit(1)
        }
        .frame(height: Space.xl)
        .tip(reference.path + (reference.line.map { ":\($0.int64Value)" } ?? ""))
    }
}
