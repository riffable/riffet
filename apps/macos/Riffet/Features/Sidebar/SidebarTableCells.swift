import AppKit
import QuartzCore
import RiffetKit

/// Pure AppKit recycled cells for `CustomSidebar`'s `NSTableView`, replacing the non-recycling
/// `ScrollView { LazyVStack }` (docs/guide/performance.md §3.4). Each cell draws directly with
/// AppKit/CALayer primitives—no `NSHostingView`, no offscreen `.mask`, no per-row tracking areas.

private let sidebarHorizontalInset: CGFloat = Space.sm

// MARK: - Leading Status Mark (pure AppKit + CoreGraphics)

/// Draws the 16pt leading status slot before a session title: terminal icon, running spinner,
/// waiting halo dot, unread dot, or task `WorkItemStatusIcon` ring (with a Core Animation arc).
@MainActor
final class SidebarLeadingMarkView: NSView {
    private let iconView = NSImageView()
    private let spinner = NSProgressIndicator()
    private let shapeLayer = CAShapeLayer()
    private let accentLayer = CAShapeLayer()
    private let haloLayer = CAShapeLayer()
    private let arcLayer = CAShapeLayer()

    private var spinning = false
    private var turningArc = false

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false

        iconView.imageScaling = .scaleProportionallyDown
        iconView.isHidden = true
        addSubview(iconView)

        spinner.style = .spinning
        spinner.isIndeterminate = true
        spinner.usesThreadedAnimation = true
        spinner.controlSize = .mini
        spinner.isHidden = true
        addSubview(spinner)

        for sub in [haloLayer, shapeLayer, accentLayer, arcLayer] {
            sub.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
            sub.isHidden = true
            layer?.addSublayer(sub)
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    private var lastConfig: (session: Session, unread: Bool, taskStatus: String?, palette: Palette, style: StyleSpec, appearsActive: Bool)?

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        let scale = window?.backingScaleFactor ?? 2
        for sub in [haloLayer, shapeLayer, accentLayer, arcLayer] { sub.contentsScale = scale }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        if let c = lastConfig {
            configure(session: c.session, unread: c.unread, taskStatus: c.taskStatus, palette: c.palette, style: c.style, appearsActive: c.appearsActive)
        }
    }

    override func layout() {
        super.layout()
        iconView.frame = bounds
        let side: CGFloat = 10
        spinner.frame = NSRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2, width: side, height: side)
    }

    func reset() {
        lastConfig = nil
        iconView.isHidden = true
        setSpinner(false)
        setArc(false, color: nil)
        haloLayer.isHidden = true
        shapeLayer.isHidden = true
        accentLayer.isHidden = true
    }

    func configure(session: Session, unread: Bool, taskStatus: String?, palette: Palette, style: StyleSpec, appearsActive: Bool) {
        reset()
        lastConfig = (session, unread, taskStatus, palette, style, appearsActive)
        effectiveAppearance.performAsCurrentDrawingAppearance {
            self.applyMark(session: session, unread: unread, taskStatus: taskStatus, palette: palette, style: style, appearsActive: appearsActive)
        }
    }

    private func applyMark(session: Session, unread: Bool, taskStatus: String?, palette: Palette, style: StyleSpec, appearsActive: Bool) {
        let running = SessionStatePill.running(session.state)
        let dotAlpha: Float = appearsActive ? 1 : 0.55

        if session.terminalHold != nil {
            let size = S(style.text.label - 1)
            let config = NSImage.SymbolConfiguration(pointSize: size, weight: .regular)
            iconView.image = NSImage.icon("terminal", accessibilityDescription: String(localized: "在终端中"))?.withSymbolConfiguration(config)
            iconView.contentTintColor = palette.nsColor(\.fg3)
            iconView.isHidden = false
            return
        }
        if running, let taskStatus {
            configureTaskStatus(taskStatus, running: true, palette: palette, appearsActive: appearsActive)
            return
        }
        if running {
            setSpinner(true)
            return
        }
        if session.state == .waiting {
            configureDot(palette.nsColor(\.warning), halo: appearsActive, opacity: dotAlpha)
            return
        }
        if unread {
            let color = session.state == .failed ? palette.nsColor(\.danger) : palette.nsColor(\.accent)
            configureDot(color, halo: false, opacity: dotAlpha)
            return
        }
        if let taskStatus {
            configureTaskStatus(taskStatus, running: false, palette: palette, appearsActive: appearsActive)
        }
    }

    private func setSpinner(_ active: Bool) {
        if active {
            spinner.isHidden = false
            if !spinning {
                spinner.startAnimation(nil)
                spinning = true
            }
        } else {
            if spinning {
                spinner.stopAnimation(nil)
                spinning = false
            }
            spinner.isHidden = true
        }
    }

    private func configureDot(_ color: NSColor, halo: Bool, opacity: Float) {
        let midX = bounds.width / 2
        let midY = bounds.height / 2
        if halo {
            let hr: CGFloat = 5.5
            haloLayer.frame = bounds
            haloLayer.path = CGPath(ellipseIn: CGRect(x: midX - hr, y: midY - hr, width: hr * 2, height: hr * 2), transform: nil)
            haloLayer.fillColor = color.withAlphaComponent(0.22).cgColor
            haloLayer.opacity = opacity
            haloLayer.isHidden = false
        }
        let r: CGFloat = 3.5
        shapeLayer.frame = bounds
        shapeLayer.path = CGPath(ellipseIn: CGRect(x: midX - r, y: midY - r, width: r * 2, height: r * 2), transform: nil)
        shapeLayer.fillColor = color.cgColor
        shapeLayer.strokeColor = nil
        shapeLayer.opacity = opacity
        shapeLayer.isHidden = false
    }

    private func configureTaskStatus(_ status: String, running: Bool, palette: Palette, appearsActive: Bool) {
        let base: NSColor = switch status {
        case "doing": palette.nsColor(\.accent)
        case "watching": palette.nsColor(\.fg3)
        case "review": palette.nsColor(\.warning)
        case "done": palette.nsColor(\.success)
        default: palette.nsColor(\.fg4)
        }
        let tone = base.withAlphaComponent(appearsActive ? 0.80 : 0.50)
        let box = CGRect(x: (bounds.width - 14) / 2, y: (bounds.height - 14) / 2, width: 14, height: 14)
        let ringRect = box.insetBy(dx: 1.8, dy: 1.8)

        if running {
            setArc(true, color: tone.cgColor, in: box)
        } else if status != "done" {
            shapeLayer.frame = bounds
            shapeLayer.path = CGPath(ellipseIn: ringRect, transform: nil)
            shapeLayer.fillColor = nil
            shapeLayer.strokeColor = tone.cgColor
            shapeLayer.lineWidth = 1.15
            shapeLayer.lineDashPattern = status == "todo" ? [1.4, 2] : nil
            shapeLayer.opacity = 1
            shapeLayer.isHidden = false
        }

        let center = CGPoint(x: box.midX, y: box.midY)
        accentLayer.frame = bounds
        accentLayer.lineDashPattern = nil
        accentLayer.opacity = 1
        switch status {
        case "doing", "review":
            let endAngle: CGFloat = status == "doing" ? (.pi / 2) : .pi
            let path = CGMutablePath()
            path.move(to: center)
            path.addArc(center: center, radius: 3.1, startAngle: -.pi / 2, endAngle: endAngle, clockwise: false)
            path.closeSubpath()
            accentLayer.path = path
            accentLayer.fillColor = tone.cgColor
            accentLayer.strokeColor = nil
            accentLayer.isHidden = false
        case "watching":
            accentLayer.path = CGPath(ellipseIn: CGRect(x: center.x - 2, y: center.y - 2, width: 4, height: 4), transform: nil)
            accentLayer.fillColor = tone.cgColor
            accentLayer.strokeColor = nil
            accentLayer.isHidden = false
        case "done":
            let path = CGMutablePath()
            path.move(to: CGPoint(x: box.minX + 4.5, y: box.minY + 7.2))
            path.addLine(to: CGPoint(x: box.minX + 6.2, y: box.minY + 8.9))
            path.addLine(to: CGPoint(x: box.minX + 9.6, y: box.minY + 5.4))
            accentLayer.path = path
            accentLayer.fillColor = nil
            accentLayer.strokeColor = (running ? tone : base.withAlphaComponent(appearsActive ? 0.62 : 0.40)).cgColor
            accentLayer.lineWidth = 1.35
            accentLayer.lineCap = .round
            accentLayer.lineJoin = .round
            accentLayer.isHidden = false
        case "cancelled":
            let path = CGMutablePath()
            path.move(to: CGPoint(x: box.minX + 4.6, y: box.minY + 9.4))
            path.addLine(to: CGPoint(x: box.minX + 9.4, y: box.minY + 4.6))
            accentLayer.path = path
            accentLayer.fillColor = nil
            accentLayer.strokeColor = tone.cgColor
            accentLayer.lineWidth = 1.15
            accentLayer.lineCap = .round
            accentLayer.isHidden = false
        default:
            break
        }
    }

    private func setArc(_ active: Bool, color: CGColor?, in box: CGRect = CGRect(x: 1, y: 1, width: 14, height: 14)) {
        guard active, let color else {
            if turningArc {
                arcLayer.removeAnimation(forKey: "turn")
                turningArc = false
            }
            arcLayer.isHidden = true
            return
        }
        arcLayer.frame = box
        arcLayer.path = CGPath(ellipseIn: CGRect(origin: .zero, size: box.size).insetBy(dx: 1.8, dy: 1.8), transform: nil)
        arcLayer.fillColor = nil
        arcLayer.strokeColor = color
        arcLayer.lineWidth = 1.15
        arcLayer.lineCap = .round
        arcLayer.strokeEnd = 0.7
        arcLayer.isHidden = false
        if !turningArc, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let turn = CABasicAnimation(keyPath: "transform.rotation.z")
            turn.fromValue = 0
            turn.toValue = 2 * Double.pi
            turn.duration = 1
            // motion-loop: task conversation running indicator, paused under Reduce Motion
            turn.repeatCount = .infinity
            turn.isRemovedOnCompletion = false
            arcLayer.add(turn, forKey: "turn")
            turningArc = true
        }
    }
}

// MARK: - Helpers

@MainActor
private func makeLabel() -> NSTextField {
    let field = NSTextField(labelWithString: "")
    field.isEditable = false
    field.isSelectable = false
    field.isBordered = false
    field.drawsBackground = false
    field.lineBreakMode = .byTruncatingTail
    field.maximumNumberOfLines = 1
    field.cell?.usesSingleLineMode = true
    field.cell?.truncatesLastVisibleLine = true
    return field
}

@MainActor
private func rowBackgroundColor(palette: Palette, selected: Bool, hovered: Bool, appearsActive: Bool) -> NSColor {
    if selected { return appearsActive ? palette.nsColor(\.bgActive) : palette.nsColor(\.bgHover) }
    return hovered ? palette.nsColor(\.bgHover) : .clear
}

// MARK: - Session Row Cell

@MainActor
final class SidebarSessionCell: NSTableCellView {
    static let identifier = NSUserInterfaceItemIdentifier("sidebar.session")

    private let bgView = NSView()
    private let markView = SidebarLeadingMarkView(frame: CGRect(x: 0, y: 0, width: iconColumn, height: iconColumn))
    private let titleField = makeLabel()
    private let placeField = makeLabel()
    private let badgeIcon = NSImageView()
    private let trailingField = makeLabel()

    private(set) var session: Session?
    private var showProject = false
    private var projectName: String?
    private var serverBadge: ServerBadgeInfo?
    private var taskStatus: String?
    private var selectedState = false
    private var hoveredState = false
    private var appearsActiveState = true
    private var palette: Palette = ThemeStore.shared.palette
    private var style: StyleSpec = DisplayPreferences.shared.style

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true

        bgView.wantsLayer = true
        bgView.layer?.cornerRadius = Radius.control
        bgView.layer?.cornerCurve = .continuous
        addSubview(bgView)

        addSubview(markView)
        addSubview(titleField)

        placeField.isHidden = true
        addSubview(placeField)

        badgeIcon.imageScaling = .scaleProportionallyDown
        badgeIcon.isHidden = true
        addSubview(badgeIcon)

        trailingField.alignment = .right
        addSubview(trailingField)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        session = nil
        hoveredState = false
        selectedState = false
        markView.reset()
        placeField.isHidden = true
        badgeIcon.isHidden = true
    }

    func configure(
        session: Session,
        showProject: Bool,
        projectName: String?,
        serverBadge: ServerBadgeInfo?,
        taskStatus: String?,
        selected: Bool,
        unread: Bool,
        hovered: Bool,
        appearsActive: Bool,
        palette: Palette,
        style: StyleSpec,
        nowMillis: Int64
    ) {
        self.session = session
        self.showProject = showProject
        self.projectName = projectName?.isEmpty == false ? projectName : nil
        self.serverBadge = serverBadge
        self.taskStatus = taskStatus
        self.selectedState = selected
        self.hoveredState = hovered
        self.appearsActiveState = appearsActive
        self.palette = palette
        self.style = style

        let title = session.shownTitle.isEmpty ? String(localized: "新会话") : session.shownTitle
        if titleField.stringValue != title { titleField.stringValue = title }

        markView.configure(session: session, unread: unread, taskStatus: taskStatus, palette: palette, style: style, appearsActive: appearsActive)
        applyVisualState(nowMillis: nowMillis)
        needsLayout = true
    }

    func setHovered(_ hovered: Bool) {
        guard hoveredState != hovered else { return }
        hoveredState = hovered
        applyChromeColors()
        needsLayout = true
    }

    func setSelection(selected: Bool, unread: Bool, appearsActive: Bool) {
        guard let session else { return }
        selectedState = selected
        appearsActiveState = appearsActive
        markView.configure(session: session, unread: unread, taskStatus: taskStatus, palette: palette, style: style, appearsActive: appearsActive)
        applyChromeColors()
        if session.state == .waiting {
            trailingField.textColor = appearsActive ? palette.nsColor(\.warning) : palette.nsColor(\.fg3)
        }
        needsLayout = true
    }

    func updateActivity(nowMillis: Int64) {
        guard let session else { return }
        if session.state == .waiting {
            let waitingText = String(localized: "待确认")
            if trailingField.stringValue != waitingText { trailingField.stringValue = waitingText }
            trailingField.textColor = appearsActiveState ? palette.nsColor(\.warning) : palette.nsColor(\.fg3)
            trailingField.isHidden = false
        } else if let text = relativeLabel(value: activityAt(session: session), now: nowMillis), !text.isEmpty {
            if trailingField.stringValue != text {
                trailingField.stringValue = text
                needsLayout = true
            }
            trailingField.textColor = palette.nsColor(\.fg4)
            trailingField.isHidden = false
        } else {
            trailingField.stringValue = ""
            trailingField.isHidden = true
        }
    }

    private func applyVisualState(nowMillis: Int64) {
        let labelSize = S(style.text.label)
        trailingField.font = NSFont.monospacedDigitSystemFont(ofSize: labelSize, weight: .regular)
        placeField.font = NSFont.riffet(size: labelSize)
        placeField.textColor = palette.nsColor(\.fg4)
        placeField.stringValue = projectName ?? ""

        if let badge = serverBadge {
            let tint = badge.offline ? palette.nsColor(\.warning) : palette.nsColor(\.fg4)
            badgeIcon.isHidden = false
            let cfg = NSImage.SymbolConfiguration(pointSize: labelSize, weight: .regular)
            badgeIcon.image = NSImage.icon("link", accessibilityDescription: badge.label)?.withSymbolConfiguration(cfg)
            badgeIcon.contentTintColor = tint
        } else {
            badgeIcon.isHidden = true
        }

        updateActivity(nowMillis: nowMillis)
        applyChromeColors()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyChromeColors()
    }

    private func applyChromeColors() {
        guard let session else { return }
        let activeSelection = selectedState && appearsActiveState
        effectiveAppearance.performAsCurrentDrawingAppearance {
            bgView.layer?.backgroundColor = rowBackgroundColor(palette: palette, selected: selectedState, hovered: hoveredState, appearsActive: appearsActiveState).cgColor
        }
        titleField.font = NSFont.riffet(size: S(style.text.sidebar), weight: activeSelection ? .medium : .regular)
        titleField.textColor = session.archivedAt != nil
            ? palette.nsColor(\.fg3)
            : (activeSelection || hoveredState ? palette.nsColor(\.fg) : palette.nsColor(\.fg2))
        placeField.isHidden = !(hoveredState && showProject && projectName != nil)
    }

    override func layout() {
        super.layout()
        let h = bounds.height
        let contentX = sidebarHorizontalInset
        let contentW = max(0, bounds.width - sidebarHorizontalInset * 2)
        bgView.frame = CGRect(x: contentX, y: 0, width: contentW, height: h)

        var left = contentX + rowInset
        var right = contentX + contentW - rowInset

        markView.frame = CGRect(x: left, y: floor((h - iconColumn) / 2), width: iconColumn, height: iconColumn)
        left += iconColumn + Space.sm

        if !trailingField.isHidden {
            let size = trailingField.fittingSize
            let tw = ceil(size.width)
            let th = ceil(size.height)
            trailingField.frame = CGRect(x: right - tw, y: floor((h - th) / 2), width: tw, height: th)
            right -= tw + Space.sm
        }

        if !badgeIcon.isHidden {
            let iconW = ceil(S(style.text.label) + Space.xxs)
            badgeIcon.frame = CGRect(x: right - iconW, y: floor((h - iconW) / 2), width: iconW, height: iconW)
            right -= iconW + Space.sm
        }

        if !placeField.isHidden {
            let maxPlace = style.layout.sidebarWidth * 0.3
            let pSize = placeField.fittingSize
            let pw = min(ceil(pSize.width), maxPlace)
            let ph = ceil(pSize.height)
            placeField.frame = CGRect(x: right - pw, y: floor((h - ph) / 2), width: pw, height: ph)
            right -= pw + Space.xs
        }

        let titleH = ceil(titleField.fittingSize.height)
        titleField.frame = CGRect(x: left, y: floor((h - titleH) / 2), width: max(0, right - left), height: titleH)
    }
}

// MARK: - Project Row Cell

@MainActor
final class SidebarProjectCell: NSTableCellView {
    static let identifier = NSUserInterfaceItemIdentifier("sidebar.project")

    private let iconView = NSImageView()
    private let nameField = makeLabel()
    private let pinView = NSImageView()
    private let serverField = makeLabel()
    private let branchField = makeLabel()
    private let tagFields: [NSTextField] = [makeLabel(), makeLabel()]
    private let tagBoxes: [NSView] = [NSView(), NSView()]
    private let statusDot = NSView()
    private let statusSpinner = NSProgressIndicator()
    private let statusCountField = makeLabel()
    private let addButton = NSButton()

    private(set) var project: Project?
    private var expandedState = false
    private var summary = ProjectRowSummary()
    private var hoveredState = false
    private var appearsActiveState = true
    private var palette: Palette = ThemeStore.shared.palette
    private var style: StyleSpec = DisplayPreferences.shared.style
    private var onNewSession: (() -> Void)?
    private var spinning = false

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true

        iconView.imageScaling = .scaleProportionallyDown
        addSubview(iconView)
        addSubview(nameField)

        pinView.imageScaling = .scaleProportionallyDown
        pinView.isHidden = true
        addSubview(pinView)

        serverField.isHidden = true
        addSubview(serverField)

        branchField.isHidden = true
        addSubview(branchField)

        for i in 0..<2 {
            tagBoxes[i].wantsLayer = true
            tagBoxes[i].layer?.cornerRadius = Radius.control
            tagBoxes[i].layer?.cornerCurve = .continuous
            tagBoxes[i].isHidden = true
            tagBoxes[i].addSubview(tagFields[i])
            addSubview(tagBoxes[i])
        }

        statusDot.wantsLayer = true
        statusDot.isHidden = true
        addSubview(statusDot)

        statusSpinner.style = .spinning
        statusSpinner.isIndeterminate = true
        statusSpinner.usesThreadedAnimation = true
        statusSpinner.controlSize = .mini
        statusSpinner.isHidden = true
        addSubview(statusSpinner)

        statusCountField.isHidden = true
        addSubview(statusCountField)

        addButton.isBordered = false
        addButton.bezelStyle = .inline
        addButton.imagePosition = .imageOnly
        addButton.target = self
        addButton.action = #selector(handleAdd)
        addButton.isHidden = true
        addSubview(addButton)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        project = nil
        summary = ProjectRowSummary()
        hoveredState = false
        onNewSession = nil
        if spinning { statusSpinner.stopAnimation(nil); spinning = false }
        statusSpinner.isHidden = true
        statusDot.isHidden = true
        statusCountField.isHidden = true
        addButton.isHidden = true
    }

    @objc private func handleAdd() {
        onNewSession?()
    }

    func configure(
        project: Project,
        expanded: Bool,
        summary: ProjectRowSummary,
        serverBadge: ServerBadgeInfo?,
        hovered: Bool,
        appearsActive: Bool,
        palette: Palette,
        style: StyleSpec,
        onNewSession: @escaping () -> Void
    ) {
        self.project = project
        self.expandedState = expanded
        self.summary = summary
        self.hoveredState = hovered
        self.appearsActiveState = appearsActive
        self.palette = palette
        self.style = style
        self.onNewSession = onNewSession

        alphaValue = project.archivedAt == nil ? 1 : 0.6
        nameField.stringValue = project.name
        nameField.font = NSFont.riffet(size: S(style.text.sidebar))

        if project.pinnedAt != nil {
            let cfg = NSImage.SymbolConfiguration(pointSize: S(style.text.label - 1), weight: .regular)
            pinView.image = NSImage.icon("pin", accessibilityDescription: String(localized: "已置顶"))?.withSymbolConfiguration(cfg)
            pinView.contentTintColor = palette.nsColor(\.fg4)
            pinView.isHidden = false
        } else {
            pinView.isHidden = true
        }

        if let serverBadge {
            serverField.stringValue = serverBadge.label
            serverField.font = NSFont.riffet(size: S(style.text.label))
            serverField.textColor = serverBadge.offline ? palette.nsColor(\.warning) : palette.nsColor(\.fg4)
            serverField.isHidden = false
        } else {
            serverField.isHidden = true
        }

        if let wt = project.worktree {
            branchField.stringValue = wt.branch
            branchField.font = NSFont.riffet(size: S(style.text.label), mono: true)
            branchField.textColor = palette.nsColor(\.fg4)
            branchField.isHidden = false
        } else {
            branchField.isHidden = true
        }

        let tags = Array((project.tags ?? []).prefix(2))
        for i in 0..<2 {
            if i < tags.count {
                tagFields[i].stringValue = tags[i]
                tagFields[i].font = NSFont.riffet(size: S(style.text.label - 1))
                tagFields[i].textColor = palette.nsColor(\.fg4)
                tagBoxes[i].layer?.backgroundColor = palette.nsColor(\.bgMuted).cgColor
                tagBoxes[i].isHidden = false
            } else {
                tagBoxes[i].isHidden = true
            }
        }

        let addCfg = NSImage.SymbolConfiguration(pointSize: S(style.text.label), weight: .medium)
        addButton.image = NSImage.icon("plus", accessibilityDescription: String(localized: "在 \(project.name) 中新建会话"))?.withSymbolConfiguration(addCfg)
        addButton.contentTintColor = palette.nsColor(\.fg3)

        applyHoverAndState()
        needsLayout = true
    }

    func setHovered(_ hovered: Bool) {
        guard hoveredState != hovered else { return }
        hoveredState = hovered
        applyHoverAndState()
        needsLayout = true
    }

    func setAppearsActive(_ active: Bool) {
        appearsActiveState = active
        applyHoverAndState()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyHoverAndState()
    }

    private func applyHoverAndState() {
        guard project != nil else { return }
        let symbol = hoveredState ? (expandedState ? "chevron.down" : "chevron.right") : "folder"
        let cfg = NSImage.SymbolConfiguration(pointSize: S(style.text.body - 3), weight: hoveredState ? .medium : .regular)
        iconView.image = NSImage.icon(symbol, accessibilityDescription: nil)?.withSymbolConfiguration(cfg)
        iconView.contentTintColor = appearsActiveState ? palette.nsColor(\.fg2) : palette.nsColor(\.fg3)
        nameField.textColor = appearsActiveState ? palette.nsColor(\.fg) : palette.nsColor(\.fg2)

        effectiveAppearance.performAsCurrentDrawingAppearance {
            for box in tagBoxes where !box.isHidden {
                box.layer?.backgroundColor = palette.nsColor(\.bgMuted).cgColor
            }
            addButton.isHidden = !hoveredState
            let showSummary = !expandedState && !hoveredState && summary.hasActivity
            if showSummary {
                if summary.waitingCount > 0 {
                    stopSpinner()
                    statusDot.layer?.backgroundColor = (appearsActiveState ? palette.nsColor(\.warning) : palette.nsColor(\.fg3)).cgColor
                    statusDot.isHidden = false
                    configureSummaryCount(summary.waitingCount, color: appearsActiveState ? palette.nsColor(\.warning) : palette.nsColor(\.fg3))
                } else if summary.runningCount > 0 {
                    statusDot.isHidden = true
                    statusSpinner.isHidden = false
                    if !spinning { statusSpinner.startAnimation(nil); spinning = true }
                    configureSummaryCount(summary.runningCount, color: palette.nsColor(\.fg3))
                } else if summary.unreadCount > 0 {
                    stopSpinner()
                    statusDot.layer?.backgroundColor = (appearsActiveState ? palette.nsColor(\.accent) : palette.nsColor(\.fg3)).cgColor
                    statusDot.isHidden = false
                    configureSummaryCount(summary.unreadCount, color: appearsActiveState ? palette.nsColor(\.accent) : palette.nsColor(\.fg3))
                }
            } else {
                stopSpinner()
                statusDot.isHidden = true
                statusCountField.isHidden = true
            }
        }
    }

    private func stopSpinner() {
        if spinning { statusSpinner.stopAnimation(nil); spinning = false }
        statusSpinner.isHidden = true
    }

    private func configureSummaryCount(_ count: Int, color: NSColor) {
        if count > 1 {
            statusCountField.stringValue = "\(count)"
            statusCountField.font = NSFont.monospacedDigitSystemFont(ofSize: S(style.text.label), weight: .regular)
            statusCountField.textColor = color
            statusCountField.isHidden = false
        } else {
            statusCountField.isHidden = true
        }
    }

    override func layout() {
        super.layout()
        let topGap = style.layout.sidebarGap
        let rowH = max(0, bounds.height - topGap)
        let midY = topGap + rowH / 2
        var left = sidebarHorizontalInset + rowInset
        var right = bounds.width - sidebarHorizontalInset - Space.xs

        // Trailing `+` button or collapsed summary
        if !addButton.isHidden {
            let side: CGFloat = Space.xl
            addButton.frame = CGRect(x: right - side, y: floor(midY - side / 2), width: side, height: side)
            right -= side + Space.xxs
        } else if !statusDot.isHidden || !statusSpinner.isHidden {
            right -= Space.xs
            if !statusCountField.isHidden {
                let s = statusCountField.fittingSize
                let cw = ceil(s.width), ch = ceil(s.height)
                statusCountField.frame = CGRect(x: right - cw, y: floor(midY - ch / 2), width: cw, height: ch)
                right -= cw + Space.xs
            }
            if !statusDot.isHidden {
                let d: CGFloat = 7
                statusDot.layer?.cornerRadius = d / 2
                statusDot.frame = CGRect(x: right - d, y: floor(midY - d / 2), width: d, height: d)
                right -= d + Space.sm
            } else if !statusSpinner.isHidden {
                let s: CGFloat = 10
                statusSpinner.frame = CGRect(x: right - s, y: floor(midY - s / 2), width: s, height: s)
                right -= s + Space.sm
            }
        }

        iconView.frame = CGRect(x: left, y: floor(midY - iconColumn / 2), width: iconColumn, height: iconColumn)
        left += iconColumn + Space.sm

        let nameFit = nameField.fittingSize
        let nameH = ceil(nameFit.height)
        // Reserve room for optional pin/server/branch/tags only when space permits.
        let avail = max(0, right - left)
        let nameW = min(ceil(nameFit.width), avail)
        nameField.frame = CGRect(x: left, y: floor(midY - nameH / 2), width: nameW, height: nameH)
        left += nameW + Space.sm

        if !pinView.isHidden, left + 12 <= right {
            let ps: CGFloat = 12
            pinView.frame = CGRect(x: left, y: floor(midY - ps / 2), width: ps, height: ps)
            left += ps + Space.sm
        } else if !pinView.isHidden {
            pinView.frame = .zero
        }

        if !serverField.isHidden, left < right {
            let maxW = min(style.layout.sidebarWidth * 0.4, right - left)
            let sf = serverField.fittingSize
            let sw = min(ceil(sf.width), maxW)
            let sh = ceil(sf.height)
            serverField.frame = CGRect(x: left, y: floor(midY - sh / 2), width: sw, height: sh)
            left += sw + Space.sm
        } else if !serverField.isHidden {
            serverField.frame = .zero
        }

        if !branchField.isHidden, left < right {
            let bf = branchField.fittingSize
            let bw = min(ceil(bf.width), right - left)
            let bh = ceil(bf.height)
            branchField.frame = CGRect(x: left, y: floor(midY - bh / 2), width: bw, height: bh)
            left += bw + Space.sm
        } else if !branchField.isHidden {
            branchField.frame = .zero
        }

        for i in 0..<2 where !tagBoxes[i].isHidden {
            let tf = tagFields[i].fittingSize
            let tw = ceil(tf.width), th = ceil(tf.height)
            let bw = tw + Space.xs * 2, bh = th + Space.xxs
            if left + bw <= right {
                tagBoxes[i].frame = CGRect(x: left, y: floor(midY - bh / 2), width: bw, height: bh)
                tagFields[i].frame = CGRect(x: Space.xs, y: floor((bh - th) / 2), width: tw, height: th)
                left += bw + Space.sm
            } else {
                tagBoxes[i].frame = .zero
            }
        }
    }
}

// MARK: - Section Label Cell

@MainActor
final class SidebarLabelCell: NSTableCellView {
    static let identifier = NSUserInterfaceItemIdentifier("sidebar.label")

    private let titleField = makeLabel()
    private var topPadding: CGFloat = Space.md

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        addSubview(titleField)
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(title: String, first: Bool, palette: Palette, style: StyleSpec) {
        topPadding = first ? Space.xs : Space.md
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.riffet(size: S(style.text.label), weight: .medium),
            .foregroundColor: palette.nsColor(\.fg4),
            .kern: 0.25,
        ]
        titleField.attributedStringValue = NSAttributedString(string: title, attributes: attrs)
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let rowH = max(0, bounds.height - topPadding)
        let fh = ceil(titleField.fittingSize.height)
        let left = sidebarHorizontalInset + rowInset
        titleField.frame = CGRect(x: left, y: floor(topPadding + (rowH - fh) / 2), width: max(0, bounds.width - left - sidebarHorizontalInset), height: fh)
    }
}

// MARK: - Quiet Link Cell (展开其余 / 收起历史 / 内容搜索)

@MainActor
final class SidebarLinkCell: NSTableCellView {
    static let identifier = NSUserInterfaceItemIdentifier("sidebar.link")

    private let iconView = NSImageView()
    private let titleField = makeLabel()
    private var hoveredState = false
    private var palette: Palette = ThemeStore.shared.palette
    private var style: StyleSpec = DisplayPreferences.shared.style
    private var topOffset: CGFloat = 0

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        iconView.imageScaling = .scaleProportionallyDown
        addSubview(iconView)
        addSubview(titleField)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        hoveredState = false
    }

    func configure(symbol: String?, title: String, hovered: Bool, topOffset: CGFloat = 0, palette: Palette, style: StyleSpec) {
        self.hoveredState = hovered
        self.palette = palette
        self.style = style
        self.topOffset = topOffset

        if let symbol {
            let cfg = NSImage.SymbolConfiguration(pointSize: S(style.text.label), weight: .medium)
            iconView.image = NSImage.icon(symbol, accessibilityDescription: nil)?.withSymbolConfiguration(cfg)
            iconView.contentTintColor = palette.nsColor(\.fg4)
            iconView.isHidden = false
        } else {
            iconView.isHidden = true
        }
        titleField.stringValue = title
        titleField.font = NSFont.riffet(size: S(style.text.secondary))
        titleField.textColor = hovered ? palette.nsColor(\.fg2) : palette.nsColor(\.fg3)
        needsLayout = true
    }

    func setHovered(_ hovered: Bool) {
        guard hoveredState != hovered else { return }
        hoveredState = hovered
        titleField.textColor = hovered ? palette.nsColor(\.fg2) : palette.nsColor(\.fg3)
    }

    override func layout() {
        super.layout()
        let rowH = max(0, bounds.height - topOffset)
        let midY = topOffset + rowH / 2
        var left = sidebarHorizontalInset + rowInset
        if !iconView.isHidden {
            iconView.frame = CGRect(x: left, y: floor(midY - iconColumn / 2), width: iconColumn, height: iconColumn)
            left += iconColumn + Space.sm
        }
        let fh = ceil(titleField.fittingSize.height)
        titleField.frame = CGRect(x: left, y: floor(midY - fh / 2), width: max(0, bounds.width - left - sidebarHorizontalInset - rowInset), height: fh)
    }
}

// MARK: - Empty Cell (空项目 / 空列表)

@MainActor
final class SidebarEmptyCell: NSTableCellView {
    static let identifier = NSUserInterfaceItemIdentifier("sidebar.empty")

    private let titleField = makeLabel()
    private let actionButton = NSButton()
    private var centered = false
    private var onAction: (() -> Void)?

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        addSubview(titleField)
        actionButton.bezelStyle = .rounded
        actionButton.target = self
        actionButton.action = #selector(handleAction)
        actionButton.isHidden = true
        addSubview(actionButton)
    }

    required init?(coder: NSCoder) { fatalError() }

    @objc private func handleAction() { onAction?() }

    func configure(text: String, centered: Bool, buttonTitle: String? = nil, palette: Palette, style: StyleSpec, onAction: (() -> Void)? = nil) {
        self.centered = centered
        self.onAction = onAction
        titleField.stringValue = text
        titleField.font = NSFont.riffet(size: S(style.text.secondary))
        titleField.textColor = centered ? palette.nsColor(\.fg3) : palette.nsColor(\.fg4)
        titleField.alignment = centered ? .center : .left
        if let buttonTitle {
            actionButton.title = buttonTitle
            actionButton.font = NSFont.riffet(size: S(style.text.secondary), weight: .medium)
            actionButton.isHidden = false
        } else {
            actionButton.isHidden = true
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let fh = ceil(titleField.fittingSize.height)
        if centered {
            let y: CGFloat = Space.xl
            titleField.frame = CGRect(x: sidebarHorizontalInset, y: y, width: max(0, bounds.width - sidebarHorizontalInset * 2), height: fh)
            if !actionButton.isHidden {
                let bs = actionButton.fittingSize
                actionButton.frame = CGRect(x: floor((bounds.width - bs.width) / 2), y: y + fh + Space.sm, width: bs.width, height: bs.height)
            }
        } else {
            let left = sidebarHorizontalInset + rowInset + iconColumn + Space.sm
            titleField.frame = CGRect(x: left, y: floor((bounds.height - fh) / 2), width: max(0, bounds.width - left - sidebarHorizontalInset), height: fh)
        }
    }
}
