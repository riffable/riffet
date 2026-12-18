import AppKit
import SwiftUI
import RiffetKit

// MARK: - Shared copy

enum RoomEnvelopeCopy {
    static func label(for kind: RoomEnvelopeKind) -> String {
        switch kind {
        case .brief: String(localized: "规则")
        case .history: String(localized: "历史")
        case .updates: String(localized: "增量")
        case .note: String(localized: "提示")
        }
    }

    /// Compact single-line summary of which `<room_*>` blocks were injected (`规则 · 历史`).
    static func summary(_ sections: [RoomEnvelopeSection]) -> String {
        var seen: Set<RoomEnvelopeKind> = []
        var labels: [String] = []
        for section in sections where seen.insert(section.kind).inserted {
            labels.append(label(for: section.kind))
        }
        return labels.joined(separator: " · ")
    }

    static func summary(_ sections: [RoomContextSectionModel]) -> String {
        var seen: Set<RoomEnvelopeKind> = []
        var labels: [String] = []
        for section in sections where seen.insert(section.kind).inserted {
            labels.append(label(for: section.kind))
        }
        return labels.joined(separator: " · ")
    }

    static func idPrefix(for kind: RoomEnvelopeKind) -> String {
        switch kind {
        case .brief: "room_brief"
        case .history: "room_history"
        case .updates: "room_updates"
        case .note: "room_note"
        }
    }

    static func isActive(_ status: RoomTurnStatus) -> Bool {
        status == .running || status == .waiting
    }

    static func charCount(_ count: Int) -> String {
        String(localized: "\(count) 字")
    }

    static func changedFiles(_ count: Int) -> String {
        String(localized: "修改 \(count) 个文件")
    }
}

// MARK: - AppKit transcript layout helpers

extension TranscriptStyle {
    /// Quiet tint for a room participant's Agent mark inside AppKit transcript rows.
    func roomAgentColor(for backendId: String) -> NSColor {
        switch backendId.lowercased() {
        case "claude": color(\.agentClaude)
        case "codex": color(\.agentCodex)
        case "cursor": color(\.agentCursor)
        case "dsh", "deepseek": color(\.agentDsh)
        default: color(\.fg3)
        }
    }
}

extension RowBuilder {
    /// Restrained collapsible disclosure row for server-injected `<room_brief/history/updates/note>`
    /// context blocks above a guest seat's prompt bubble.
    mutating func roomEnvelopeDisclosure(
        _ envelope: ParsedRoomEnvelope,
        key: String,
        right: CGFloat,
        limit: CGFloat,
        y: CGFloat
    ) -> CGFloat {
        let sections = Array(envelope.sections)
        guard !sections.isEmpty else { return 0 }
        let id = "room-context:\(key)"
        let open = ui.isOpen(id)
        let title = String(localized: "上下文")
        let summaryText = RoomEnvelopeCopy.summary(sections)
        let charsText = RoomEnvelopeCopy.charCount(Int(envelope.totalChars))
        let captionSize = RiffetTextSize.xs.size
        let captionLineHeight = RiffetTextSize.xs.lineHeight
        let footnoteSize = RiffetTextSize.x2xs.size
        let titleFont = style.font(captionSize)
        let summaryFont = style.font(captionSize)
        let countFont = style.figures(footnoteSize)

        let detailPiece = summaryText.isEmpty ? nil : DisclosureSpec.Piece(
            text: summaryText,
            font: summaryFont,
            color: style.color(\.fg3)
        )
        let countPiece = DisclosureSpec.Piece(
            text: charsText,
            font: countFont,
            color: style.color(\.fg4)
        )
        // Measure compact width so the collapsed row aligns cleanly above the right-hand user bubble.
        let naturalWidth = Self.lineWidth(title, font: titleFont)
            + (summaryText.isEmpty ? 0 : Space.sm + Self.lineWidth(summaryText, font: summaryFont))
            + Space.sm + Self.lineWidth(charsText, font: countFont)
            + Space.xxl + Space.md
        let headerWidth = min(limit, max(naturalWidth.rounded(.up), 120))
        let headerX = right - headerWidth

        fragments.append(Fragment(
            frame: CGRect(x: headerX, y: y, width: headerWidth, height: style.row),
            kind: .disclosure(DisclosureSpec(
                icon: .symbol("doc.text", size: captionSize, color: style.color(\.fg3)),
                title: title,
                titleFont: titleFont,
                detail: detailPiece,
                inline: [countPiece],
                chevron: .always(open: open),
                action: .toggle(id)
            ))
        ))

        var cursor = y + style.row
        if open {
            cursor += Space.xs
            let panelWidth = min(limit, 640)
            let panelX = right - panelWidth
            let inset = Space.md
            let contentX = panelX + inset
            let contentWidth = max(1, panelWidth - 2 * inset)
            let boxIndex = fragments.count
            fragments.append(Fragment(
                frame: .zero,
                kind: .box(BoxSpec(fill: style.color(\.bgSubtle), stroke: style.color(\.line), radius: style.radii.container))
            ))
            let panelTop = cursor
            cursor += inset
            for (index, section) in sections.enumerated() {
                if index > 0 {
                    cursor += Space.sm
                    fragments.append(Fragment(
                        frame: CGRect(x: contentX, y: cursor, width: contentWidth, height: 1),
                        kind: .box(BoxSpec(fill: style.color(\.line)))
                    ))
                    cursor += 1 + Space.sm
                }
                let heading = text.plain(
                    RoomEnvelopeCopy.label(for: section.kind),
                    size: captionSize,
                    weight: .medium,
                    color: style.color(\.fg3),
                    lineHeight: captionLineHeight
                )
                cursor += textBlock(heading, x: contentX, y: cursor, width: contentWidth, selectable: false)
                cursor += Space.xs
                let body = text.plain(
                    section.content,
                    size: captionSize,
                    color: style.color(\.fg2),
                    lineHeight: captionLineHeight
                )
                cursor += textBlock(body, x: contentX, y: cursor, width: contentWidth, selectable: true)
            }
            cursor += inset
            fragments[boxIndex].frame = CGRect(x: panelX, y: panelTop, width: panelWidth, height: cursor - panelTop)
        }
        return (cursor - y) + Space.xs
    }

    /// Quiet participant speaker header rendered above an interleaved guest room turn.
    mutating func roomTurnHeader(_ turn: RoomTurn, x: CGFloat, y: CGFloat, width: CGFloat) -> CGFloat {
        let captionSize = RiffetTextSize.xs.size
        let footnoteSize = RiffetTextSize.x2xs.size
        let isMember = turn.memberId?.isEmpty == false
        let iconName = isMember ? "person.crop.circle" : "sparkles"
        let iconColor = isMember ? style.color(\.fg2) : style.roomAgentColor(for: turn.backendId)

        let line = NSMutableAttributedString()
        line.append(text.symbol(iconName, size: captionSize, color: iconColor))
        line.append(text.plain("  ", size: captionSize, color: style.color(\.fg3)))

        let name = NSMutableAttributedString(
            attributedString: text.plain(turn.speakerLabel, size: captionSize, weight: .medium, color: style.color(\.fg))
        )
        if !turn.seatSessionId.isEmpty {
            name.addAttribute(.link, value: SessionLink.url(turn.seatSessionId), range: NSRange(location: 0, length: name.length))
        }
        line.append(name)

        if let model = turn.model, !model.isEmpty {
            line.append(text.plain("  \(model)", size: captionSize, color: style.color(\.fg3)))
        }

        let changedCount = turn.changedFiles?.count ?? 0
        switch turn.status {
        case .waiting:
            line.append(text.plain("  " + String(localized: "等你确认"), size: footnoteSize, weight: .medium, color: style.color(\.warning)))
        case .running:
            line.append(text.plain("  " + String(localized: "正在处理"), size: footnoteSize, color: style.color(\.fg3)))
        case .failed:
            line.append(text.plain("  " + String(localized: "未完成"), size: footnoteSize, color: style.color(\.danger)))
        default:
            if changedCount > 0 {
                line.append(text.plain("  " + RoomEnvelopeCopy.changedFiles(changedCount), size: footnoteSize, color: style.color(\.fg3)))
            }
        }

        let height = textBlock(line, x: x, y: y, width: width, selectable: false)
        return height + Space.sm
    }

    /// Failure fallback when a guest room turn failed before emitting any answer text.
    mutating func roomTurnEmptyFailure(_ turn: RoomTurn, x: CGFloat, y: CGFloat, width: CGFloat) -> CGFloat {
        let message = turn.error?.isEmpty == false ? turn.error! : String(localized: "回复失败")
        let body = text.plain(
            message,
            size: RiffetTextSize.sm.size,
            color: style.color(\.danger),
            lineHeight: RiffetTextSize.sm.lineHeight
        )
        return textBlock(body, x: x, y: y, width: width, selectable: true)
    }
}

// MARK: - SwiftUI disclosure & multi-participant timeline views

/// Pure Swift value model for one `<room_*>` section, usable directly from previews or KMP state.
struct RoomContextSectionModel: Identifiable, Equatable {
    let id: String
    let kind: RoomEnvelopeKind
    let content: String

    init(id: String? = nil, kind: RoomEnvelopeKind, content: String) {
        self.id = id ?? "\(RoomEnvelopeCopy.idPrefix(for: kind)):\(content.hashValue)"
        self.kind = kind
        self.content = content
    }

    init(index: Int, section: RoomEnvelopeSection) {
        self.id = "\(RoomEnvelopeCopy.idPrefix(for: section.kind)):\(index)"
        self.kind = section.kind
        self.content = section.content
    }
}

/// Restrained collapsible disclosure for server-injected `<room_brief/history/updates/note>` blocks.
/// Collapsed by default into a single quiet line; expands into one flat `bgSubtle` container with
/// `palette.line` hairlines separating sections (never nested cards).
struct RoomContextDisclosureView: View {
    let sections: [RoomContextSectionModel]
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded: Bool
    @State private var hovering = false

    init(sections: [RoomContextSectionModel], initiallyExpanded: Bool = false) {
        self.sections = sections
        _expanded = State(initialValue: initiallyExpanded)
    }

    private var totalChars: Int {
        sections.reduce(0) { $0 + $1.content.count }
    }

    private var summaryText: String {
        RoomEnvelopeCopy.summary(sections)
    }

    var body: some View {
        if !sections.isEmpty {
            VStack(alignment: .trailing, spacing: Space.xs) {
                Button {
                    if reduceMotion {
                        expanded.toggle()
                    } else {
                        withAnimation(Motion.fast) { expanded.toggle() }
                    }
                } label: {
                    HStack(spacing: Space.xs) {
                        Image(icon: "chevron.right")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .animation(reduceMotion ? nil : Motion.fast, value: expanded)
                            .accessibilityHidden(true)

                        Text("上下文")
                            .font(RiffetFont.caption)
                            .foregroundStyle(hovering ? palette.fg : palette.fg2)

                        if !summaryText.isEmpty {
                            Text(summaryText)
                                .font(RiffetFont.caption)
                                .foregroundStyle(palette.fg3)
                                .lineLimit(1)
                        }

                        Text(RoomEnvelopeCopy.charCount(totalChars))
                            .font(RiffetFont.footnote)
                            .monospacedDigit()
                            .foregroundStyle(palette.fg4)
                    }
                    .padding(.horizontal, Space.sm)
                    .padding(.vertical, Space.xs)
                    .background(
                        RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                            .fill(hovering ? palette.bgHover : palette.bgSubtle)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                            .strokeBorder(palette.line, lineWidth: 0.5)
                    )
                }
                .buttonStyle(.plain)
                .onHover { hovering = $0 }

                if expanded {
                    VStack(alignment: .leading, spacing: Space.md) {
                        ForEach(Array(sections.enumerated()), id: \.element.id) { index, section in
                            if index > 0 {
                                Rectangle()
                                    .fill(palette.line)
                                    .frame(height: 1)
                            }
                            VStack(alignment: .leading, spacing: Space.xs) {
                                Text(RoomEnvelopeCopy.label(for: section.kind))
                                    .font(RiffetFont.caption.weight(.medium))
                                    .foregroundStyle(palette.fg3)

                                Text(section.content)
                                    .font(RiffetFont.caption)
                                    .riffetLineHeight(RiffetTextSize.xs)
                                    .foregroundStyle(palette.fg2)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Space.md)
                    .background(
                        RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                            .fill(palette.bgSubtle)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                            .strokeBorder(palette.line, lineWidth: 0.5)
                    )
                }
            }
        }
    }
}

/// Small 16pt participant avatar: circular initial/emoji badge for team members, or `AgentMarkView`
/// for built-in Agent backends.
struct RoomParticipantAvatarView: View {
    let backendId: String
    let label: String
    var memberId: String? = nil
    var memberEmoji: String? = nil
    @Environment(\.palette) private var palette

    var body: some View {
        if memberId != nil {
            ZStack {
                Circle().fill(palette.bgActive)
                if let emoji = memberEmoji, !emoji.isEmpty {
                    Text(emoji).font(RiffetFont.footnote)
                } else {
                    Text(String(label.prefix(1)).uppercased())
                        .font(RiffetFont.footnote.weight(.medium))
                        .foregroundStyle(palette.fg2)
                }
            }
            .frame(width: Space.lg, height: Space.lg)
            .accessibilityHidden(true)
        } else {
            AgentMarkView(
                backend: backendId,
                size: Space.lg,
                color: Self.agentColor(for: backendId, palette: palette)
            )
        }
    }

    static func agentColor(for backendId: String, palette: Palette) -> Color? {
        switch backendId.lowercased() {
        case "claude": palette.agentClaude
        case "cursor": palette.agentCursor
        case "dsh", "deepseek": palette.agentDsh
        case "codex", "pi", "antigravity": nil
        default: palette.fg2
        }
    }
}

/// Pure Swift presentation model for one guest participant's turn in a shared room timeline.
struct RoomTurnItemModel: Identifiable, Equatable {
    let id: String
    let speakerLabel: String
    let backendId: String
    let memberId: String?
    let memberEmoji: String?
    let model: String?
    let status: RoomTurnStatus
    let body: String
    let changedFileCount: Int
    let error: String?
    let timestamp: String?
    let seatSessionId: String

    init(
        id: String,
        speakerLabel: String,
        backendId: String,
        memberId: String? = nil,
        memberEmoji: String? = nil,
        model: String? = nil,
        status: RoomTurnStatus = .completed,
        body: String,
        changedFileCount: Int = 0,
        error: String? = nil,
        timestamp: String? = nil,
        seatSessionId: String = ""
    ) {
        self.id = id
        self.speakerLabel = speakerLabel
        self.backendId = backendId
        self.memberId = memberId
        self.memberEmoji = memberEmoji
        self.model = model
        self.status = status
        self.body = body
        self.changedFileCount = changedFileCount
        self.error = error
        self.timestamp = timestamp
        self.seatSessionId = seatSessionId
    }

    init(turn: RoomTurn, memberEmoji: String? = nil) {
        self.id = turn.id
        self.speakerLabel = turn.speakerLabel
        self.backendId = turn.backendId
        self.memberId = turn.memberId
        self.memberEmoji = memberEmoji
        self.model = turn.model
        self.status = turn.status
        self.body = turn.answerText ?? turn.draftText ?? ""
        self.changedFileCount = turn.changedFiles?.count ?? 0
        self.error = turn.error
        self.timestamp = turn.completedAt ?? turn.createdAt
        self.seatSessionId = turn.seatSessionId
    }
}

/// Clean, open multi-participant turn row: participant avatar + name + optional model/status above
/// unadorned prose, keeping the transcript reading surface calm and uncluttered.
struct RoomTurnRowView: View {
    let item: RoomTurnItemModel
    var onOpenSeat: ((String) -> Void)? = nil
    @Environment(\.palette) private var palette
    @State private var hoveringSpeaker = false

    private var speakerLabelContent: some View {
        HStack(spacing: Space.xs) {
            RoomParticipantAvatarView(
                backendId: item.backendId,
                label: item.speakerLabel,
                memberId: item.memberId,
                memberEmoji: item.memberEmoji
            )

            Text(item.speakerLabel)
                .font(RiffetFont.caption.weight(.medium))
                .foregroundStyle(palette.fg)
                .lineLimit(1)

            if let model = item.model, !model.isEmpty {
                Text(model)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
            }

            if onOpenSeat != nil {
                Image(icon: "arrow.up.right")
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.fg4)
                    .opacity(hoveringSpeaker ? 1 : 0)
                    .accessibilityHidden(true)
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack(spacing: Space.sm) {
                if let onOpenSeat {
                    Button { onOpenSeat(item.seatSessionId) } label: { speakerLabelContent }
                        .buttonStyle(.plain)
                        .onHover { hoveringSpeaker = $0 }
                        .tip(String(localized: "打开会话"))
                } else {
                    speakerLabelContent
                }

                if item.status == .waiting {
                    HStack(spacing: Space.xs) {
                        Circle()
                            .fill(palette.warning)
                            .frame(width: Space.xs, height: Space.xs)
                        Text("等你确认")
                            .font(RiffetFont.footnote.weight(.medium))
                            .foregroundStyle(palette.warning)
                    }
                    .padding(.horizontal, Space.sm)
                    .padding(.vertical, Space.xxs)
                    .background(
                        RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                            .fill(palette.warningSoft)
                    )
                } else if item.status == .running {
                    HStack(spacing: Space.xs) {
                        Spinner(size: .mini)
                        Text("正在处理")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                    }
                } else if item.status == .failed {
                    Text("未完成")
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.danger)
                } else if item.changedFileCount > 0 {
                    Text(RoomEnvelopeCopy.changedFiles(item.changedFileCount))
                        .font(RiffetFont.footnote)
                        .monospacedDigit()
                        .foregroundStyle(palette.fg3)
                        .padding(.horizontal, Space.sm)
                        .padding(.vertical, Space.xxs)
                        .background(
                            RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                                .fill(palette.bgSubtle)
                        )
                }
            }

            if !item.body.isEmpty {
                Text(item.body)
                    .font(RiffetFont.body)
                    .riffetLineHeight(RiffetTextSize.base)
                    .foregroundStyle(palette.fg)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            } else if item.status == .failed {
                Text(item.error?.isEmpty == false ? item.error! : String(localized: "回复失败"))
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.danger)
            }

            if !RoomEnvelopeCopy.isActive(item.status), let timestamp = item.timestamp, !timestamp.isEmpty {
                Text(timestamp)
                    .font(RiffetFont.footnote)
                    .monospacedDigit()
                    .foregroundStyle(palette.fg4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Standalone offscreen screenshot preview

/// Independent pure-Swift preview covering both collapsed/expanded guest context disclosures and a
/// multi-participant room timeline. Designed for direct Light/Dark offscreen snapshot verification
/// on macOS without requiring a live server or `Workbench`.
struct TranscriptRoomDisclosurePreview: View {
    @Environment(\.palette) private var palette

    private static let sampleCollapsedSections: [RoomContextSectionModel] = [
        RoomContextSectionModel(
            id: "brief-1",
            kind: .brief,
            content: "你正在作为客座参与者协助主对话评审时间线合并方案。直接给出可执行结论，不重复主对话已完成的改动。" // i18n-ignore: 离屏截图预览样本
        ),
        RoomContextSectionModel(
            id: "history-1",
            kind: .history,
            content: "主对话已将 <room_brief>/<room_history>/<room_updates>/<room_note> 解析逻辑迁入 KMP 共享层，并在 commonTest 补齐了顺序与孪生气泡去重测试。" // i18n-ignore: 离屏截图预览样本
        ),
    ]

    private static let sampleExpandedSections: [RoomContextSectionModel] = [
        RoomContextSectionModel(
            id: "brief-2",
            kind: .brief,
            content: "仅基于增量上下文核对边界条件，保持输出简洁，必要时指出可复用组件。" // i18n-ignore: 离屏截图预览样本
        ),
        RoomContextSectionModel(
            id: "updates-2",
            kind: .updates,
            content: "Claude Code 更新了 RoomTimeline.kt，补充了行首 @ 路由与 afterMainRunId 锚定逻辑。\n修改文件：RoomTimeline.kt、RoomTimelineTest.kt" // i18n-ignore: 离屏截图预览样本
        ),
        RoomContextSectionModel(
            id: "note-2",
            kind: .note,
            content: "注意 macOS 转录行内不引入厚重卡片套卡片，折叠态保持单行紧凑。" // i18n-ignore: 离屏截图预览样本
        ),
    ]

    private static let sampleTurns: [RoomTurnItemModel] = [
        RoomTurnItemModel(
            id: "turn-claude",
            speakerLabel: "Claude Code",
            backendId: "claude",
            model: "claude-sonnet-4-6",
            status: .completed,
            body: "已核对时间线合并逻辑：当主对话与客座在同一条消息中被同时 @ 时，以 room-main-<messageId> 跳过重复的用户气泡，并将客座回复紧贴在主回合结束后插入。", // i18n-ignore: 离屏截图预览样本
            changedFileCount: 2,
            timestamp: "10:24"
        ),
        RoomTurnItemModel(
            id: "turn-codex",
            speakerLabel: "Codex",
            backendId: "codex",
            model: "gpt-5.4",
            status: .running,
            body: "正在验证 Kotlin/Native 导出符号与 macosArm64 交叉编译兼容性…" // i18n-ignore: 离屏截图预览样本
        ),
        RoomTurnItemModel(
            id: "turn-qa",
            speakerLabel: "Riffet QA",
            backendId: "claude",
            memberId: "qa",
            model: nil,
            status: .waiting,
            body: "已准备好浅色与深色两套离屏截图用例，确认后将执行视觉回归对比。" // i18n-ignore: 离屏截图预览样本
        ),
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.xl) {
                // 1. Guest seat: collapsed disclosure above prompt bubble
                VStack(alignment: .trailing, spacing: Space.sm) {
                    RoomContextDisclosureView(
                        sections: Self.sampleCollapsedSections,
                        initiallyExpanded: false
                    )
                    userBubble("请检查多参与者时间线合并逻辑在孪生消息下的排序边界。") // i18n-ignore: 离屏截图预览样本
                }
                .frame(maxWidth: .infinity, alignment: .trailing)

                // 2. Guest seat: expanded disclosure showing flat sections separated by hairlines
                VStack(alignment: .trailing, spacing: Space.sm) {
                    RoomContextDisclosureView(
                        sections: Self.sampleExpandedSections,
                        initiallyExpanded: true
                    )
                    userBubble("核对完请直接指出潜在遗漏。") // i18n-ignore: 离屏截图预览样本
                }
                .frame(maxWidth: .infinity, alignment: .trailing)

                Rectangle()
                    .fill(palette.line)
                    .frame(height: 1)

                // 3. Multi-participant host timeline
                VStack(alignment: .leading, spacing: Space.lg) {
                    HStack {
                        Spacer(minLength: Space.xxl)
                        userBubble("@Claude Code @Codex @Riffet QA：各自评估共享层移植与 macOS 转录呈现。") // i18n-ignore: 离屏截图预览样本
                    }

                    ForEach(Self.sampleTurns) { turn in
                        RoomTurnRowView(item: turn)
                    }
                }
            }
            .frame(maxWidth: 680, alignment: .leading)
            .padding(Space.xl)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .background(palette.bg)
    }

    private func userBubble(_ text: String) -> some View {
        Text(text)
            .font(RiffetFont.body)
            .riffetLineHeight(RiffetTextSize.base)
            .foregroundStyle(palette.fg)
            .padding(.horizontal, Space.md)
            .padding(.vertical, Space.sm)
            .background(
                RoundedRectangle(cornerRadius: Radius.floating, style: .continuous)
                    .fill(palette.bgBubble)
            )
    }
}

#Preview("Room Disclosure — Light") {
    TranscriptRoomDisclosurePreview()
        .frame(width: 760, height: 820)
        .preferredColorScheme(.light)
}

#Preview("Room Disclosure — Dark") {
    TranscriptRoomDisclosurePreview()
        .frame(width: 760, height: 820)
        .preferredColorScheme(.dark)
}
