import SwiftUI
import UIKit
import RiffetKit

/// Pure UIKit models for high-frequency transcript rows (process headers, tool-run summaries,
/// collapsed single-line tool calls, and plain-text user prompt bubbles).
///
/// Rendering these four ubiquitous row kinds with pooled UIKit cells eliminates SwiftUI
/// `UIHostingConfiguration` view-tree allocation & AutoLayout self-sizing (5–18 ms/row) during
/// conversation open, history paging, 120 Hz scroll, and 160+ call streaming turns.
enum TranscriptNativeRow {
    case processHeader(
        text: String,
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
    case compactTool(
        icon: String,
        verb: String,
        primary: String,
        primaryMono: Bool,
        secondary: String?,
        added: Int,
        removed: Int,
        failed: Bool,
        running: Bool,
        expandable: Bool,
        nested: Bool,
        top: CGFloat,
        accessibilityID: String,
        onTap: @MainActor () -> Void
    )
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
        case .compactTool: return 3
        case .userBubble: return 4
        }
    }

    /// Maps ubiquitous non-prose transcript entries (process headers, tool-run summaries, collapsed
    /// single-line tool calls, and plain-text user messages) to pure UIKit pooled cells.
    /// Any row needing rich interactive subviews (expanded diffs, attachments, failure recovery,
    /// subagents, inline images, or active find highlights) returns `nil` and stays SwiftUI.
    @MainActor
    static func make(
        entry: ConversationRenderPlan.Entry,
        session: Session,
        workbench: Workbench,
        disclosureState: ConversationDisclosureState,
        toolPresentations: ConversationToolPresentationMemo,
        toggleProcess: @escaping @MainActor (TimelineRowProcess, Bool) -> Void,
        expandTool: @escaping @MainActor (String) -> Void,
        quoteText: @escaping @MainActor (String) -> Void,
        selectText: @escaping @MainActor (String) -> Void
    ) -> TranscriptNativeRow? {
        switch entry.content {
        case let .processHeader(process, open):
            // Fall back to SwiftUI when an unconfirmed stop blockage overrides the stopped label.
            if process.stopped && workbench.control?.blockage?.reason == "stop_release_unconfirmed" { return nil }
            let live = process.running || process.turnActive
            let elapsed: String? = {
                guard let s = ServerTime.date(process.startedAt), let e = ServerTime.date(process.endedAt), e > s else { return nil }
                return conversationElapsed(from: s, to: e)
            }()
            let text: String = {
                if live { return String(localized: "处理中", bundle: .riffet) }
                if process.stopped {
                    if let elapsed { return String(localized: "已停止 · \(elapsed)", bundle: .riffet) }
                    return String(localized: "已停止", bundle: .riffet)
                }
                if let elapsed { return String(localized: "已处理 · \(elapsed)", bundle: .riffet) }
                return String(localized: "已处理", bundle: .riffet)
            }()
            return .processHeader(
                text: text,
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
            let expandKey = "tool.\(tool.key).expanded"
            guard disclosureState[expandKey] != true else { return nil }
            guard tool.job == nil, currentToolActivity(item: tool) == nil else { return nil }
            let pres = toolPresentations.value(item: tool, root: workbench.projectRoot(session.projectId), stale: !process.turnActive)
            guard !pres.opensSubagent, pres.images.isEmpty, !pres.dangling else { return nil }
            let row = pres.row
            // Complex multi-part metadata rows stay in SwiftUI `ConversationToolRowHeader` for exact parity.
            guard row.prefix == nil, row.lineRange == nil, row.lineCount == nil,
                  row.extraFiles == nil, row.extraCommands == nil, pres.files == 0 else { return nil }
            let displayPrimary = row.primaryKind == "path" ? splitToolPath(path: row.primary).name : row.primary
            return .compactTool(
                icon: row.icon,
                verb: row.verb,
                primary: displayPrimary,
                primaryMono: row.primaryKind != "prose" && row.primaryKind != "path",
                secondary: row.secondary,
                added: pres.showsDiffStats ? Int(pres.added) : 0,
                removed: pres.showsDiffStats ? Int(pres.removed) : 0,
                failed: pres.failed,
                running: pres.running,
                expandable: pres.hasDetails,
                nested: nested,
                top: entry.topSpacing,
                accessibilityID: "tool.\(pres.id)",
                onTap: { expandTool(expandKey) }
            )
        case let .row(row):
            guard let single = row as? TimelineRowSingle,
                  let user = single.item as? TimelineItemUser,
                  user.attachments.isEmpty,
                  user.references.isEmpty,
                  !user.text.isEmpty,
                  user.run == nil,
                  !single.stopped,
                  CallDeliveryKt.parseCallDelivery(text: user.text) == nil else { return nil }
            let stripped = CallDeliveryKt.stripCallBrief(text: user.text)
            guard !stripped.isEmpty, !stripped.contains("http://"), !stripped.contains("https://"), !stripped.contains("www.") else { return nil }
            let sender = conversationAgentSender(user.from)
            let time = ServerTime.date(user.event.createdAt)?.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLocalization.shared.locale))
            let metaParts = [sender, time].compactMap { $0 }.filter { !$0.isEmpty }
            return .userBubble(
                text: stripped,
                meta: metaParts.isEmpty ? nil : metaParts.joined(separator: " · "),
                top: entry.topSpacing,
                accessibilityID: "user.\(user.key)",
                copyText: stripped,
                onQuote: { quoteText(stripped) },
                onSelectText: { selectText(user.text) }
            )
        default:
            return nil
        }
    }

    /// Maps reply entries and turn footers to off-main laid-out `TranscriptProseContent`.
    @MainActor
    static func proseContent(_ entry: ConversationRenderPlan.Entry, speed: SpeedTag?, highlight: ConversationFindHighlight?) -> TranscriptProseContent? {
        switch entry.content {
        case let .row(row):
            guard let single = row as? TimelineRowSingle, let assistant = single.item as? TimelineItemAssistant else { return nil }
            let active = single.footer == .held
            let footer = single.footer == .shown && !active ? TranscriptProseFooter(text: assistant.text) : nil
            return TranscriptProseContent(source: assistant.text, stateID: "item." + assistant.key, live: active, footer: footer,
                                          top: entry.topSpacing, highlight: highlight)
        case let .item(item, process, _):
            guard let assistant = item as? TimelineItemAssistant else { return nil }
            return TranscriptProseContent(source: assistant.text, stateID: "item." + assistant.key, live: process.turnActive, footer: nil,
                                          top: entry.topSpacing, highlight: highlight)
        case let .footer(process):
            guard let answer = process.answerText else { return nil }
            let parts = [ServerTime.date(process.endedAt)?.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLocalization.shared.locale)), speed?.label].compactMap { $0 }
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

// MARK: - Single-line Pitch Cell (ProcessHeader / ToolRun / CompactTool)

@MainActor
final class TranscriptSingleLineNativeCell: UICollectionViewCell {
    private let hairlineView = UIView()
    private let iconView = UIImageView()
    private let label = UILabel()
    private let chevronView = UIImageView()
    private let ringLayer = CAShapeLayer()

    private var onTap: (@MainActor () -> Void)?
    private var onRead: (@MainActor () -> Void)?
    private var topSpacing: CGFloat = 0
    private var nested = false
    private var running = false
    private var ringColor: UIColor = .tintColor
    private var showChevronLeading = false
    private var showChevronTrailing = false
    private var cachedHeight: CGFloat = RiffetTranscript.rowPitch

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

        label.numberOfLines = 1
        label.lineBreakMode = .byTruncatingTail
        contentView.addSubview(label)

        chevronView.contentMode = .center
        contentView.addSubview(chevronView)

        let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap))
        contentView.addGestureRecognizer(tap)
        clipsToBounds = true
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (cell: TranscriptSingleLineNativeCell, _) in
            cell.ringLayer.strokeColor = cell.ringColor.resolvedColor(with: cell.traitCollection).cgColor
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    override func prepareForReuse() {
        super.prepareForReuse()
        ringLayer.removeAllAnimations()
        ringLayer.isHidden = true
        running = false
        onTap = nil
        onRead = nil
        contentView.layer.removeAllAnimations()
        contentView.alpha = 1
        contentView.transform = .identity
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applySpinAnimation()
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
        anim.repeatCount = .infinity // motion-loop: active tool row spinner, gated on window & Reduce Motion
        anim.isRemovedOnCompletion = false
        ringLayer.add(anim, forKey: "spin")
    }

    @objc private func handleTap() {
        guard let onTap else { return }
        onRead?()
        onTap()
    }

    func configure(_ row: TranscriptNativeRow, palette: Palette, onRead: (@MainActor () -> Void)? = nil) {
        self.onRead = onRead
        let metrics = UIFontMetrics(forTextStyle: .subheadline)
        let textSize = metrics.scaledValue(for: RiffetTranscript.rowText, compatibleWith: traitCollection)
        let iconSize = metrics.scaledValue(for: RiffetTranscript.rowIcon, compatibleWith: traitCollection)
        let pitch = ceil(metrics.scaledValue(for: RiffetTranscript.rowPitch, compatibleWith: traitCollection))
        let metaSize = UIFontMetrics(forTextStyle: .caption1).scaledValue(for: RiffetText.monoMeta.baseSize, compatibleWith: traitCollection)

        var nextRunning = false
        hairlineView.isHidden = true
        nested = false
        showChevronLeading = false
        showChevronTrailing = false

        switch row {
        case let .processHeader(text, open, top, accessibilityID, toggle):
            topSpacing = top
            onTap = toggle
            cachedHeight = top + pitch
            showChevronLeading = true
            let symCfg = UIImage.SymbolConfiguration(pointSize: max(10, iconSize * 0.8), weight: .semibold)
            iconView.image = UIImage(systemName: open ? "chevron.down" : "chevron.right", withConfiguration: symCfg)
            iconView.tintColor = palette.uiColor(\.fg4)
            iconView.isHidden = false
            chevronView.isHidden = true

            label.attributedText = nil
            label.font = UIFont.monospacedDigitSystemFont(ofSize: textSize, weight: .regular)
            label.textColor = palette.uiColor(\.fg3)
            label.text = text

            isAccessibilityElement = true
            accessibilityIdentifier = accessibilityID
            accessibilityLabel = text
            accessibilityValue = open ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet)

        case let .toolRun(icon, title, added, removed, open, top, accessibilityID, toggle):
            topSpacing = top
            onTap = toggle
            cachedHeight = top + pitch
            showChevronTrailing = true
            let symCfg = UIImage.SymbolConfiguration(pointSize: iconSize, weight: .regular)
            iconView.image = UIImage(systemName: ConversationToolHeader.symbol(kind: icon), withConfiguration: symCfg)
            iconView.tintColor = palette.uiColor(\.fg4)
            iconView.isHidden = false

            let chevCfg = UIImage.SymbolConfiguration(pointSize: max(10, iconSize * 0.78), weight: .semibold)
            chevronView.image = UIImage(systemName: open ? "chevron.down" : "chevron.right", withConfiguration: chevCfg)
            chevronView.tintColor = palette.uiColor(\.fg4)
            chevronView.isHidden = false

            let attr = NSMutableAttributedString(
                string: title,
                attributes: [
                    .font: UIFont.systemFont(ofSize: textSize, weight: .regular),
                    .foregroundColor: palette.uiColor(\.fg3),
                ]
            )
            let mono = RiffetMono.uiFont(size: metaSize)
            if added > 0 {
                attr.append(NSAttributedString(string: "  +\(added)", attributes: [.font: mono, .foregroundColor: palette.uiColor(\.success)]))
            }
            if removed > 0 {
                attr.append(NSAttributedString(string: added > 0 ? " −\(removed)" : "  −\(removed)", attributes: [.font: mono, .foregroundColor: palette.uiColor(\.danger)]))
            }
            label.attributedText = attr

            isAccessibilityElement = true
            accessibilityIdentifier = accessibilityID
            accessibilityLabel = title
            accessibilityValue = open ? String(localized: "已展开", bundle: .riffet) : String(localized: "已折叠", bundle: .riffet)

        case let .compactTool(icon, verb, primary, primaryMono, secondary, added, removed, failed, running, expandable, isNested, top, accessibilityID, tap):
            topSpacing = top
            nested = isNested
            onTap = expandable ? tap : nil
            cachedHeight = top + pitch
            hairlineView.isHidden = !isNested
            hairlineView.backgroundColor = palette.uiColor(\.line)

            if running {
                nextRunning = true
                ringColor = palette.uiColor(\.accent)
                iconView.image = nil
                iconView.isHidden = false
                ringLayer.strokeColor = ringColor.resolvedColor(with: traitCollection).cgColor
                ringLayer.isHidden = false
            } else {
                let symCfg = UIImage.SymbolConfiguration(pointSize: iconSize, weight: .regular)
                iconView.image = UIImage(systemName: ConversationToolHeader.symbol(kind: icon), withConfiguration: symCfg)
                iconView.tintColor = failed ? palette.uiColor(\.danger) : palette.uiColor(\.fg4)
                iconView.isHidden = false
            }

            showChevronTrailing = expandable
            chevronView.isHidden = !expandable
            if expandable {
                let chevCfg = UIImage.SymbolConfiguration(pointSize: max(10, iconSize * 0.78), weight: .semibold)
                chevronView.image = UIImage(systemName: "chevron.right", withConfiguration: chevCfg)
                chevronView.tintColor = palette.uiColor(\.fg4)
            }

            let baseFont = UIFont.systemFont(ofSize: textSize, weight: .regular)
            let verbColor = failed ? palette.uiColor(\.danger) : palette.uiColor(\.fg2)
            let attr = NSMutableAttributedString(string: verb, attributes: [.font: baseFont, .foregroundColor: verbColor])
            if !primary.isEmpty {
                let pFont = primaryMono ? RiffetMono.uiFont(size: max(12, textSize - 1)) : baseFont
                attr.append(NSAttributedString(string: " " + primary, attributes: [.font: pFont, .foregroundColor: palette.uiColor(\.fg3)]))
            }
            if let secondary, !secondary.isEmpty {
                attr.append(NSAttributedString(string: " · " + secondary, attributes: [.font: baseFont, .foregroundColor: palette.uiColor(\.fg4)]))
            }
            let mono = RiffetMono.uiFont(size: metaSize)
            if added > 0 {
                attr.append(NSAttributedString(string: "  +\(added)", attributes: [.font: mono, .foregroundColor: palette.uiColor(\.success)]))
            }
            if removed > 0 {
                attr.append(NSAttributedString(string: added > 0 ? " −\(removed)" : "  −\(removed)", attributes: [.font: mono, .foregroundColor: palette.uiColor(\.danger)]))
            }
            label.attributedText = attr

            isAccessibilityElement = true
            accessibilityIdentifier = accessibilityID
            accessibilityLabel = "\(verb) \(primary)"
            accessibilityValue = expandable ? String(localized: "已折叠", bundle: .riffet) : ""

        case .userBubble:
            break
        }
        self.running = nextRunning
        if !nextRunning { ringLayer.isHidden = true }
        applySpinAnimation()
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let sideInset: CGFloat = 18
        let w = contentView.bounds.width
        let rowH = max(1, contentView.bounds.height - topSpacing)
        let y = topSpacing

        let leadX = sideInset + (nested ? RiffetTranscript.rowIconSlot : 0)
        if !hairlineView.isHidden {
            hairlineView.frame = CGRect(x: sideInset + RiffetTranscript.rowIcon / 2 + 2, y: 0, width: 1, height: contentView.bounds.height)
        }

        let iconSlot = RiffetTranscript.rowIconSlot
        iconView.frame = CGRect(x: leadX, y: y, width: iconSlot, height: rowH)
        if !ringLayer.isHidden {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            let side: CGFloat = 13
            ringLayer.frame = CGRect(x: 0, y: (rowH - side) / 2, width: side, height: side)
            ringLayer.path = UIBezierPath(arcCenter: CGPoint(x: side / 2, y: side / 2), radius: side / 2 - 1, startAngle: -.pi / 2, endAngle: -.pi / 2 + .pi * 1.4, clockwise: true).cgPath
            CATransaction.commit()
        }

        let rightLimit = w - sideInset
        let chevronW: CGFloat = showChevronTrailing ? 14 : 0
        let labelX = leadX + iconSlot
        let maxLabelW = max(0, rightLimit - labelX - (chevronW > 0 ? chevronW + RiffetTranscript.chevronGap : 0))
        let fittedW = min(maxLabelW, ceil(label.sizeThatFits(CGSize(width: maxLabelW, height: rowH)).width))
        label.frame = CGRect(x: labelX, y: y, width: showChevronTrailing ? fittedW : maxLabelW, height: rowH)
        if showChevronTrailing {
            chevronView.frame = CGRect(x: label.frame.maxX + RiffetTranscript.chevronGap, y: y, width: chevronW, height: rowH)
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

        let bodyFont = UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: RiffetTranscript.proseSize), compatibleWith: traitCollection)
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
