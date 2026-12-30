import SwiftUI
import UIKit
import RiffetKit

extension TranscriptProseActions {
    /// Main and child transcripts display links and inline blocks in their own project.
    func configure(workbench: Workbench, projectID: String, linkTarget: Binding<ConversationLinkTarget?>,
                   selection: Binding<ConversationSelection?>) {
        open = { url in
            switch ConversationLinkTarget.route(url, workbench: workbench, projectID: projectID) {
            case let .some(.page(target)): linkTarget.wrappedValue = target
            case .some(.system): UIApplication.shared.open(url)
            case nil: break
            }
        }
        selectText = { selection.wrappedValue = ConversationSelection(text: $0) }
        block = { TranscriptNativeRow.proseBlock($0, workbench: workbench, projectID: projectID) }
    }
}

/// Pure UIKit models for high-frequency transcript rows (process headers, tool-run summaries,
/// single-line tool/job/merged headers, and plain-text user prompt bubbles).
///
/// Rendering these ubiquitous row kinds with pooled UIKit cells eliminates SwiftUI
/// `UIHostingConfiguration` view-tree allocation & AutoLayout self-sizing (5–18 ms/row) during
/// conversation open, history paging, 120 Hz scroll, and 160+ call streaming turns, while keeping
/// one exact Android-aligned 4-slot layout across UIKit and SwiftUI.
enum TranscriptNativeRow {
    struct ToolHeaderSpec {
        let row: ToolRowPresentation
        let secondaryOverride: String?
        let mergedCount: Int
        let showsDiffStats: Bool
        let added: Int32
        let removed: Int32
        let files: Int32
        /// `true` = 失败 (danger), `false` = 未完成 (muted), `nil` = none.
        let outcome: Bool?
        let running: Bool
        let failed: Bool
        let open: Bool
        let expandable: Bool
        let rotatesChevron: Bool
        let nested: Bool
        let top: CGFloat
        let accessibilityID: String
        let onTap: @MainActor () -> Void
    }

    case processHeader(
        running: Bool,
        stopped: Bool,
        startedAt: Date?,
        endedAt: Date?,
        open: Bool,
        top: CGFloat,
        accessibilityID: String,
        onToggle: @MainActor () -> Void
    )
    case toolRun(
        icon: String,
        title: String,
        added: Int,
        removed: Int,
        open: Bool,
        top: CGFloat,
        accessibilityID: String,
        onToggle: @MainActor () -> Void
    )
    case toolHeader(ToolHeaderSpec)
    case userBubble(
        text: String,
        meta: String?,
        top: CGFloat,
        accessibilityID: String,
        copyText: String,
        onQuote: (@MainActor () -> Void)?,
        onSelectText: (@MainActor () -> Void)?
    )

    var kindTag: UInt8 {
        switch self {
        case .processHeader: return 1
        case .toolRun: return 2
        case .toolHeader: return 3
        case .userBubble: return 4
        }
    }

    var singleLineTopSpacing: CGFloat? {
        switch self {
        case let .processHeader(_, _, _, _, _, top, _, _): top
        case let .toolRun(_, _, _, _, _, top, _, _): top
        case let .toolHeader(spec): spec.top
        case .userBubble: nil
        }
    }

    /// Maps ubiquitous non-prose transcript entries (process headers, tool-run summaries,
    /// single-line tool/job/merged headers, and plain-text user messages) to pure UIKit pooled cells.
    /// Any row needing rich interactive SwiftUI subviews (stop confirmation dialogs, subagent navigation,
    /// inline images, attachments, failure recovery, or active find highlights) returns `nil` and falls back
    /// to SwiftUI with the exact same `TranscriptDisclosure` geometry.
    @MainActor
    static func make(
        entry: ConversationRenderPlan.Entry,
        projectID: String,
        workbench: Workbench,
        disclosureState: ConversationDisclosureState,
        toolPresentations: ConversationToolPresentationMemo,
        toggleProcess: @escaping @MainActor (TimelineRowProcess, Bool) -> Void,
        toggleDisclosure: @escaping @MainActor (String) -> Void,
        quoteText: (@MainActor (String) -> Void)? = nil,
        selectText: (@MainActor (String) -> Void)? = nil
    ) -> TranscriptNativeRow? {
        let root = workbench.projectRoot(projectID)
        switch entry.content {
        case let .processHeader(process, open):
            // Fall back to SwiftUI when an unconfirmed stop blockage overrides the stopped label.
            if process.stopped && workbench.control?.blockage?.reason == "stop_release_unconfirmed" { return nil }
            let live = process.running || process.turnActive
            return .processHeader(
                running: live,
                stopped: process.stopped,
                startedAt: ServerTime.date(process.startedAt),
                endedAt: ServerTime.date(process.endedAt),
                open: open,
                top: entry.topSpacing,
                accessibilityID: "process.\(process.key)",
                onToggle: { toggleProcess(process, open) }
            )
        case let .toolRun(run):
            return .toolRun(
                icon: run.summary.primaryIcon,
                title: run.summary.title,
                added: Int(run.summary.totalAdded),
                removed: Int(run.summary.totalRemoved),
                open: run.open,
                top: entry.topSpacing,
                accessibilityID: "toolrun.\(run.id)",
                onToggle: { ConversationToolRunChoices.shared[run.choiceKey] = !run.open }
            )
        case let .item(item, process, nested):
            guard let tool = item as? TimelineItemTool else { return nil }
            if AgentCallPresentationKt.isAgentCallToolItem(item: tool) { return nil }
            if let job = tool.job {
                let expandKey = "job." + job.toolCallId
                let row = jobRowPresentation(job: job, root: root)
                return .toolHeader(.init(
                    row: row,
                    secondaryOverride: nil,
                    mergedCount: 1,
                    showsDiffStats: false,
                    added: 0,
                    removed: 0,
                    files: 0,
                    outcome: job.status == .unknown ? false : nil,
                    running: job.status == .running,
                    failed: job.status == .failed,
                    open: disclosureState[expandKey] == true,
                    expandable: true,
                    rotatesChevron: true,
                    nested: nested,
                    top: entry.topSpacing,
                    accessibilityID: "job.\(job.toolCallId)",
                    onTap: { toggleDisclosure(expandKey) }
                ))
            }
            let pres = toolPresentations.value(item: tool, root: root, stale: !process.turnActive)
            // Subagent rows navigate to a child page; screenshot tools display folded images below the header.
            guard !pres.opensSubagent, pres.images.isEmpty else { return nil }
            let activity = currentToolActivity(item: tool)
            if let activity {
                let state = activityView(activity: activity, stopping: workbench.isStopping(activity: activity.id), nowMillis: 0)
                if state.canStop || state.stopping { return nil }
            }
            let outcome: Bool? = if let activity, activity.kind == .backgroundTask {
                conversationBackgroundOutcome(activity) == false ? false : nil
            } else if pres.dangling {
                false
            } else {
                nil
            }
            let expandKey = "tool.\(tool.key).expanded"
            let expandable = pres.hasDetails || activity?.kind == .backgroundTask
            return .toolHeader(.init(
                row: pres.row,
                secondaryOverride: nil,
                mergedCount: 1,
                showsDiffStats: pres.showsDiffStats,
                added: pres.added,
                removed: pres.removed,
                files: pres.files,
                outcome: outcome,
                running: pres.running,
                failed: pres.failed,
                open: expandable && disclosureState[expandKey] == true,
                expandable: expandable,
                rotatesChevron: true,
                nested: nested,
                top: entry.topSpacing,
                accessibilityID: "tool.\(pres.id)",
                onTap: { toggleDisclosure(expandKey) }
            ))
        case let .mergedTools(group, open):
            let expandKey = "merged.\(group.key).expanded"
            return .toolHeader(.init(
                row: group.presentation,
                secondaryOverride: group.presentation.mergedSecondary ?? group.presentation.secondary,
                mergedCount: group.items.count,
                showsDiffStats: group.showsDiffStats,
                added: group.added,
                removed: group.removed,
                files: group.files,
                outcome: nil,
                running: group.running,
                failed: group.failed,
                open: open,
                expandable: true,
                rotatesChevron: true,
                nested: true,
                top: entry.topSpacing,
                accessibilityID: "mergedTool.\(group.key)",
                onTap: { toggleDisclosure(expandKey) }
            ))
        case let .row(row):
            guard let single = row as? TimelineRowSingle,
                  let user = single.item as? TimelineItemUser,
                  user.attachments.isEmpty,
                  user.references.isEmpty,
                  !user.text.isEmpty,
                  user.run == nil,
                  !single.stopped,
                  user.senderName != nil || (CallDeliveryKt.parsePeerMessage(text: user.text) == nil && CallDeliveryKt.parseCallDelivery(text: user.text) == nil) else { return nil }
            let stripped = user.senderName == nil ? CallDeliveryKt.stripCallBrief(text: user.text) : user.text
            guard !stripped.isEmpty, !stripped.contains("http://"), !stripped.contains("https://"), !stripped.contains("www.") else { return nil }
            let sender = user.senderName ?? conversationAgentSender(user.from)
            let time = ServerTime.date(user.event.createdAt)?.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLocalization.shared.locale))
            let metaParts = [sender, time].compactMap { $0 }.filter { !$0.isEmpty }
            return .userBubble(
                text: stripped,
                meta: metaParts.isEmpty ? nil : metaParts.joined(separator: " · "),
                top: entry.topSpacing,
                accessibilityID: "user.\(user.key)",
                copyText: stripped,
                onQuote: quoteText.map { fn in { fn(stripped) } },
                onSelectText: selectText.map { fn in { fn(user.text) } }
            )
        default:
            return nil
        }
    }

    /// Maps reply entries and turn footers to off-main laid-out `TranscriptProseContent`.
    @MainActor
    static func proseContent(
        _ entry: ConversationRenderPlan.Entry,
        speed: SpeedTag?,
        highlight: ConversationFindHighlight?,
        marked: Bool = false,
        canMark: Bool = false
    ) -> TranscriptProseContent? {
        switch entry.content {
        case let .row(row):
            guard let single = row as? TimelineRowSingle, let assistant = single.item as? TimelineItemAssistant else { return nil }
            let active = single.footer == .held
            let footer: TranscriptProseFooter?
            if single.footer == .shown && !active {
                let parts = [
                    single.stopped && single.settled ? String(localized: "已停止", bundle: .riffet) : nil,
                    TimelineFormatKt.formatDateTime(value: timelineItemTime(item: assistant)),
                    speed?.label,
                ].compactMap { $0 }
                footer = TranscriptProseFooter(
                    text: assistant.text,
                    time: parts.isEmpty ? nil : parts.joined(separator: " · "),
                    answerKey: assistant.key, turn: assistant.event.turn, canMark: canMark,
                    marked: marked
                )
            } else {
                footer = nil
            }
            return TranscriptProseContent(source: assistant.text, stateID: "item." + assistant.key, live: active, footer: footer,
                                          top: entry.topSpacing, highlight: highlight)
        case let .item(item, process, _):
            guard let assistant = item as? TimelineItemAssistant else { return nil }
            return TranscriptProseContent(source: assistant.text, stateID: "item." + assistant.key, live: process.turnActive, footer: nil,
                                          top: entry.topSpacing, highlight: highlight)
        case let .footer(process):
            guard let answer = process.answerText else { return nil }
            let parts = [TimelineFormatKt.formatDateTime(value: process.endedAt), speed?.label].compactMap { $0 }
            return TranscriptProseContent(source: "", stateID: entry.id, live: false, footer: TranscriptProseFooter(text: answer, time: parts.isEmpty ? nil : parts.joined(separator: " · ")),
                                          top: entry.topSpacing, highlight: nil)
        default:
            return nil
        }
    }

    /// The SwiftUI view of a rich block hosted inside drawn prose (`ConversationCode`, `ConversationMath`, `ConversationImage`, table).
    @MainActor
    static func proseBlock(_ block: TranscriptProseBlock, workbench: Workbench, projectID: String) -> AnyView {
        switch block.kind {
        case let .code(language, text, stateID):
            return AnyView(ConversationCode(text: text, language: language, workbench: workbench, projectID: projectID, stateID: stateID))
        case let .math(tex):
            return AnyView(ConversationMath(tex: tex, workbench: workbench))
        case let .image(alt, src):
            return AnyView(ConversationImage(workbench: workbench, projectID: projectID, source: src, label: alt))
        case let .visualization(path, title):
            return AnyView(ConversationVisualizationLink(workbench: workbench, projectID: projectID, path: path, title: title))
        case let .table(header, rows, alignments):
            return AnyView(ConversationMarkdownTable(header: header, rows: rows, alignments: alignments, origin: workbench.baseURL))
        }
    }
}

// MARK: - Single-line Pitch Cell (ProcessHeader / ToolRun / ToolHeader)

/// Process header label shared by UIKit `TranscriptSingleLineNativeCell` and SwiftUI `ConversationProcessHeader`,
/// matching Android `TurnProcessHeader` (`正在处理 · 42s`, `已处理 · 3m 12s`, `已停止 · 12s`).
func conversationProcessLabel(running: Bool, stopped: Bool, startedAt: Date?, endedAt: Date?, now: Date) -> String {
    let seconds: Int64 = {
        guard let startedAt else { return 0 }
        if running { return max(0, Int64(now.timeIntervalSince(startedAt))) }
        guard let endedAt, endedAt > startedAt else { return 0 }
        return max(0, Int64(endedAt.timeIntervalSince(startedAt)))
    }()
    let elapsed = seconds > 0 ? formatElapsed(seconds: seconds) : nil
    if running {
        if let elapsed { return String(localized: "正在处理", bundle: .riffet) + " · " + elapsed }
        return String(localized: "正在处理", bundle: .riffet)
    }
    if stopped {
        if let elapsed { return String(localized: "已停止 · \(elapsed)", bundle: .riffet) }
        return String(localized: "已停止", bundle: .riffet)
    }
    if let elapsed { return String(localized: "已处理 · \(elapsed)", bundle: .riffet) }
    return String(localized: "已处理", bundle: .riffet)
}

@MainActor
final class TranscriptSingleLineNativeCell: UICollectionViewCell {
    private let hairlineView = UIView()
    private let iconView = UIImageView()
    private let verbLabel = UILabel()
    private let objectLabel = UILabel()
    private let metaLabel = UILabel()
    private let chevronView = UIImageView()
    private let ringLayer = CAShapeLayer()
    private let dotLayer = CAShapeLayer()

    private var onTap: (@MainActor () -> Void)?
    private var onRead: (@MainActor () -> Void)?
    private var topSpacing: CGFloat = 0
    private var nested = false
    private var running = false
    private var ringColor: UIColor = .tintColor
    private var dotColor: UIColor = .tertiaryLabel
    private var showChevronTrailing = false
    private var chevronOpen = false
    private var metaGap: CGFloat = TranscriptRowMetrics.metaGap
    private var cachedHeight: CGFloat = TranscriptRowMetrics.rowHeight
    private var processLiveStart: Date?
    nonisolated(unsafe) private var processTimer: Timer?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundConfiguration = .clear()

        hairlineView.isHidden = true
        contentView.addSubview(hairlineView)

        iconView.contentMode = .center
        contentView.addSubview(iconView)

        ringLayer.fillColor = nil
        ringLayer.lineCap = .round
        ringLayer.lineWidth = 1.25
        ringLayer.isHidden = true
        iconView.layer.addSublayer(ringLayer)

        dotLayer.strokeColor = nil
        dotLayer.isHidden = true
        iconView.layer.addSublayer(dotLayer)

        verbLabel.numberOfLines = 1
        verbLabel.lineBreakMode = .byClipping
        verbLabel.isHidden = true
        contentView.addSubview(verbLabel)

        objectLabel.numberOfLines = 1
        objectLabel.lineBreakMode = .byTruncatingTail
        contentView.addSubview(objectLabel)

        metaLabel.numberOfLines = 1
        metaLabel.lineBreakMode = .byClipping
        metaLabel.isHidden = true
        contentView.addSubview(metaLabel)

        chevronView.contentMode = .center
        contentView.addSubview(chevronView)

        let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap))
        contentView.addGestureRecognizer(tap)
        clipsToBounds = true
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (cell: TranscriptSingleLineNativeCell, _) in
            cell.ringLayer.strokeColor = cell.ringColor.resolvedColor(with: cell.traitCollection).cgColor
            cell.dotLayer.fillColor = cell.dotColor.resolvedColor(with: cell.traitCollection).cgColor
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    deinit {
        processTimer?.invalidate()
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        processTimer?.invalidate()
        processTimer = nil
        processLiveStart = nil
        ringLayer.removeAllAnimations()
        ringLayer.isHidden = true
        dotLayer.isHidden = true
        running = false
        chevronOpen = false
        chevronView.layer.removeAllAnimations()
        chevronView.transform = .identity
        accessibilityTraits = []
        onTap = nil
        onRead = nil
        contentView.layer.removeAllAnimations()
        contentView.alpha = 1
        contentView.transform = .identity
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applySpinAnimation()
        updateProcessTimer()
    }

    private func applySpinAnimation() {
        let shouldSpin = running && window != nil && !UIAccessibility.isReduceMotionEnabled
        guard shouldSpin else {
            ringLayer.removeAnimation(forKey: "spin")
            return
        }
        if ringLayer.animation(forKey: "spin") != nil { return }
        let anim = CABasicAnimation(keyPath: "transform.rotation.z")
        anim.fromValue = 0
        anim.toValue = Double.pi * 2
        anim.duration = 1.05
        anim.repeatCount = .infinity // motion-loop: active tool/process row spinner, gated on window & Reduce Motion
        anim.isRemovedOnCompletion = false
        ringLayer.add(anim, forKey: "spin")
    }

    private func updateProcessTimer() {
        processTimer?.invalidate()
        processTimer = nil
        guard let start = processLiveStart, window != nil else { return }
        let timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.processLiveStart == start, self.window != nil else { return }
                let text = conversationProcessLabel(running: true, stopped: false, startedAt: start, endedAt: nil, now: Date())
                if self.objectLabel.text != text {
                    self.objectLabel.text = text
                    self.accessibilityLabel = text
                    self.setNeedsLayout()
                }
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        processTimer = timer
    }

    @objc private func handleTap() {
        guard let onTap else { return }
        onRead?()
        onTap()
    }

    private func applyChevron(visible: Bool, open: Bool, palette: Palette, iconSize: CGFloat, animated: Bool) {
        showChevronTrailing = visible
        chevronView.isHidden = !visible
        guard visible else {
            chevronOpen = false
            chevronView.transform = .identity
            return
        }
        let chevCfg = UIImage.SymbolConfiguration(pointSize: max(10, iconSize * 0.72), weight: .semibold)
        chevronView.image = UIImage(systemName: "chevron.right", withConfiguration: chevCfg)
        chevronView.tintColor = palette.uiColor(\.fg4)
        let target = open ? CGAffineTransform(rotationAngle: .pi / 2) : .identity
        let changed = chevronOpen != open
        chevronOpen = open
        if animated && changed && window != nil && !UIAccessibility.isReduceMotionEnabled {
            UIView.animate(withDuration: 0.18, delay: 0, options: [.curveEaseInOut, .beginFromCurrentState]) {
                self.chevronView.transform = target
            }
        } else {
            chevronView.layer.removeAllAnimations()
            chevronView.transform = target
        }
    }

    func configure(_ row: TranscriptNativeRow, palette: Palette, onRead: (@MainActor () -> Void)? = nil) {
        let wasVisible = window != nil && onTap != nil
        self.onRead = onRead
        let subMetrics = UIFontMetrics(forTextStyle: .subheadline)
        let rowHeight = ceil(subMetrics.scaledValue(for: TranscriptRowMetrics.rowHeight, compatibleWith: traitCollection))
        let iconSize = subMetrics.scaledValue(for: TranscriptRowMetrics.iconSize, compatibleWith: traitCollection)
        let labelFont = RiffetText.label.uiFont(weight: .regular, compatibleWith: traitCollection)
        let monoSmall = RiffetText.monoSmall.uiFont(weight: .regular, compatibleWith: traitCollection)
        let monoSmallMedium = RiffetText.monoSmall.uiFont(weight: .medium, compatibleWith: traitCollection)
        let proseSmall = RiffetText.rowDetail.uiFont(weight: .regular, compatibleWith: traitCollection)
        let captionFont = RiffetText.caption.uiFont(weight: .regular, compatibleWith: traitCollection)

        var nextRunning = false
        hairlineView.isHidden = true
        nested = false
        dotLayer.isHidden = true
        verbLabel.isHidden = true
        metaLabel.isHidden = true
        processLiveStart = nil
        metaGap = TranscriptRowMetrics.metaGap

        switch row {
        case let .processHeader(isRunning, stopped, startedAt, endedAt, open, top, accessibilityID, toggle):
            topSpacing = top
            onTap = toggle
            cachedHeight = top + rowHeight
            let text = conversationProcessLabel(running: isRunning, stopped: stopped, startedAt: startedAt, endedAt: endedAt, now: Date())
            if isRunning {
                nextRunning = true
                processLiveStart = startedAt
                ringColor = palette.uiColor(\.accent)
                iconView.image = nil
                ringLayer.strokeColor = ringColor.resolvedColor(with: traitCollection).cgColor
                ringLayer.isHidden = false
            } else {
                iconView.image = nil
                dotColor = palette.uiColor(\.fg4)
                dotLayer.fillColor = dotColor.resolvedColor(with: traitCollection).cgColor
                dotLayer.isHidden = false
            }
            objectLabel.attributedText = nil
            objectLabel.font = RiffetSans.uiFont(size: labelFont.pointSize, weight: .regular, monospacedDigits: true)
            objectLabel.textColor = palette.uiColor(\.fg2)
            objectLabel.text = text
            applyChevron(visible: true, open: open, palette: palette, iconSize: iconSize, animated: wasVisible)

            isAccessibilityElement = true
            accessibilityTraits = .button
            accessibilityIdentifier = accessibilityID
            accessibilityLabel = text
            accessibilityValue = open ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet)

        case let .toolRun(icon, title, added, removed, open, top, accessibilityID, toggle):
            topSpacing = top
            onTap = toggle
            cachedHeight = top + rowHeight
            metaGap = TranscriptRowMetrics.badgeGap
            let symCfg = UIImage.SymbolConfiguration(pointSize: iconSize, weight: .regular)
            iconView.image = UIImage(systemName: ConversationToolHeader.symbol(kind: icon), withConfiguration: symCfg)
            iconView.tintColor = palette.uiColor(\.fg4)

            objectLabel.attributedText = nil
            objectLabel.font = labelFont
            objectLabel.textColor = palette.uiColor(\.fg3)
            objectLabel.text = title

            let meta = NSMutableAttributedString()
            if added > 0 {
                meta.append(NSAttributedString(string: "+\(added)", attributes: [.font: monoSmall, .foregroundColor: palette.uiColor(\.success)]))
            }
            if removed > 0 {
                if meta.length > 0 {
                    meta.append(Self.badgeSpacer(font: captionFont))
                }
                meta.append(NSAttributedString(string: "−\(removed)", attributes: [.font: monoSmall, .foregroundColor: palette.uiColor(\.danger)]))
            }
            metaLabel.attributedText = meta.length > 0 ? meta : nil
            metaLabel.isHidden = meta.length == 0
            applyChevron(visible: true, open: open, palette: palette, iconSize: iconSize, animated: wasVisible)

            isAccessibilityElement = true
            accessibilityTraits = .button
            accessibilityIdentifier = accessibilityID
            accessibilityLabel = title
            accessibilityValue = open ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet)

        case let .toolHeader(spec):
            topSpacing = spec.top
            nested = spec.nested
            onTap = spec.expandable ? spec.onTap : nil
            cachedHeight = spec.top + rowHeight
            hairlineView.isHidden = !spec.nested
            hairlineView.backgroundColor = palette.uiColor(\.line)

            if spec.running {
                nextRunning = true
                ringColor = palette.uiColor(\.accent)
                iconView.image = nil
                ringLayer.strokeColor = ringColor.resolvedColor(with: traitCollection).cgColor
                ringLayer.isHidden = false
            } else {
                let symCfg = UIImage.SymbolConfiguration(pointSize: iconSize, weight: .regular)
                iconView.image = UIImage(systemName: ConversationToolHeader.symbol(kind: spec.row.icon), withConfiguration: symCfg)
                iconView.tintColor = spec.failed ? palette.uiColor(\.danger) : palette.uiColor(\.fg4)
            }

            verbLabel.isHidden = false
            verbLabel.font = monoSmallMedium
            verbLabel.textColor = palette.uiColor(\.fg3)
            verbLabel.text = spec.row.verb

            let fg2 = palette.uiColor(\.fg2)
            let fg3 = palette.uiColor(\.fg3)
            let fg4 = palette.uiColor(\.fg4)
            let object = NSMutableAttributedString()
            if let prefix = spec.row.prefix, !prefix.isEmpty {
                object.append(NSAttributedString(string: prefix + " ", attributes: [.font: monoSmall, .foregroundColor: fg4]))
            }
            switch spec.row.primaryKind {
            case "path":
                let name = splitToolPath(path: spec.row.primary).name
                object.append(NSAttributedString(string: name, attributes: [.font: monoSmall, .foregroundColor: fg2]))
            case "prose":
                object.append(NSAttributedString(string: spec.row.primary, attributes: [.font: proseSmall, .foregroundColor: fg2]))
            default:
                object.append(NSAttributedString(string: spec.row.primary, attributes: [.font: monoSmall, .foregroundColor: fg2]))
            }
            if let secondary = spec.secondaryOverride ?? spec.row.secondary, !secondary.isEmpty {
                object.append(NSAttributedString(string: "  " + secondary, attributes: [.font: monoSmall, .foregroundColor: fg4]))
            }
            objectLabel.attributedText = object

            let meta = Self.buildToolMeta(
                spec: spec,
                palette: palette,
                monoSmall: monoSmall,
                monoSmallMedium: monoSmallMedium,
                captionFont: captionFont,
                fg3: fg3,
                fg4: fg4
            )
            metaLabel.attributedText = meta
            metaLabel.isHidden = meta == nil

            applyChevron(visible: spec.expandable, open: spec.rotatesChevron && spec.open, palette: palette, iconSize: iconSize, animated: wasVisible)

            isAccessibilityElement = true
            accessibilityTraits = spec.expandable ? .button : []
            accessibilityIdentifier = spec.accessibilityID
            accessibilityLabel = "\(spec.row.verb) \(spec.row.primary)"
            accessibilityValue = spec.expandable ? (spec.open ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet)) : ""

        case .userBubble:
            break
        }
        self.running = nextRunning
        if !nextRunning { ringLayer.isHidden = true }
        applySpinAnimation()
        updateProcessTimer()
        setNeedsLayout()
    }

    private static func badgeSpacer(font: UIFont) -> NSAttributedString {
        NSAttributedString(string: " ", attributes: [.font: font, .kern: 2.5])
    }

    private static func buildToolMeta(
        spec: TranscriptNativeRow.ToolHeaderSpec,
        palette: Palette,
        monoSmall: UIFont,
        monoSmallMedium: UIFont,
        captionFont: UIFont,
        fg3: UIColor,
        fg4: UIColor
    ) -> NSAttributedString? {
        let isMerged = spec.mergedCount > 1
        var parts: [NSAttributedString] = []
        if !isMerged {
            if let range = spec.row.lineRange {
                parts.append(NSAttributedString(string: range, attributes: [.font: monoSmall, .foregroundColor: fg4]))
            }
            if let count = spec.row.lineCount {
                parts.append(NSAttributedString(string: String(localized: "\(count.intValue) 行", bundle: .riffet), attributes: [.font: captionFont, .foregroundColor: fg4]))
            }
        }
        if let extra = spec.row.extraFiles?.intValue, extra > 0 {
            parts.append(NSAttributedString(string: "+\(extra)", attributes: [.font: monoSmall, .foregroundColor: fg4]))
        }
        if let extra = spec.row.extraCommands?.intValue, extra > 0 {
            parts.append(NSAttributedString(string: "+\(extra)", attributes: [.font: monoSmall, .foregroundColor: fg4]))
        }
        if isMerged {
            parts.append(NSAttributedString(string: "×\(spec.mergedCount)", attributes: [.font: monoSmallMedium, .foregroundColor: fg3]))
        }
        if spec.showsDiffStats {
            if spec.files > 1 && spec.row.extraFiles == nil {
                parts.append(NSAttributedString(string: String(localized: "\(Int(spec.files)) 个文件", bundle: .riffet), attributes: [.font: captionFont, .foregroundColor: fg3]))
            }
            if spec.added > 0 {
                parts.append(NSAttributedString(string: "+\(spec.added)", attributes: [.font: monoSmall, .foregroundColor: palette.uiColor(\.success)]))
            }
            if spec.removed > 0 {
                parts.append(NSAttributedString(string: "−\(spec.removed)", attributes: [.font: monoSmall, .foregroundColor: palette.uiColor(\.danger)]))
            }
        }
        if let outcome = spec.outcome {
            let text = outcome ? String(localized: "失败", bundle: .riffet) : String(localized: "未完成", bundle: .riffet)
            let color = outcome ? palette.uiColor(\.danger) : fg4
            parts.append(NSAttributedString(string: text, attributes: [.font: captionFont, .foregroundColor: color]))
        }
        guard !parts.isEmpty else { return nil }
        let result = NSMutableAttributedString()
        let spacer = badgeSpacer(font: captionFont)
        for (index, part) in parts.enumerated() {
            if index > 0 { result.append(spacer) }
            result.append(part)
        }
        return result
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let sideInset = TranscriptRowMetrics.sideInset
        let w = contentView.bounds.width
        let rowH = max(1, contentView.bounds.height - topSpacing)
        let y = topSpacing

        let leadX = sideInset + (nested ? TranscriptRowMetrics.textColumn : 0)
        if !hairlineView.isHidden {
            hairlineView.frame = CGRect(
                x: sideInset + TranscriptRowMetrics.hairlineOffset,
                y: 0,
                width: TranscriptRowMetrics.hairlineWidth,
                height: contentView.bounds.height
            )
        }

        let iconSlot = TranscriptRowMetrics.iconSlot
        iconView.frame = CGRect(x: leadX, y: y, width: iconSlot, height: rowH)
        if !ringLayer.isHidden || !dotLayer.isHidden {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            if !ringLayer.isHidden {
                let side = min(iconSlot, TranscriptRowMetrics.iconSize)
                ringLayer.frame = CGRect(x: (iconSlot - side) / 2, y: (rowH - side) / 2, width: side, height: side)
                ringLayer.path = UIBezierPath(arcCenter: CGPoint(x: side / 2, y: side / 2), radius: side / 2 - 1, startAngle: -.pi / 2, endAngle: -.pi / 2 + .pi * 1.4, clockwise: true).cgPath
            }
            if !dotLayer.isHidden {
                let dot = TranscriptRowMetrics.dotSize
                dotLayer.frame = CGRect(x: (iconSlot - dot) / 2, y: (rowH - dot) / 2, width: dot, height: dot)
                dotLayer.path = UIBezierPath(ovalIn: CGRect(x: 0, y: 0, width: dot, height: dot)).cgPath
            }
            CATransaction.commit()
        }

        let rightLimit = max(leadX, w - sideInset)
        let chevronSlot: CGFloat = showChevronTrailing ? (TranscriptRowMetrics.chevronGap + TranscriptRowMetrics.chevronSize) : 0
        let contentRightLimit = max(leadX, rightLimit - chevronSlot)
        var cursorX = min(contentRightLimit, leadX + TranscriptRowMetrics.textColumn)

        if !verbLabel.isHidden {
            let verbMin = ceil(UIFontMetrics(forTextStyle: .footnote).scaledValue(for: TranscriptRowMetrics.verbMinWidth, compatibleWith: traitCollection))
            let avail = max(0, contentRightLimit - cursorX)
            let naturalVerb = ceil(verbLabel.sizeThatFits(CGSize(width: avail, height: rowH)).width)
            let verbW = min(avail, max(verbMin, naturalVerb))
            verbLabel.frame = CGRect(x: cursorX, y: y, width: verbW, height: rowH)
            cursorX = min(contentRightLimit, verbLabel.frame.maxX + TranscriptRowMetrics.verbGap)
        }

        let remaining = max(0, contentRightLimit - cursorX)
        let hasObject = !(objectLabel.attributedText?.string ?? objectLabel.text ?? "").isEmpty
        let leadingMetaGap: CGFloat = hasObject ? metaGap : 0
        let maxMetaW = max(0, remaining - leadingMetaGap)
        let metaW: CGFloat = metaLabel.isHidden ? 0 : min(maxMetaW, ceil(metaLabel.sizeThatFits(CGSize(width: maxMetaW, height: rowH)).width))
        let metaSlot: CGFloat = metaW > 0 ? (leadingMetaGap + metaW) : 0

        let maxObjectW = max(0, remaining - metaSlot)
        let naturalObjectW = hasObject ? ceil(objectLabel.sizeThatFits(CGSize(width: maxObjectW, height: rowH)).width) : 0
        let objectW = min(maxObjectW, naturalObjectW)
        objectLabel.frame = CGRect(x: cursorX, y: y, width: objectW, height: rowH)

        var trailX = objectLabel.frame.maxX
        if metaW > 0 {
            let gap = objectW > 0 ? metaGap : 0
            metaLabel.frame = CGRect(x: trailX + gap, y: y, width: min(metaW, max(0, contentRightLimit - trailX - gap)), height: rowH)
            trailX = metaLabel.frame.maxX
        } else {
            metaLabel.frame = .zero
        }
        if showChevronTrailing {
            let side = TranscriptRowMetrics.chevronSize
            chevronView.bounds = CGRect(x: 0, y: 0, width: side, height: side)
            chevronView.center = CGPoint(
                x: min(rightLimit - side / 2, trailX + TranscriptRowMetrics.chevronGap + side / 2),
                y: y + rowH / 2
            )
        }
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let fitted = layoutAttributes.copy() as! UICollectionViewLayoutAttributes
        fitted.size = CGSize(width: layoutAttributes.size.width, height: cachedHeight)
        return fitted
    }
}

// MARK: - Plain-Text User Bubble Cell

@MainActor
final class TranscriptUserBubbleCell: UICollectionViewCell, UIContextMenuInteractionDelegate {
    private let bubbleView = UIView()
    private let textLabel = UILabel()
    private let metaLabel = UILabel()

    private var topSpacing: CGFloat = 0
    private var copyText: String = ""
    private var onQuote: (@MainActor () -> Void)?
    private var onSelectText: (@MainActor () -> Void)?
    private var measuredWidth: CGFloat = 0
    private var cachedHeight: CGFloat = 48
    private var cachedBubbleSize: CGSize = .zero

    private static let sideInset: CGFloat = 18
    private static let padH: CGFloat = 14
    private static let padV: CGFloat = 10
    private static let maxBubbleWidth: CGFloat = 300

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundConfiguration = .clear()
        clipsToBounds = true

        bubbleView.layer.cornerRadius = RiffetMetrics.groupRadius + 2
        bubbleView.layer.cornerCurve = .continuous
        bubbleView.addInteraction(UIContextMenuInteraction(delegate: self))
        contentView.addSubview(bubbleView)

        textLabel.numberOfLines = 0
        textLabel.lineBreakMode = .byWordWrapping
        bubbleView.addSubview(textLabel)

        metaLabel.numberOfLines = 1
        metaLabel.textAlignment = .right
        contentView.addSubview(metaLabel)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    override func prepareForReuse() {
        super.prepareForReuse()
        onQuote = nil
        onSelectText = nil
        copyText = ""
        measuredWidth = 0
        contentView.layer.removeAllAnimations()
        contentView.alpha = 1
        contentView.transform = .identity
    }

    func configure(text: String, meta: String?, top: CGFloat, accessibilityID: String, copyText: String, onQuote: (@MainActor () -> Void)?, onSelectText: (@MainActor () -> Void)?, palette: Palette) {
        self.topSpacing = top
        self.copyText = copyText
        self.onQuote = onQuote
        self.onSelectText = onSelectText
        self.measuredWidth = 0

        let bodyFont = UIFontMetrics(forTextStyle: .body).scaledFont(for: RiffetSans.uiFont(size: RiffetTranscript.proseSize), compatibleWith: traitCollection)
        let captionFont = RiffetText.caption.uiFont(compatibleWith: traitCollection)

        bubbleView.backgroundColor = palette.uiColor(\.accentSoft)
        textLabel.font = bodyFont
        textLabel.textColor = palette.uiColor(\.fg)
        textLabel.text = text

        metaLabel.isHidden = meta == nil || meta?.isEmpty == true
        metaLabel.font = captionFont
        metaLabel.textColor = palette.uiColor(\.fg4)
        metaLabel.text = meta

        isAccessibilityElement = true
        accessibilityIdentifier = accessibilityID
        accessibilityLabel = text
        setNeedsLayout()
    }

    private func measure(forWidth width: CGFloat) {
        let effectiveWidth = width > 1 ? width : UIScreen.main.bounds.width
        guard abs(effectiveWidth - measuredWidth) > 0.5 else { return }
        measuredWidth = effectiveWidth
        let available = max(80, min(Self.maxBubbleWidth, effectiveWidth - Self.sideInset * 2))
        let maxTextW = max(20, available - Self.padH * 2)
        // Measure via UILabel.sizeThatFits so line-wrapping matches UILabel's own TextKit layout verbatim.
        let fitted = textLabel.sizeThatFits(CGSize(width: maxTextW, height: .greatestFiniteMagnitude))
        let bubbleW = min(available, ceil(fitted.width) + Self.padH * 2)
        let bubbleH = max(ceil(textLabel.font.lineHeight) + Self.padV * 2, ceil(fitted.height) + Self.padV * 2)
        cachedBubbleSize = CGSize(width: bubbleW, height: bubbleH)
        let metaH: CGFloat = metaLabel.isHidden ? 0 : (4 + ceil(metaLabel.font.lineHeight))
        cachedHeight = topSpacing + bubbleH + metaH
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let w = contentView.bounds.width
        measure(forWidth: w)
        let bx = max(Self.sideInset, w - Self.sideInset - cachedBubbleSize.width)
        bubbleView.frame = CGRect(x: bx, y: topSpacing, width: cachedBubbleSize.width, height: cachedBubbleSize.height)
        textLabel.frame = bubbleView.bounds.insetBy(dx: Self.padH, dy: Self.padV)
        if !metaLabel.isHidden {
            let mh = ceil(metaLabel.font.lineHeight)
            metaLabel.frame = CGRect(x: Self.sideInset, y: bubbleView.frame.maxY + 4, width: max(0, w - Self.sideInset * 2), height: mh)
        }
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        measure(forWidth: layoutAttributes.size.width)
        let fitted = layoutAttributes.copy() as! UICollectionViewLayoutAttributes
        fitted.size = CGSize(width: layoutAttributes.size.width, height: cachedHeight)
        return fitted
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        let text = copyText
        let quote = onQuote
        let select = onSelectText
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            var actions: [UIAction] = [
                UIAction(title: String(localized: "复制", bundle: .riffet), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = text
                }
            ]
            if let select {
                actions.append(UIAction(title: String(localized: "选择文字", bundle: .riffet), image: UIImage(systemName: "selection.pin.in.out")) { _ in select() })
            }
            if let quote {
                actions.append(UIAction(title: String(localized: "引用", bundle: .riffet), image: UIImage(systemName: "quote.bubble")) { _ in quote() })
            }
            return UIMenu(children: actions)
        }
    }
}
