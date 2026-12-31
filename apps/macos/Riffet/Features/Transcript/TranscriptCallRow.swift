import AppKit
import SwiftUI
import RiffetKit

/// Shared per-session call context handed from `TranscriptFeed` to `RowBuilder`.
struct CallRowContext: Equatable, @unchecked Sendable {
    var calls: [AgentCall] = []
    var activeCallId: String? = nil
    var teamMembers: [AgentMember] = []
    var memberAvatarURLs: [String: String] = [:]

    var layoutSignature: String? {
        guard !calls.isEmpty || activeCallId != nil else { return nil }
        return "\(activeCallId ?? "")|\(calls.map { "\($0.id):\($0.state):\($0.latest ?? ""):\($0.model ?? "")" }.joined(separator: ","))"
    }
}

/// What a dedicated `agent_call` / terminal `agent_wait` row displays inside the transcript.
/// Clearly differentiated from ordinary tool rows (`DisclosureView`): shows the called Agent's
/// brand mark or team member avatar, target title, status pill, live progress, and an optional
/// expandable reply preview, while clicking the row opens `CallSplitPane`.
struct CallRowSpec: Equatable {
    let key: String
    let kind: String // "call" | "wait"
    let callId: String?
    let title: String
    let actorName: String
    let modelLabel: String?
    let backendId: String?
    let memberId: String?
    let memberAvatarURL: String?
    let memberEmoji: String?
    let memberInitial: String?
    let state: String // "working" | "input-required" | "completed" | "failed" | "cancelled"
    let latest: String?
    let answerPreview: String?
    let previewOpen: Bool
    let isCurrent: Bool

    var isWorking: Bool { state == "working" }
    var isWaiting: Bool { state == "input-required" }
    var isFailed: Bool { state == "failed" }
    var isCancelled: Bool { state == "cancelled" }
    var canOpen: Bool { callId != nil }
    var hasPreview: Bool { answerPreview?.isEmpty == false }

    var detailLine: String {
        [actorName, modelLabel].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ")
    }

    var statusText: String? {
        if isWaiting { return String(localized: "等你确认") }
        if isFailed { return String(localized: "失败") }
        if isCancelled { return String(localized: "已停止") }
        if kind == "wait", state == "completed" { return String(localized: "已回复") }
        return nil
    }

    nonisolated static func fromProjection(
        _ projected: AgentCallRowProjection,
        key: String,
        previewOpen: Bool,
        activeCallId: String?,
        teamMembers: [AgentMember],
        memberAvatarURLs: [String: String]
    ) -> CallRowSpec {
        let member = projected.memberId.flatMap { id in teamMembers.first { $0.id == id } }
        let actorName = member?.name ?? projected.memberName ?? projected.backendId.map(builtinAgentLabel) ?? projected.outputAgentLabel ?? "Agent"
        let modelLabel = projected.model?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        return CallRowSpec(
            key: key, kind: projected.kind, callId: projected.callId, title: projected.title,
            actorName: actorName, modelLabel: modelLabel, backendId: projected.backendId, memberId: projected.memberId,
            memberAvatarURL: member.flatMap { memberAvatarURLs[$0.id] },
            memberEmoji: member?.avatar?.kind == "emoji" ? member?.avatar?.value : nil,
            memberInitial: member.map { String($0.name.prefix(1)).uppercased() },
            state: projected.state, latest: projected.latest,
            answerPreview: projected.answerPreview, previewOpen: previewOpen,
            isCurrent: projected.callId != nil && projected.callId == activeCallId
        )
    }

    /// Highlights inline `@mentions` on a sent user message bubble with high-contrast elevated fill
    /// and accent ink so mentions stand out clearly on `bgBubble` in both light and dark appearances.
    nonisolated static func highlightUserMentions(_ base: NSAttributedString, text: String, agents: [AgentMention]?, style: TranscriptStyle) -> NSAttributedString {
        guard let agents, !agents.isEmpty else { return base }
        let labels = agents.map { agentMentionLabel(mention: $0, fallbackLabel: builtinAgentLabel($0.backendId)) }
        let ranges = mentionRanges(text: text, labels: labels)
        guard !ranges.isEmpty else { return base }
        let marked = NSMutableAttributedString(attributedString: base)
        let chipFill = style.dark ? style.color(\.fg, 0.10) : style.color(\.bgElevated, 0.75)
        let chipForeground = style.color(\.accent)
        let characters = marked.mutableString
        let breathing = MarkdownStyle.inlineCodePad + MarkdownStyle.inlineCodeMargin
        func isSpace(_ unit: unichar) -> Bool { unit == 0x20 || unit == 0xA0 || unit == 0x202F || unit == 0x09 || unit == 0x0A }
        func addKern(_ delta: CGFloat, at index: Int) {
            guard delta > 0, index >= 0, index < characters.length else { return }
            let current = marked.attribute(.kern, at: index, effectiveRange: nil) as? CGFloat ?? 0
            marked.addAttribute(.kern, value: current + delta, range: NSRange(location: index, length: 1))
        }
        for range in ranges {
            let nsRange = NSRange(location: Int(range.start), length: Int(range.end - range.start))
            guard nsRange.location >= 0, nsRange.length > 0, NSMaxRange(nsRange) <= marked.length else { continue }
            marked.addAttribute(.riffetCodeChip, value: chipFill, range: nsRange)
            marked.addAttribute(.foregroundColor, value: chipForeground, range: nsRange)
            if nsRange.location > 0 {
                let prev = characters.character(at: nsRange.location - 1)
                addKern(isSpace(prev) ? 2 : breathing, at: nsRange.location - 1)
            }
            let after = NSMaxRange(nsRange)
            if after < characters.length {
                let next = characters.character(at: after)
                addKern(isSpace(next) ? 2 : breathing, at: after - 1)
            }
        }
        return marked
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

extension RowBuilder {
    mutating func placeCallRow(_ projected: AgentCallRowProjection, key: String, x: CGFloat, y: CGFloat, width: CGFloat) -> CGFloat {
        let spec = CallRowSpec.fromProjection(projected, key: key, previewOpen: ui.isOpen("call-preview:\(key)"), activeCallId: callContext.activeCallId, teamMembers: callContext.teamMembers, memberAvatarURLs: callContext.memberAvatarURLs)
        if spec.isWorking { markTicking() }
        let h = CallRowView.measureHeight(spec, style: style, width: width)
        appendFragment(Fragment(frame: CGRect(x: x, y: y + Space.xxs, width: width, height: h), kind: .callRow(spec)))
        return h + Space.xxs * 2
    }

    /// Renders a returned `[Riffet 调用结果]` delivery envelope as a collaborative bubble with sender attribution.
    mutating func placeDeliveryBubble(body message: String, sender: String, sessionId: String, detail: String?, right: CGFloat, limit: CGFloat, y: CGFloat) -> CGFloat {
        var cursor = y
        let padX: CGFloat = 16
        let body = text.plain(message, size: MarkdownStyle.bodySize, color: style.color(\.fg), lineHeight: MarkdownStyle.bodyLineHeight, linkify: true)
        let layout = TextLayout(body, width: max(44, limit - padX * 2))
        let multiLine = Self.textLineCount(layout) > 1
        let padY: CGFloat = multiLine ? 12 : 10
        let bubbleWidth = min(limit, max(44, layout.size.width + padX * 2))
        let bubble = CGSize(width: bubbleWidth, height: layout.size.height + padY * 2)
        let origin = CGPoint(x: right - bubble.width, y: cursor)
        fragments.append(Fragment(
            frame: CGRect(origin: origin, size: bubble),
            kind: .box(BoxSpec(fill: style.color(\.accentSoft), stroke: style.color(\.accent, 0.15), radius: style.radii.floating))
        ))
        let textX = bubbleWidth == 44 ? origin.x + max(0, (bubbleWidth - layout.size.width) / 2) : origin.x + padX
        fragments.append(Fragment(
            frame: CGRect(x: textX, y: origin.y + padY, width: layout.size.width, height: layout.size.height),
            kind: .text(layout, selectable: true)
        ))
        cursor += bubble.height + 4
        let attribution = NSMutableAttributedString()
        let nameAttr = NSMutableAttributedString(attributedString: text.plain(sender, size: RiffetTextSize.xs.size, weight: .medium, color: style.color(\.fg3)))
        if !sessionId.isEmpty {
            nameAttr.addAttribute(.link, value: SessionLink.url(sessionId), range: NSRange(location: 0, length: nameAttr.length))
        }
        attribution.append(nameAttr)
        if let detail, !detail.isEmpty {
            attribution.append(text.plain(" · \(detail)", size: RiffetTextSize.xs.size, color: style.color(\.fg4)))
        }
        let attrLayout = TextLayout(attribution, width: limit)
        fragments.append(Fragment(
            frame: CGRect(x: right - attrLayout.size.width, y: cursor, width: attrLayout.size.width, height: attrLayout.size.height),
            kind: .text(attrLayout, selectable: false)
        ))
        return (cursor + attrLayout.size.height) - y
    }

    mutating func flowImages(_ items: [(CGSize, ImageSpec)], right: CGFloat, width: CGFloat, y: CGFloat, spacing: CGFloat) -> CGFloat {
        var lines: [[(CGSize, ImageSpec)]] = [[]]
        var used: CGFloat = 0
        for item in items {
            if !lines[lines.count - 1].isEmpty, used + spacing + item.0.width > width {
                lines.append([])
                used = 0
            }
            used += (lines[lines.count - 1].isEmpty ? 0 : spacing) + item.0.width
            lines[lines.count - 1].append(item)
        }
        var cursor = y
        let radius = min(8, style.radii.container)
        for (index, line) in lines.enumerated() {
            if index > 0 { cursor += spacing }
            let lineWidth = line.reduce(0) { $0 + $1.0.width } + spacing * CGFloat(max(0, line.count - 1))
            var cx = right - lineWidth
            let height = line.map(\.0.height).max() ?? 0
            for item in line {
                let frame = CGRect(x: cx, y: cursor, width: item.0.width, height: item.0.height)
                if item.1.failed {
                    fragments.append(Fragment(frame: frame, kind: .box(BoxSpec(fill: style.color(\.bgSubtle), stroke: style.color(\.line), radius: radius))))
                }
                fragments.append(Fragment(frame: frame, kind: .image(item.1)))
                cx += item.0.width + spacing
            }
            cursor += height
        }
        return cursor - y
    }

    static func textLineCount(_ layout: TextLayout) -> Int {
        let glyphs = layout.manager.glyphRange(for: layout.container)
        var count = 0
        layout.manager.enumerateLineFragments(forGlyphRange: glyphs) { _, _, _, _, _ in count += 1 }
        return count
    }

    /// Extracts leading `> ` quote blocks from a user message. If no non-blank body remains, keeps
    /// the original message verbatim so quote-only prompts still render in a bubble.
    static func splitLeadingQuotes(_ text: String) -> (quotes: [String], body: String) {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var quotes: [String] = []
        var index = 0
        func isQuoteLine(_ line: String) -> Bool {
            line == ">" || line.hasPrefix("> ")
        }
        while index < lines.count && isQuoteLine(lines[index]) {
            var quote: [String] = []
            while index < lines.count && isQuoteLine(lines[index]) {
                let line = lines[index]
                quote.append(line.hasPrefix("> ") ? String(line.dropFirst(2)) : "")
                index += 1
            }
            quotes.append(quote.joined(separator: "\n"))
            while index < lines.count && lines[index].trimmingCharacters(in: .whitespaces).isEmpty {
                index += 1
            }
        }
        guard !quotes.isEmpty else { return ([], text) }
        let body = index < lines.count ? lines[index...].joined(separator: "\n") : ""
        guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return ([], text) }
        return (quotes, body)
    }

    /// Semantic SF Symbol for a non-image file attachment across the 8 design-spec categories (§5.2).
    static func fileAttachmentSymbol(name: String, mimeType: String?) -> String {
        let ext = (name as NSString).pathExtension.lowercased()
        let mime = mimeType?.lowercased() ?? ""
        if ext == "pdf" || mime == "application/pdf" { return "doc.richtext" }
        if ["csv", "tsv", "xls", "xlsx", "numbers", "ods"].contains(ext) || mime.contains("csv") || mime.contains("spreadsheet") || mime.contains("excel") {
            return "tablecells"
        }
        if [
            "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs", "kt", "kts", "java", "py", "rs", "go",
            "c", "h", "cpp", "hpp", "cc", "cs", "rb", "php", "sh", "bash", "zsh", "fish",
            "json", "yaml", "yml", "toml", "xml", "html", "htm", "css", "scss", "less", "sql",
            "gradle", "pbxproj", "dockerfile", "makefile", "lua", "r", "m", "mm", "vue", "svelte",
        ].contains(ext) || mime.contains("json") || mime.contains("javascript") || mime.contains("xml") {
            return "chevron.left.forwardslash.chevron.right"
        }
        if ["md", "markdown", "txt", "rtf", "doc", "docx", "pages", "odt", "log"].contains(ext) || mime.hasPrefix("text/") {
            return "doc.text"
        }
        if ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "dmg", "pkg", "jar", "war"].contains(ext) || mime.contains("zip") || mime.contains("compressed") || mime.contains("archive") {
            return "doc.zipper"
        }
        if ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aiff", "wma"].contains(ext) || mime.hasPrefix("audio/") {
            return "waveform"
        }
        if ["mp4", "mov", "m4v", "mkv", "avi", "webm", "wmv", "flv"].contains(ext) || mime.hasPrefix("video/") {
            return "film"
        }
        return "doc"
    }

    /// Middle-truncates a filename while preserving its extension (`architecture-…-v2.pdf`).
    static func middleTruncatedFilename(_ name: String, maxLength: Int = 32) -> String {
        guard name.count > maxLength else { return name }
        let ext = (name as NSString).pathExtension
        let stem = ext.isEmpty ? name : (name as NSString).deletingPathExtension
        let suffix = ext.isEmpty ? "" : ".\(ext)"
        let budget = max(6, maxLength - suffix.count - 1)
        if stem.count <= budget { return name }
        let tailCount = min(max(3, budget / 3), stem.count / 2)
        let headCount = max(3, budget - tailCount)
        return "\(stem.prefix(headCount))…\(stem.suffix(tailCount))\(suffix)"
    }
}

/// Pure AppKit fragment view for `CallRowSpec`; hover and tooltips are routed through `TranscriptController`.
@MainActor
final class CallRowView: FragmentView, HoverTarget {
    private var spec: CallRowSpec?
    private var hovering = false
    private var hoveringPreview = false
    private var spinner: NSProgressIndicator?
    private var avatarImage: NSImage?
    private var avatarURL: String?
    private var avatarTask: Task<Void, Never>?
    private var previewToggleRect: CGRect = .zero

    deinit {
        avatarTask?.cancel()
    }

    func configure(_ spec: CallRowSpec) {
        let changed = self.spec != spec
        self.spec = spec
        help = spec.canOpen ? String(localized: "打开调用分屏") : nil
        syncSpinner(running: spec.isWorking)
        loadAvatarIfNeeded(url: spec.memberAvatarURL)
        if changed { needsDisplay = true }
    }

    func setHovered(_ on: Bool) {
        guard hovering != on else { return }
        hovering = on
        if !on { hoveringPreview = false }
        needsDisplay = true
    }

    func cursor(at point: NSPoint) -> NSCursor {
        guard let spec else { return .arrow }
        if spec.hasPreview && previewToggleRect.contains(point) { return .pointingHand }
        return spec.canOpen ? .pointingHand : .arrow
    }

    override func mouseMoved(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let overPreview = previewToggleRect.contains(point)
        if overPreview != hoveringPreview {
            hoveringPreview = overPreview
            needsDisplay = true
        }
    }

    override func mouseUp(with event: NSEvent) {
        guard let spec else { return }
        let point = convert(event.locationInWindow, from: nil)
        guard bounds.contains(point) else { return }
        if spec.hasPreview, previewToggleRect.contains(point) {
            host?.perform(.toggle("call-preview:\(spec.key)"))
            return
        }
        if let callId = spec.callId {
            host?.perform(.openCall(id: callId))
        } else if spec.hasPreview {
            host?.perform(.toggle("call-preview:\(spec.key)"))
        }
    }

    override func layout() {
        super.layout()
        if let spinner {
            let side = RiffetTextSize.sm.size
            let top = Space.sm + (Self.headerLineHeight(host?.style) - side) / 2
            spinner.frame = CGRect(x: Space.md, y: top, width: side, height: side)
        }
    }

    private func syncSpinner(running: Bool) {
        if running {
            if spinner == nil {
                let indicator = NSProgressIndicator()
                indicator.style = .spinning
                indicator.controlSize = .mini
                indicator.isIndeterminate = true
                indicator.usesThreadedAnimation = true
                indicator.startAnimation(nil)
                addSubview(indicator)
                spinner = indicator
                needsLayout = true
            }
        } else if let spinner {
            spinner.stopAnimation(nil)
            spinner.removeFromSuperview()
            self.spinner = nil
        }
    }

    private func loadAvatarIfNeeded(url: String?) {
        guard url != avatarURL else { return }
        avatarTask?.cancel()
        avatarTask = nil
        avatarURL = url
        guard let url else { avatarImage = nil; return }
        if let cached = ImageLoader.shared.cached(for: .url(url), projectId: nil) {
            avatarImage = cached
            needsDisplay = true
            return
        }
        avatarImage = nil
        avatarTask = Task { [weak self] in
            let loaded = await ImageLoader.shared.image(for: .url(url), projectId: nil)
            guard !Task.isCancelled, let self, self.avatarURL == url else { return }
            self.avatarImage = loaded
            self.needsDisplay = true
        }
    }

    static func headerLineHeight(_ style: TranscriptStyle?) -> CGFloat {
        let scale = style?.scale ?? 1
        return (RiffetTextSize.xl.size * scale).rounded()
    }

    /// Computes exact layout height off the main thread for `RowBuilder`.
    nonisolated static func measureHeight(_ spec: CallRowSpec, style: TranscriptStyle, width: CGFloat) -> CGFloat {
        let headerH = (RiffetTextSize.xl.size * style.scale).rounded()
        var height = Space.sm + headerH + Space.sm
        if spec.isWorking, let latest = spec.latest, !latest.isEmpty {
            height += (RiffetTextSize.base.size * style.scale).rounded() + Space.xxs
        }
        if spec.previewOpen, let preview = spec.answerPreview, !preview.isEmpty {
            let insetX = Space.md * 2
            let textW = max(80, width - insetX)
            let attr = NSAttributedString(string: preview, attributes: [
                .font: style.font(RiffetTextSize.xs.size),
            ])
            let layout = TextLayout(attr, width: textW, maximumLines: 6)
            height += Space.sm + 1 + Space.sm + layout.size.height + Space.xs
        }
        return ceil(height)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let spec, let style = host?.style, let ctx = NSGraphicsContext.current?.cgContext else { return }
        let radius = style.radii.container
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)

        // Single-step neutral surface: white paper -> subtle tint at rest, neutral active fill when open in split.
        let fill: NSColor = if spec.isCurrent {
            style.color(\.bgActive)
        } else if hovering && spec.canOpen {
            style.color(\.bgHover)
        } else {
            style.color(\.bgSubtle)
        }
        let stroke: NSColor = spec.isCurrent ? style.color(\.lineStrong) : style.color(\.line)

        ctx.saveGState()
        ctx.addPath(path)
        ctx.setFillColor(fill.cgColor)
        ctx.fillPath()
        ctx.addPath(path)
        ctx.setStrokeColor(stroke.cgColor)
        ctx.setLineWidth(1)
        ctx.strokePath()
        ctx.restoreGState()

        let headerH = Self.headerLineHeight(style)
        let headerY = Space.sm
        let iconSize = RiffetTextSize.lg.size
        let iconRect = CGRect(x: Space.md, y: headerY + (headerH - iconSize) / 2, width: iconSize, height: iconSize)

        if !spec.isWorking {
            drawLeadingMark(spec, in: iconRect, style: style, ctx: ctx)
        }

        // Right-edge controls: chevron.right (open split), optional reply preview chevron, and status pill.
        var trailingX = bounds.width - Space.md
        if spec.canOpen {
            let arrowSize = RiffetTextSize.xs.size
            let arrowRect = CGRect(x: trailingX - arrowSize, y: headerY + (headerH - arrowSize) / 2, width: arrowSize, height: arrowSize)
            let arrowColor: NSColor = spec.isCurrent ? style.color(\.fg2) : hovering ? style.color(\.fg3) : style.color(\.fg4)
            symbolImage("chevron.right", size: style.s(RiffetTextSize.x2xs.size), weight: .medium, color: arrowColor)?
                .drawSymbol(in: arrowRect, of: self)
            trailingX = arrowRect.minX - Space.xs
        }

        if spec.hasPreview {
            let btnSize = RiffetTextSize.lg.size + Space.xs
            previewToggleRect = CGRect(x: trailingX - btnSize, y: headerY + (headerH - btnSize) / 2, width: btnSize, height: btnSize)
            if hoveringPreview {
                let hoverPath = CGPath(roundedRect: previewToggleRect, cornerWidth: Space.xs, cornerHeight: Space.xs, transform: nil)
                ctx.saveGState()
                ctx.addPath(hoverPath)
                ctx.setFillColor(style.color(\.bgActive).cgColor)
                ctx.fillPath()
                ctx.restoreGState()
            }
            let symSize = RiffetTextSize.x2xs.size
            let symRect = CGRect(x: previewToggleRect.midX - symSize / 2, y: previewToggleRect.midY - symSize / 2, width: symSize, height: symSize)
            symbolImage(spec.previewOpen ? "chevron.up" : "chevron.down", size: style.s(RiffetTextSize.x2xs.size), weight: .medium, color: hoveringPreview ? style.color(\.fg) : style.color(\.fg3))?
                .drawSymbol(in: symRect, of: self)
            trailingX = previewToggleRect.minX - Space.xs
        } else {
            previewToggleRect = .zero
        }

        if let statusText = spec.statusText {
            let statusColor: NSColor = spec.isWaiting ? style.color(\.warning) : spec.isFailed ? style.color(\.danger) : style.color(\.fg4)
            let statusAttr = NSAttributedString(string: statusText, attributes: [
                .font: style.font(RiffetTextSize.x2xs.size, .medium),
                .foregroundColor: statusColor,
            ])
            let w = ceil(statusAttr.lineWidth) + (spec.isWaiting ? Space.sm : 0)
            let pillH = RiffetTextSize.lg.size + Space.xxs
            let statusRect = CGRect(x: trailingX - w, y: headerY + (headerH - pillH) / 2, width: w, height: pillH)
            if spec.isWaiting {
                let pillPath = CGPath(roundedRect: statusRect, cornerWidth: pillH / 2, cornerHeight: pillH / 2, transform: nil)
                ctx.saveGState()
                ctx.addPath(pillPath)
                ctx.setFillColor(style.color(\.warningSoft).cgColor)
                ctx.fillPath()
                ctx.addPath(pillPath)
                ctx.setStrokeColor(style.color(\.warning, 0.45).cgColor)
                ctx.setLineWidth(1)
                ctx.strokePath()
                ctx.restoreGState()
                statusAttr.drawLine(in: statusRect.insetBy(dx: Space.xs, dy: 0))
            } else {
                statusAttr.drawLine(in: statusRect)
            }
            trailingX = statusRect.minX - Space.sm
        }

        // Title + actor/model metadata on the header row.
        let textX = iconRect.maxX + Space.sm
        let availableW = max(24, trailingX - textX)
        let titleAttr = NSAttributedString(string: spec.title, attributes: [
            .font: style.font(RiffetTextSize.sm.size, .medium),
            .foregroundColor: spec.isCurrent || hovering ? style.color(\.fg) : style.color(\.fg),
        ])
        let detailText = spec.detailLine
        if detailText.isEmpty {
            titleAttr.drawLine(in: CGRect(x: textX, y: headerY, width: availableW, height: headerH))
        } else {
            let detailAttr = NSAttributedString(string: detailText, attributes: [
                .font: style.font(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.fg3),
            ])
            let titleW = min(ceil(titleAttr.lineWidth), availableW * 0.65)
            titleAttr.drawLine(in: CGRect(x: textX, y: headerY, width: titleW, height: headerH))
            let detailX = textX + titleW + Space.sm
            let detailW = max(0, trailingX - detailX)
            if detailW > Space.xl {
                detailAttr.drawLine(in: CGRect(x: detailX, y: headerY, width: detailW, height: headerH))
            }
        }

        var cursorY = headerY + headerH

        // Live progress line while the callee is working.
        if spec.isWorking, let latest = spec.latest, !latest.isEmpty {
            cursorY += Space.xxs
            let lineH = (RiffetTextSize.base.size * style.scale).rounded()
            let latestAttr = NSAttributedString(string: latest, attributes: [
                .font: style.font(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.fg3),
            ])
            latestAttr.drawLine(in: CGRect(x: textX, y: cursorY, width: max(24, bounds.width - textX - Space.md), height: lineH))
            cursorY += lineH
        }

        // Optional inline reply preview when toggled open.
        if spec.previewOpen, let preview = spec.answerPreview, !preview.isEmpty {
            cursorY += Space.sm
            ctx.saveGState()
            ctx.setFillColor(style.color(\.line).cgColor)
            ctx.fill(CGRect(x: Space.md, y: cursorY, width: bounds.width - Space.md * 2, height: 1))
            ctx.restoreGState()
            cursorY += 1 + Space.sm
            let previewW = max(80, bounds.width - Space.md * 2)
            let previewAttr = NSAttributedString(string: preview, attributes: [
                .font: style.font(RiffetTextSize.xs.size),
                .foregroundColor: style.color(\.fg2),
            ])
            let layout = TextLayout(previewAttr, width: previewW, maximumLines: 6)
            let range = layout.manager.glyphRange(for: layout.container)
            layout.manager.drawBackground(forGlyphRange: range, at: NSPoint(x: Space.md, y: cursorY))
            layout.manager.drawGlyphs(forGlyphRange: range, at: NSPoint(x: Space.md, y: cursorY))
        }
    }

    private func drawLeadingMark(_ spec: CallRowSpec, in rect: CGRect, style: TranscriptStyle, ctx: CGContext) {
        if spec.memberId != nil {
            ctx.saveGState()
            ctx.addEllipse(in: rect)
            ctx.clip()
            if let avatarImage {
                avatarImage.draw(in: rect)
            } else {
                ctx.setFillColor(style.color(\.bgActive).cgColor)
                ctx.fill(rect)
                if let emoji = spec.memberEmoji, !emoji.isEmpty {
                    let attr = NSAttributedString(string: emoji, attributes: [.font: style.font(RiffetTextSize.x2xs.size)])
                    attr.drawLine(in: rect)
                } else if let initial = spec.memberInitial, !initial.isEmpty {
                    let attr = NSAttributedString(string: initial, attributes: [
                        .font: style.font(RiffetTextSize.x2xs.size, .medium),
                        .foregroundColor: style.color(\.fg2),
                    ])
                    let w = attr.lineWidth
                    attr.drawLine(in: CGRect(x: rect.midX - w / 2, y: rect.minY, width: w, height: rect.height))
                }
            }
            ctx.restoreGState()
            return
        }

        if let backendId = spec.backendId {
            let paths = AgentMarkGlyphs.paths(for: backendId)
            if !paths.isEmpty {
                let color = Self.agentNSColor(backendId, style: style)
                let scale = rect.width / 24
                ctx.saveGState()
                ctx.translateBy(x: rect.minX, y: rect.minY)
                ctx.scaleBy(x: scale, y: scale)
                ctx.setFillColor(color.cgColor)
                for path in paths {
                    ctx.addPath(path.cgPath)
                    ctx.fillPath()
                }
                ctx.restoreGState()
                return
            }
        }

        let fallbackColor = spec.isFailed ? style.color(\.danger) : style.color(\.fg3)
        symbolImage("sparkles", size: style.s(RiffetTextSize.xs.size), color: fallbackColor)?
            .drawSymbol(in: rect.insetBy(dx: Space.xxs, dy: Space.xxs), of: self)
    }

    private static func agentNSColor(_ backendId: String, style: TranscriptStyle) -> NSColor {
        switch backendId.lowercased() {
        case "cursor": style.color(\.agentCursor)
        case "codex": style.color(\.agentCodex)
        case "claude": style.color(\.agentClaude)
        case "dsh", "deepseek": style.color(\.agentDsh)
        default: style.color(\.fg2)
        }
    }
}

/// SwiftUI view rendering `CallRowSpec` for Mac offscreen light/dark screenshot acceptance.
struct TranscriptCallRowPreview: View {
    let spec: CallRowSpec
    var onOpen: () -> Void = {}
    var onTogglePreview: () -> Void = {}
    @Environment(\.palette) private var palette
    @State private var hovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Space.sm) {
                leadingIcon
                Text(spec.title)
                    .font(RiffetFont.text(RiffetTextSize.sm, weight: .medium))
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                if !spec.detailLine.isEmpty {
                    Text(spec.detailLine)
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                }
                Spacer(minLength: Space.xs)
                if let statusText = spec.statusText {
                    statusBadge(statusText)
                }
                if spec.hasPreview {
                    Button(action: onTogglePreview) {
                        Image(icon: spec.previewOpen ? "chevron.up" : "chevron.down")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg3)
                    }
                    .buttonStyle(IconButtonStyle(size: RiffetTextSize.xl.size))
                    .tip(spec.previewOpen ? String(localized: "收起回复预览") : String(localized: "展开回复预览"))
                    .accessibilityLabel(spec.previewOpen ? String(localized: "收起回复预览") : String(localized: "展开回复预览"))
                }
                if spec.canOpen {
                    Image(icon: "chevron.right")
                        .font(RiffetFont.footnote)
                        .foregroundStyle(spec.isCurrent ? palette.fg2 : palette.fg4)
                        .accessibilityHidden(true)
                }
            }
            if spec.isWorking, let latest = spec.latest, !latest.isEmpty {
                Text(latest)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
                    .padding(.leading, Space.xl)
                    .padding(.top, Space.xxs)
            }
            if spec.previewOpen, let preview = spec.answerPreview, !preview.isEmpty {
                Rectangle()
                    .fill(palette.line)
                    .frame(height: 1)
                    .padding(.vertical, Space.sm)
                Text(preview)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg2)
                    .lineLimit(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm)
        .background(
            spec.isCurrent ? palette.bgActive : (hovering && spec.canOpen ? palette.bgHover : palette.bgSubtle),
            in: RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
        )
        .overlay {
            if spec.isCurrent {
                RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                    .strokeBorder(palette.lineStrong, lineWidth: 0.5)
            }
        }
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .onTapGesture { if spec.canOpen { onOpen() } }
    }

    @ViewBuilder
    private var leadingIcon: some View {
        if spec.isWorking {
            Spinner(size: .mini).frame(width: Space.lg, height: Space.lg)
        } else if spec.memberId != nil {
            ZStack {
                Circle().fill(palette.bgActive)
                if let emoji = spec.memberEmoji, !emoji.isEmpty {
                    Text(emoji).font(RiffetFont.footnote)
                } else {
                    Text(spec.memberInitial ?? "M")
                        .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                        .foregroundStyle(palette.fg2)
                }
            }
            .frame(width: Space.lg, height: Space.lg)
        } else if let backendId = spec.backendId {
            AgentIcon(id: backendId, size: Space.lg, color: agentMarkColor(backendId, palette) ?? palette.fg2)
        } else {
            Image(icon: "sparkles")
                .font(RiffetFont.caption)
                .foregroundStyle(spec.isFailed ? palette.danger : palette.fg3)
                .frame(width: Space.lg, height: Space.lg)
        }
    }

    @ViewBuilder
    private func statusBadge(_ text: String) -> some View {
        if spec.isWaiting {
            Text(text)
                .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                .foregroundStyle(palette.warning)
                .padding(.horizontal, Space.xs)
                .padding(.vertical, Space.xxs)
                .background(palette.warningSoft, in: Capsule())
                .overlay(Capsule().strokeBorder(palette.warning.opacity(0.45), lineWidth: 1))
        } else {
            Text(text)
                .font(RiffetFont.footnote)
                .foregroundStyle(spec.isFailed ? palette.danger : palette.fg4)
        }
    }
}
