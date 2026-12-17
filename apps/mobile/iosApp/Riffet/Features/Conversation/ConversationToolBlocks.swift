import SwiftUI
import UIKit
import RiffetKit

/// Sizes every diff line to at least the viewport width (or the widest line), so add/delete backgrounds
/// extend edge to edge inside a horizontal `ScrollView` without wrapping. Caches subview measurements
/// across `sizeThatFits` and `placeSubviews` so each row is measured once per layout pass.
private struct DiffTableLayout: Layout {
    let minWidth: CGFloat

    struct Cache {
        var sizes: [CGSize] = []
    }

    func makeCache(subviews: Subviews) -> Cache { Cache() }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        var width = minWidth
        var height: CGFloat = 0
        cache.sizes.removeAll(keepingCapacity: true)
        cache.sizes.reserveCapacity(subviews.count)
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            cache.sizes.append(size)
            width = max(width, size.width)
            height += size.height
        }
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        var y = bounds.minY
        for (index, subview) in subviews.enumerated() {
            let size = index < cache.sizes.count ? cache.sizes[index] : subview.sizeThatFits(.unspecified)
            subview.place(
                at: CGPoint(x: bounds.minX, y: y),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: bounds.width, height: size.height)
            )
            y += size.height
        }
    }
}

/// Non-observable memo so first-frame highlighting is synchronous without re-running on `viewportWidth` updates.
private final class DiffHighlightMemo {
    var key = ""
    var lines: [AttributedString?]?
}

/// One file's changes in the call (Android `DiffBlock.kt`): bordered card with `bgSubtle` header
/// (clickable path, copy, download, coloured `+N −N`, created/deleted badge), dual old/new line-number
/// columns, strong marker gutter, Rust syntax highlighting, and non-wrapping horizontal scroll.
struct ConversationToolDiff: View {
    let diff: ToolBlockDiff
    let workbench: Workbench
    let projectID: String
    let stateID: String
    @State private var expanded = false
    @State private var viewportWidth: CGFloat = 0
    @State private var highlightMemo = DiffHighlightMemo()
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(ThemeStore.self) private var themeStore
    @Environment(\.conversationReadAction) private var readAction
    @Environment(\.conversationDisclosureState) private var disclosureState
    @ScaledMetric(relativeTo: .footnote) private var monoSize = RiffetText.monoSmall.baseSize
    private static let shownLines = 80
    private var isExpanded: Bool {
        get { disclosureState?[stateID + ".expanded"] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState[stateID + ".expanded"] = newValue }
            else { expanded = newValue }
        }
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous)
        let added = diff.diff.map { Int($0.added) } ?? diff.file.counted.map { Int($0.added) } ?? 0
        let removed = diff.diff.map { Int($0.removed) } ?? diff.file.counted.map { Int($0.removed) } ?? 0
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                if let path = diff.path {
                    NavigationLink {
                        ConversationFilePage(workbench: workbench, projectID: projectID, path: path)
                    } label: {
                        Text(verbatim: path)
                            .riffetFont(.monoSmall)
                            .foregroundStyle(palette.fg2)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(minHeight: TranscriptRowMetrics.diffHeaderHeight)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .layoutPriority(0)

                    RiffetCopyButton(
                        text: path,
                        label: String(localized: "复制路径", bundle: .riffet),
                        width: TranscriptRowMetrics.actionButtonSize,
                        height: TranscriptRowMetrics.actionButtonSize
                    )
                    ToolFileDownloadButton(
                        workbench: workbench,
                        projectID: projectID,
                        path: path,
                        size: TranscriptRowMetrics.actionButtonSize
                    )
                } else {
                    Text(String(localized: "变更文件", bundle: .riffet))
                        .riffetFont(.label, weight: .regular)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                }
                Spacer(minLength: TranscriptRowMetrics.badgeGap)
                HStack(spacing: TranscriptRowMetrics.badgeGap) {
                    if added > 0 {
                        Text(verbatim: "+\(added)").riffetFont(.monoSmall).foregroundStyle(palette.success).fixedSize()
                    }
                    if removed > 0 {
                        Text(verbatim: "−\(removed)").riffetFont(.monoSmall).foregroundStyle(palette.danger).fixedSize()
                    }
                    if diff.created || diff.deleted {
                        Text(diff.created ? String(localized: "新文件", bundle: .riffet) : String(localized: "已删除", bundle: .riffet))
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg3)
                            .fixedSize()
                    }
                }
                .layoutPriority(1)
            }
            .frame(minHeight: TranscriptRowMetrics.diffHeaderHeight)
            .padding(.horizontal, TranscriptRowMetrics.diffHeaderPadH)
            .background(palette.bgSubtle)

            Rectangle().fill(palette.line).frame(height: 0.5)

            if let lines = diff.diff?.lines {
                let count = isExpanded ? lines.count : min(Self.shownLines, lines.count)
                let visibleLines = Array(lines.prefix(count))
                let styled = memoizedHighlights(for: visibleLines)
                let numWidth = lineNumberColumnWidth(for: visibleLines)
                ScrollView(.horizontal, showsIndicators: true) {
                    DiffTableLayout(minWidth: viewportWidth) {
                        ForEach(visibleLines.indices, id: \.self) { index in
                            diffLineRow(visibleLines[index], highlighted: styled?[index], numberWidth: numWidth)
                        }
                    }
                    .padding(.vertical, TranscriptRowMetrics.diffBodyPadV)
                }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .defaultScrollAnchor(.leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
                    if abs(width - viewportWidth) > 0.5 { viewportWidth = width }
                }

                if lines.count > Self.shownLines {
                    Rectangle().fill(palette.line).frame(height: 0.5)
                    Button {
                        readAction()
                        isExpanded.toggle()
                    } label: {
                        Text(isExpanded ? String(localized: "收起变更", bundle: .riffet) : String(localized: "展开全部 \(lines.count) 行变更", bundle: .riffet))
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg2)
                            .frame(maxWidth: .infinity, minHeight: TranscriptRowMetrics.rowHeight, alignment: .leading)
                            .padding(.horizontal, TranscriptRowMetrics.diffHeaderPadH)
                            .background(palette.bgSubtle)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            } else if diff.binary || diff.file.counted != nil {
                Text(diff.binary ? String(localized: "二进制文件", bundle: .riffet) : String(localized: "改动过大，未保留内容", bundle: .riffet))
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
                    .padding(.horizontal, TranscriptRowMetrics.diffHeaderPadH)
                    .padding(.vertical, TranscriptRowMetrics.codeBlockPadV)
            }
        }
        .clipShape(shape)
        .overlay(shape.stroke(palette.line, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
    }

    private func lineNumberColumnWidth(for lines: [DiffLine]) -> CGFloat {
        var maxNo: Int64 = 999
        for line in lines {
            if let old = line.oldNo?.int64Value, old > maxNo { maxNo = old }
            if let new = line.newNo?.int64Value, new > maxNo { maxNo = new }
        }
        let digits = max(3, String(maxNo).count)
        let scaled = ceil(CGFloat(digits) * monoSize * 0.65) + TranscriptRowMetrics.diffLineNumberPadTrail + TranscriptRowMetrics.diffCodeLead
        return max(TranscriptRowMetrics.diffLineNumberWidth, scaled)
    }

    @ViewBuilder
    private func diffLineRow(_ line: DiffLine, highlighted: AttributedString?, numberWidth: CGFloat) -> some View {
        if line.type == .gap {
            HStack(spacing: 0) {
                Text(verbatim: line.text)
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
                    .padding(.horizontal, TranscriptRowMetrics.diffHeaderPadH)
                    .padding(.vertical, TranscriptRowMetrics.diffGapPadV)
                Spacer(minLength: 0)
            }
            .background(palette.bgSubtle)
        } else {
            let rowBg: Color = switch line.type {
            case .add: palette.diffAdd
            case .del: palette.diffDel
            default: .clear
            }
            let markerBg: Color = switch line.type {
            case .add: palette.diffAddStrong
            case .del: palette.diffDelStrong
            default: .clear
            }
            let marker: String = switch line.type {
            case .add: "+"
            case .del: "−"
            default: " "
            }
            let markerColor: Color = switch line.type {
            case .add: palette.success
            case .del: palette.danger
            default: palette.fg4
            }
            let cleanText = line.text.hasSuffix("\r") ? String(line.text.dropLast()) : line.text
            HStack(spacing: 0) {
                lineNumber(line.type == .add ? nil : line.oldNo, width: numberWidth)
                lineNumber(line.type == .del ? nil : line.newNo, width: numberWidth)
                Text(verbatim: marker)
                    .riffetFont(.monoSmall)
                    .foregroundStyle(markerColor)
                    .frame(width: TranscriptRowMetrics.diffMarkerWidth)
                    .frame(minHeight: TranscriptRowMetrics.diffLineHeight)
                    .background(markerBg)
                Group {
                    if let highlighted, !highlighted.characters.isEmpty {
                        Text(highlighted)
                    } else {
                        Text(verbatim: cleanText.isEmpty ? " " : cleanText)
                    }
                }
                .riffetFont(.monoSmall)
                .foregroundStyle(palette.fg)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.leading, TranscriptRowMetrics.diffCodeLead)
                .padding(.trailing, TranscriptRowMetrics.diffCodeTrail)
                Spacer(minLength: 0)
            }
            .frame(minHeight: TranscriptRowMetrics.diffLineHeight)
            .background(rowBg)
        }
    }

    private func lineNumber(_ value: KotlinLong?, width: CGFloat) -> some View {
        Text(verbatim: value.map { "\($0)" } ?? "")
            .riffetFont(.monoSmall)
            .foregroundStyle(palette.fg4)
            .lineLimit(1)
            .frame(width: width, alignment: .trailing)
            .padding(.trailing, TranscriptRowMetrics.diffLineNumberPadTrail)
    }

    private func memoizedHighlights(for lines: [DiffLine]) -> [AttributedString?]? {
        let codeTheme = themeStore.codeTheme
        let key = "\(stateID)|\(lines.count)|\(palette.id)|\(codeTheme.id)|\(colorScheme == .dark)"
        if highlightMemo.key == key { return highlightMemo.lines }
        let computed = Self.highlightedLines(for: lines, path: diff.path, palette: palette, codeTheme: codeTheme, dark: colorScheme == .dark)
        highlightMemo.key = key
        highlightMemo.lines = computed
        return computed
    }

    /// Highlights diff lines via native Rust syntax scanner and splits per line on raw UTF-8 `0x0A`
    /// after stripping trailing `\r`, so CRLF files never lose syntax highlighting.
    private static func highlightedLines(
        for lines: [DiffLine],
        path: String?,
        palette: Palette,
        codeTheme: RiffetCodeThemeValues,
        dark: Bool
    ) -> [AttributedString?]? {
        guard let path, let language = ConversationSyntax.language(forPath: path) else { return nil }
        let joined = lines.map { line -> String in
            guard line.type != .gap else { return "" }
            return line.text.hasSuffix("\r") ? String(line.text.dropLast()) : line.text
        }.joined(separator: "\n")
        guard let result = ConversationSyntax.shared.highlightNativeSync(joined, language: language) else { return nil }
        let commentItalic = (dark ? codeTheme.dark : codeTheme.light).commentItalic
        var output: [AttributedString?] = []
        output.reserveCapacity(lines.count)
        var current = AttributedString()
        for run in result.runs {
            let segments = run.text.utf8.split(separator: 0x0A, omittingEmptySubsequences: false)
            for (idx, utf8) in segments.enumerated() {
                if idx > 0 {
                    output.append(current)
                    current = AttributedString()
                }
                guard !utf8.isEmpty else { continue }
                var part = AttributedString(String(decoding: utf8, as: UTF8.self))
                if let color = syntaxColor(for: run.token, palette: palette, codeTheme: codeTheme) {
                    part.foregroundColor = color
                }
                if run.token == "comment" && commentItalic {
                    part.inlinePresentationIntent = .emphasized
                }
                current += part
            }
        }
        output.append(current)
        guard output.count == lines.count else { return nil }
        return output
    }

    private static func syntaxColor(for token: String?, palette: Palette, codeTheme: RiffetCodeThemeValues) -> Color? {
        switch token {
        case "comment": palette.codeColor(\.comment, codeTheme: codeTheme)
        case "punctuation": palette.fg3
        case "keyword": palette.codeColor(\.keyword, codeTheme: codeTheme)
        case "string": palette.codeColor(\.string, codeTheme: codeTheme)
        case "number": palette.codeColor(\.number, codeTheme: codeTheme)
        case "constant": palette.codeColor(\.constant, codeTheme: codeTheme)
        case "declaration": palette.codeColor(\.declaration, codeTheme: codeTheme)
        case "type": palette.codeColor(\.type, codeTheme: codeTheme)
        case "property": palette.codeColor(\.property, codeTheme: codeTheme)
        case "namespace": palette.codeColor(\.namespace, codeTheme: codeTheme)
        case "tag": palette.codeColor(\.tag, codeTheme: codeTheme)
        case "attribute": palette.codeColor(\.attribute, codeTheme: codeTheme)
        case "annotation": palette.codeColor(\.annotation, codeTheme: codeTheme)
        case "escape": palette.codeColor(\.escape, codeTheme: codeTheme)
        case "heading": palette.codeColor(\.heading, codeTheme: codeTheme)
        default: nil
        }
    }
}

/// Task notification row aligned with Android `TaskNotificationRow` (including diagnostics disclosure).
struct ConversationTaskNotice: View {
    let notice: TimelineItemTaskNotification
    let root: String?
    @State private var expanded = false
    @State private var diagnosticsOpen = false
    @Environment(\.palette) private var palette
    @Environment(\.conversationDisclosureState) private var disclosureState
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    private var isExpanded: Bool {
        get { disclosureState?["notice." + notice.key] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState["notice." + notice.key] = newValue }
            else { expanded = newValue }
        }
    }

    var body: some View {
        let view = taskNoticeView(item: notice, root: root)
        let extra = view.name?.extraCommands?.intValue ?? 0
        let hasInline = extra > 0 || !view.figures.isEmpty || view.unsettled
        TranscriptDisclosure(
            open: isExpanded,
            onToggle: { isExpanded.toggle() },
            danger: view.failed,
            accessibilityID: "notice.\(notice.key)"
        ) {
            TranscriptRunningMark(running: view.running) {
                Image(systemName: Self.symbol(view.kind))
                    .font(.system(size: iconSize))
                    .foregroundStyle(view.failed ? palette.danger : palette.fg4)
            }
        } title: {
            HStack(spacing: TranscriptRowMetrics.verbGap) {
                Text(view.headline)
                    .riffetFont(.label, weight: .regular)
                    .foregroundStyle(palette.fg2)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if let name = view.name {
                    Text(name.primary)
                        .riffetFont(name.primaryKind == "prose" ? .rowDetail : .monoSmall)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
        } inline: {
            if hasInline {
                HStack(spacing: TranscriptRowMetrics.badgeGap) {
                    if extra > 0 {
                        Text(verbatim: "+\(extra)").riffetFont(.monoSmall).foregroundStyle(palette.fg4).lineLimit(1)
                    }
                    if !view.figures.isEmpty {
                        Text(verbatim: view.figures.joined(separator: " · "))
                            .riffetFont(.caption)
                            .monospacedDigit()
                            .foregroundStyle(palette.fg4)
                            .lineLimit(1)
                    }
                    if view.unsettled {
                        TranscriptRowOutcome(failed: false)
                    }
                }
                .padding(.leading, TranscriptRowMetrics.metaGap)
            }
        } status: {
            EmptyView()
        } content: {
            if let name = view.name, name.primaryKind == "prose" {
                Text(name.primary).riffetFont(.rowDetail).foregroundStyle(palette.fg2).textSelection(.enabled)
            }
            if let command = notice.command {
                ConversationJobCommandBlock(command: command)
            }
            if let detail = notice.detail {
                ConversationJobOutputBlock(title: view.headline, text: detail)
            }
            let metaParts = [
                ServerTime.date(notice.event.createdAt)?.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale)),
                notice.tokens.map { "\(StatsMathKt.compactCount(value: $0.doubleValue)) tok" },
            ].compactMap { $0 }
            if !metaParts.isEmpty {
                Text(metaParts.joined(separator: " · ")).riffetFont(.caption).foregroundStyle(palette.fg3)
            }
            if notice.taskId != nil || notice.sourceStatus != nil {
                TranscriptDisclosure(open: diagnosticsOpen, onToggle: { diagnosticsOpen.toggle() }, showsLeading: false) {
                    EmptyView()
                } title: {
                    Text(String(localized: "诊断信息", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                } inline: {
                    EmptyView()
                } status: {
                    EmptyView()
                } content: {
                    if let taskId = notice.taskId {
                        ToolDetailChip(text: String(localized: "任务 ID：\(taskId)", bundle: .riffet), mono: true)
                    }
                    if let sourceStatus = notice.sourceStatus {
                        Text(String(localized: "CLI 状态：\(sourceStatus)", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                }
            }
        }
    }

    private static func symbol(_ kind: String) -> String {
        switch kind {
        case "subagent": "person.crop.circle"
        case "monitor": "eye"
        case "workflow": "repeat"
        default: "terminal"
        }
    }
}

/// Background shell row (Android `JobRow`), mutually exclusive with `ConversationTool`.
struct ConversationJob: View {
    let job: NativeJob
    let workbench: Workbench
    let projectID: String
    var inlineDetail: Bool = true
    @State private var expanded = false
    @Environment(\.palette) private var palette
    @Environment(\.conversationDisclosureState) private var disclosureState
    @ScaledMetric(relativeTo: .subheadline) private var iconSize = TranscriptRowMetrics.iconSize
    private var isExpanded: Bool {
        get { disclosureState?["job." + job.toolCallId] ?? expanded }
        nonmutating set {
            if let disclosureState { disclosureState["job." + job.toolCallId] = newValue }
            else { expanded = newValue }
        }
    }

    var body: some View {
        let row = jobRowPresentation(job: job, root: workbench.projectRoot(projectID))
        let running = job.status == .running
        let failed = job.status == .failed
        let outcome: Bool? = job.status == .unknown ? false : nil
        TranscriptDisclosure(
            open: isExpanded,
            onToggle: { isExpanded.toggle() },
            hasBody: inlineDetail,
            danger: failed,
            accessibilityID: "job.\(job.toolCallId)"
        ) {
            TranscriptRunningMark(running: running) {
                Image(systemName: ConversationToolHeader.symbol(kind: row.icon))
                    .font(.system(size: iconSize))
                    .foregroundStyle(failed ? palette.danger : palette.fg4)
            }
        } title: {
            ConversationToolRowTitle(row: row)
        } inline: {
            ConversationToolMetaBadges(row: row, outcome: outcome)
        } status: {
            EmptyView()
        } content: {
            ConversationJobDetails(job: job, workbench: workbench, projectID: projectID)
        }
    }
}

/// Expanded background shell details shared by `ConversationJob` and `ConversationToolDetailEntry` (Android `JobRow`).
struct ConversationJobDetails: View {
    let job: NativeJob
    let workbench: Workbench
    let projectID: String
    @Environment(\.palette) private var palette

    var body: some View {
        let running = job.status == .running
        VStack(alignment: .leading, spacing: TranscriptRowMetrics.blockGap) {
            if job.title.trimmingCharacters(in: .whitespacesAndNewlines) != job.command.trimmingCharacters(in: .whitespacesAndNewlines) {
                Text(job.title).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2).textSelection(.enabled)
            }
            if !job.command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ConversationJobCommandBlock(command: job.command)
            }
            TimelineView(.periodic(from: .now, by: running ? 1 : 3600)) { context in
                let start = ServerTime.date(job.startedAt)
                let elapsed = max(job.runningMs?.int64Value ?? 0, running ? Int64(start.map { max(0, context.date.timeIntervalSince($0) * 1000) } ?? 0) : 0)
                if start != nil || elapsed / 1_000 > 0 {
                    HStack(spacing: TranscriptRowMetrics.badgeGap) {
                        if let start {
                            Text(start.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale)))
                        }
                        if elapsed / 1_000 > 0 {
                            Text(formatDurationMs(millis: elapsed))
                        }
                    }
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
                }
            }
            if let output = job.output, !output.isEmpty {
                ConversationJobOutputBlock(title: job.title, text: output)
            } else {
                Text(running ? String(localized: "还没有输出…", bundle: .riffet) : String(localized: "没有输出", bundle: .riffet))
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg3)
            }
            let hasMetaRow = job.id != nil || (job.exitCode.map { $0.int64Value != 0 } ?? false) || job.matched != nil || job.truncated?.boolValue == true || job.outputPath != nil
            if hasMetaRow {
                ToolChipFlowLayout {
                    if let id = job.id {
                        ToolDetailChip(text: "shell \(id)", mono: true)
                    }
                    if let exit = job.exitCode, exit.int64Value != 0 {
                        Text(verbatim: "exit \(exit)").riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                    if let matched = job.matched {
                        Text(String(localized: "匹配 \(matched)", bundle: .riffet))
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg3)
                            .lineLimit(1)
                    }
                    if job.truncated?.boolValue == true {
                        Text(String(localized: "输出已截断", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                    if let outputPath = job.outputPath {
                        NavigationLink {
                            ConversationFilePage(workbench: workbench, projectID: projectID, path: outputPath)
                        } label: {
                            Text(String(localized: "查看完整日志", bundle: .riffet))
                                .riffetFont(.caption)
                                .foregroundStyle(palette.fg3)
                                .underline(color: palette.fg4)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ConversationJobCommandBlock: View {
    let command: String
    @Environment(\.palette) private var palette
    var body: some View {
        let lines = command.components(separatedBy: "\n").enumerated().map { index, line in
            ToolMonoLine(gutter: index == 0 ? "$" : "", gap: 1, hang: 0, text: line, color: palette.uiColor(\.fg))
        }
        ToolMonoText(
            lines: lines,
            key: command,
            insets: UIEdgeInsets(top: TranscriptRowMetrics.codeBlockPadV, left: TranscriptRowMetrics.codeBlockPadH, bottom: TranscriptRowMetrics.codeBlockPadV, right: RiffetMetrics.hitTarget)
        )
        .overlay(alignment: .topTrailing) {
            RiffetCopyButton(text: command, label: String(localized: "复制命令", bundle: .riffet), height: TranscriptRowMetrics.rowHeight)
        }
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
    }
}

private struct ConversationJobOutputBlock: View {
    let title: String
    let text: String
    @Environment(\.palette) private var palette
    var body: some View {
        let (lines, total) = ToolMono.lines(text, limit: 64)
        ToolClampLayout(cap: RiffetTranscript.outputLines * ToolMono.lineHeight() + TranscriptRowMetrics.codeBlockPadV * 2, gap: RiffetTranscript.listItemGap) {
            ToolMonoText(
                lines: ToolMono.outputLines(lines, palette: palette),
                key: text.hashValue,
                insets: UIEdgeInsets(top: TranscriptRowMetrics.codeBlockPadV, left: TranscriptRowMetrics.codeBlockPadH, bottom: TranscriptRowMetrics.codeBlockPadV, right: TranscriptRowMetrics.codeBlockPadH)
            )
            NavigationLink {
                ToolOutputPage(title: title, text: text)
            } label: {
                HStack(spacing: TranscriptRowMetrics.chevronGap) {
                    Text(String(localized: "全部 \(total) 行", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg2)
                    TranscriptChevron(open: false)
                }
                .frame(minHeight: TranscriptRowMetrics.rowHeight)
                .padding(.horizontal, TranscriptRowMetrics.codeBlockPadH)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
    }
}
