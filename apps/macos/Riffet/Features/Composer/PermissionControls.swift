import SwiftUI
import RiffetKit

enum PermissionIconStyle: String, CaseIterable, Identifiable {
    case shield, semantic, gate, ring
    var id: String { rawValue }
    var title: String {
        switch self {
        case .shield: String(localized: "盾牌")
        case .semantic: String(localized: "语义")
        case .gate: String(localized: "门禁")
        case .ring: String(localized: "圆环")
        }
    }
}

enum PermissionTier: String, CaseIterable, Identifiable {
    case read, ask, `default`, workspace, auto, deny, full
    var id: String { rawValue }
    var title: String {
        switch self {
        case .read: String(localized: "只读")
        case .ask: String(localized: "每次询问")
        case .default: String(localized: "默认")
        case .workspace: String(localized: "工作区")
        case .auto: String(localized: "自动审查")
        case .deny: String(localized: "拒绝")
        case .full: String(localized: "全部放行")
        }
    }

    static func of(_ mode: String) -> PermissionTier {
        switch mode {
        case "read-only", "plan": .read
        case "allowlist", "manual", "off", "request-review": .ask
        case "default", "strict", "low": .default
        case "acceptEdits", "on-request", "workspace-write", "proceed-in-sandbox", "medium": .workspace
        case "auto-review", "auto": .auto
        case "dontAsk": .deny
        case "unrestricted", "bypassPermissions", "danger-full-access", "always-proceed", "high", "never": .full
        default: .default
        }
    }
}

enum PermissionIconGlyphs {
    struct Shape {
        var stroke = Path()
        var dashed = Path()
        var fills: [CGRect] = []
    }

    private static var shieldOutline: Path {
        var p = Path()
        p.move(to: CGPoint(x: 12, y: 2.3))
        p.addCurve(to: CGPoint(x: 19, y: 5), control1: CGPoint(x: 14.2, y: 3.8), control2: CGPoint(x: 17, y: 5))
        p.addQuadCurve(to: CGPoint(x: 20, y: 6), control: CGPoint(x: 20, y: 5))
        p.addLine(to: CGPoint(x: 20, y: 13))
        p.addCurve(to: CGPoint(x: 12, y: 22), control1: CGPoint(x: 20, y: 18), control2: CGPoint(x: 16.5, y: 20.5))
        p.addCurve(to: CGPoint(x: 4, y: 13), control1: CGPoint(x: 7.5, y: 20.5), control2: CGPoint(x: 4, y: 18))
        p.addLine(to: CGPoint(x: 4, y: 6))
        p.addQuadCurve(to: CGPoint(x: 5, y: 5), control: CGPoint(x: 4, y: 5))
        p.addCurve(to: CGPoint(x: 12, y: 2.3), control1: CGPoint(x: 7, y: 5), control2: CGPoint(x: 9.8, y: 3.8))
        p.closeSubpath()
        return p
    }

    private static var gateOpen: Path {
        var p = Path()
        p.move(to: CGPoint(x: 8.5, y: 4))
        p.addLine(to: CGPoint(x: 6.5, y: 4))
        p.addQuadCurve(to: CGPoint(x: 4, y: 6.5), control: CGPoint(x: 4, y: 4))
        p.addLine(to: CGPoint(x: 4, y: 17.5))
        p.addQuadCurve(to: CGPoint(x: 6.5, y: 20), control: CGPoint(x: 4, y: 20))
        p.addLine(to: CGPoint(x: 8.5, y: 20))
        p.move(to: CGPoint(x: 15.5, y: 4))
        p.addLine(to: CGPoint(x: 17.5, y: 4))
        p.addQuadCurve(to: CGPoint(x: 20, y: 6.5), control: CGPoint(x: 20, y: 4))
        p.addLine(to: CGPoint(x: 20, y: 17.5))
        p.addQuadCurve(to: CGPoint(x: 17.5, y: 20), control: CGPoint(x: 20, y: 20))
        p.addLine(to: CGPoint(x: 15.5, y: 20))
        return p
    }

    private static func addInner(_ tier: PermissionTier, cy: CGFloat, to shape: inout Shape) {
        switch tier {
        case .read:
            shape.stroke.move(to: CGPoint(x: 8.25, y: cy))
            shape.stroke.addQuadCurve(to: CGPoint(x: 15.75, y: cy), control: CGPoint(x: 12, y: cy - 3))
            shape.stroke.addQuadCurve(to: CGPoint(x: 8.25, y: cy), control: CGPoint(x: 12, y: cy + 3))
            shape.stroke.closeSubpath()
            shape.fills.append(CGRect(x: 11.1, y: cy - 0.9, width: 1.8, height: 1.8))
        case .ask:
            shape.stroke.move(to: CGPoint(x: 9.85, y: cy - 1.5))
            shape.stroke.addCurve(to: CGPoint(x: 11.9, y: cy - 3.3), control1: CGPoint(x: 9.85, y: cy - 2.65), control2: CGPoint(x: 10.75, y: cy - 3.3))
            shape.stroke.addCurve(to: CGPoint(x: 13.9, y: cy - 1.65), control1: CGPoint(x: 13.05, y: cy - 3.3), control2: CGPoint(x: 13.9, y: cy - 2.65))
            shape.stroke.addCurve(to: CGPoint(x: 12.55, y: cy + 0.15), control1: CGPoint(x: 13.9, y: cy - 0.7), control2: CGPoint(x: 13.25, y: cy - 0.25))
            shape.stroke.addCurve(to: CGPoint(x: 12, y: cy + 1.2), control1: CGPoint(x: 12.15, y: cy + 0.4), control2: CGPoint(x: 12, y: cy + 0.7))
            shape.fills.append(CGRect(x: 11.2, y: cy + 2.3, width: 1.6, height: 1.6))
        case .default:
            shape.stroke.move(to: CGPoint(x: 9.1, y: cy))
            shape.stroke.addLine(to: CGPoint(x: 11, y: cy + 1.9))
            shape.stroke.addLine(to: CGPoint(x: 14.9, y: cy - 2))
        case .workspace:
            shape.stroke.move(to: CGPoint(x: 10.3, y: cy - 1.9))
            shape.stroke.addLine(to: CGPoint(x: 8.4, y: cy))
            shape.stroke.addLine(to: CGPoint(x: 10.3, y: cy + 1.9))
            shape.stroke.move(to: CGPoint(x: 13.7, y: cy - 1.9))
            shape.stroke.addLine(to: CGPoint(x: 15.6, y: cy))
            shape.stroke.addLine(to: CGPoint(x: 13.7, y: cy + 1.9))
        case .auto:
            let r: CGFloat = 3.6
            shape.stroke.move(to: CGPoint(x: 12, y: cy - r))
            shape.stroke.addQuadCurve(to: CGPoint(x: 12 + r, y: cy), control: CGPoint(x: 12, y: cy))
            shape.stroke.addQuadCurve(to: CGPoint(x: 12, y: cy + r), control: CGPoint(x: 12, y: cy))
            shape.stroke.addQuadCurve(to: CGPoint(x: 12 - r, y: cy), control: CGPoint(x: 12, y: cy))
            shape.stroke.addQuadCurve(to: CGPoint(x: 12, y: cy - r), control: CGPoint(x: 12, y: cy))
            shape.stroke.closeSubpath()
        case .deny:
            shape.stroke.move(to: CGPoint(x: 9.8, y: cy - 2.2))
            shape.stroke.addLine(to: CGPoint(x: 14.2, y: cy + 2.2))
            shape.stroke.move(to: CGPoint(x: 14.2, y: cy - 2.2))
            shape.stroke.addLine(to: CGPoint(x: 9.8, y: cy + 2.2))
        case .full:
            shape.stroke.move(to: CGPoint(x: 12.5, y: cy - 3.6))
            shape.stroke.addLine(to: CGPoint(x: 9.6, y: cy + 0.2))
            shape.stroke.addLine(to: CGPoint(x: 14.4, y: cy + 0.2))
            shape.stroke.addLine(to: CGPoint(x: 11.5, y: cy + 3.6))
        }
    }

    static func shape(for tier: PermissionTier, style: PermissionIconStyle) -> Shape {
        var out = Shape()
        switch style {
        case .shield:
            out.stroke.addPath(shieldOutline)
            addInner(tier, cy: 11.4, to: &out)
        case .semantic:
            switch tier {
            case .read:
                out.stroke.move(to: CGPoint(x: 2.2, y: 12))
                out.stroke.addQuadCurve(to: CGPoint(x: 21.8, y: 12), control: CGPoint(x: 12, y: 4.2))
                out.stroke.addQuadCurve(to: CGPoint(x: 2.2, y: 12), control: CGPoint(x: 12, y: 19.8))
                out.stroke.closeSubpath()
                out.stroke.addEllipse(in: CGRect(x: 9, y: 9, width: 6, height: 6))
            case .ask:
                out.stroke.addArc(
                    center: CGPoint(x: 12, y: 12),
                    radius: 9,
                    startAngle: .radians(atan2(8.0, -4.1)),
                    endAngle: .radians(atan2(4.1, -8.0)),
                    clockwise: true
                )
                out.stroke.addLine(to: CGPoint(x: 2, y: 22))
                out.stroke.closeSubpath()
                addInner(.ask, cy: 12, to: &out)
            case .default:
                out.stroke.addPath(shieldOutline)
                addInner(.default, cy: 11.4, to: &out)
            case .workspace:
                out.stroke.move(to: CGPoint(x: 8, y: 8))
                out.stroke.addLine(to: CGPoint(x: 4, y: 12))
                out.stroke.addLine(to: CGPoint(x: 8, y: 16))
                out.stroke.move(to: CGPoint(x: 16, y: 8))
                out.stroke.addLine(to: CGPoint(x: 20, y: 12))
                out.stroke.addLine(to: CGPoint(x: 16, y: 16))
                out.stroke.move(to: CGPoint(x: 13.5, y: 6))
                out.stroke.addLine(to: CGPoint(x: 10.5, y: 18))
            case .auto:
                out.stroke.move(to: CGPoint(x: 12, y: 3))
                out.stroke.addQuadCurve(to: CGPoint(x: 21, y: 12), control: CGPoint(x: 12, y: 12))
                out.stroke.addQuadCurve(to: CGPoint(x: 12, y: 21), control: CGPoint(x: 12, y: 12))
                out.stroke.addQuadCurve(to: CGPoint(x: 3, y: 12), control: CGPoint(x: 12, y: 12))
                out.stroke.addQuadCurve(to: CGPoint(x: 12, y: 3), control: CGPoint(x: 12, y: 12))
                out.stroke.closeSubpath()
                out.stroke.move(to: CGPoint(x: 19, y: 4))
                out.stroke.addLine(to: CGPoint(x: 19, y: 7))
                out.stroke.move(to: CGPoint(x: 17.5, y: 5.5))
                out.stroke.addLine(to: CGPoint(x: 20.5, y: 5.5))
            case .deny:
                out.stroke.addEllipse(in: CGRect(x: 3, y: 3, width: 18, height: 18))
                out.stroke.move(to: CGPoint(x: 5.64, y: 5.64))
                out.stroke.addLine(to: CGPoint(x: 18.36, y: 18.36))
            case .full:
                out.stroke.move(to: CGPoint(x: 13, y: 3))
                out.stroke.addLine(to: CGPoint(x: 5, y: 13.5))
                out.stroke.addLine(to: CGPoint(x: 11.5, y: 13.5))
                out.stroke.addLine(to: CGPoint(x: 11, y: 21))
                out.stroke.addLine(to: CGPoint(x: 19, y: 10.5))
                out.stroke.addLine(to: CGPoint(x: 12.5, y: 10.5))
                out.stroke.closeSubpath()
            }
        case .gate:
            if tier == .ask || tier == .auto || tier == .full {
                out.stroke.addPath(gateOpen)
            } else {
                out.stroke.addRoundedRect(in: CGRect(x: 4, y: 4, width: 16, height: 16), cornerSize: CGSize(width: 3.5, height: 3.5))
            }
            addInner(tier, cy: 12, to: &out)
        case .ring:
            let circle = CGRect(x: 3, y: 3, width: 18, height: 18)
            if tier == .auto {
                out.dashed.addEllipse(in: circle)
            } else {
                out.stroke.addEllipse(in: circle)
            }
            addInner(tier, cy: 12, to: &out)
        }
        return out
    }

    static func menuImage(for mode: String, style: PermissionIconStyle, color: NSColor? = nil) -> NSImage {
        let size: CGFloat = 15
        let shape = Self.shape(for: .of(mode), style: style)
        let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { _ in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            let scale = size / 24
            ctx.scaleBy(x: scale, y: scale)
            let ink = (color ?? .labelColor).cgColor
            ctx.setStrokeColor(ink)
            ctx.setFillColor(ink)
            ctx.setLineWidth(1.25 / scale)
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            ctx.addPath(shape.stroke.cgPath)
            ctx.strokePath()
            if !shape.dashed.isEmpty {
                ctx.saveGState()
                ctx.setLineDash(phase: 0, lengths: [3.5, 2.5])
                ctx.addPath(shape.dashed.cgPath)
                ctx.strokePath()
                ctx.restoreGState()
            }
            for rect in shape.fills {
                ctx.fillEllipse(in: rect)
            }
            return true
        }
        image.isTemplate = color == nil
        return image
    }

    static func warningSymbolImage(color: NSColor) -> NSImage? {
        let config = NSImage.SymbolConfiguration(pointSize: 12, weight: .regular)
            .applying(.init(paletteColors: [color]))
        return NSImage.icon("exclamationmark.triangle", accessibilityDescription: nil)?
            .withSymbolConfiguration(config)
    }
}

struct PermissionIconView: View {
    let tier: PermissionTier
    var style: PermissionIconStyle? = nil
    var size: CGFloat = 15
    var color: Color? = nil

    init(tier: PermissionTier, style: PermissionIconStyle? = nil, size: CGFloat = 15, color: Color? = nil) {
        self.tier = tier
        self.style = style
        self.size = size
        self.color = color
    }

    init(mode: String, style: PermissionIconStyle? = nil, size: CGFloat = 15, color: Color? = nil) {
        self.init(tier: .of(mode), style: style, size: size, color: color)
    }

    var body: some View {
        let resolvedStyle = style ?? DisplayPreferences.shared.permissionIconStyle
        let shape = PermissionIconGlyphs.shape(for: tier, style: resolvedStyle)
        let scaled = size * DisplayPreferences.shared.textScale
        Canvas { context, canvasSize in
            let scale = canvasSize.width / 24
            let strokeWidth = 1.25 / scale
            context.transform = CGAffineTransform(scaleX: scale, y: scale)
            let shading: GraphicsContext.Shading = color.map { .color($0) } ?? .foreground
            context.stroke(shape.stroke, with: shading, style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round))
            if !shape.dashed.isEmpty {
                context.stroke(shape.dashed, with: shading, style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round, dash: [3.5, 2.5]))
            }
            for rect in shape.fills {
                context.fill(Path(ellipseIn: rect), with: shading)
            }
        }
        .frame(width: scaled, height: scaled)
        .accessibilityHidden(true)
    }
}

/// The approval mode as its semantic glyph on the composer toolbar; its choices and any active
/// runtime fallback warnings live in the native menu (`ApprovalPicker.tsx`).
struct OptionMenu: View, Equatable {
    let title: String
    let options: [NativeBackendOption]
    let selection: String
    var modes: [NativeBackendOption] = []
    var modeSelection = ""
    var chooseMode: ((String) -> Void)?
    /// The permission originally saved on the session when the Agent reported a different effective one.
    var requestedApproval: String? = nil
    /// Localized provider warning for the effective permission (e.g. Claude Auto fallback reason).
    var approvalWarning: String? = nil
    /// Active work-mode fallback reported by the Agent (e.g. Antigravity mode fallback).
    var modeFallback: NativeModeFallback? = nil
    /// Wire agent id, used to name the Agent in mode fallback notices.
    var backendId: String? = nil
    let choose: (String) -> Void
    @Environment(\.palette) private var palette
    @State private var anchor = MenuAnchor()

    private var showsModes: Bool { modes.count > 1 && chooseMode != nil }

    /// Compare the chip's data; each click builds a separate static AppKit menu so streaming
    /// updates cannot rebuild subtitle rows while AppKit is tracking the open menu.
    static func == (lhs: OptionMenu, rhs: OptionMenu) -> Bool {
        lhs.title == rhs.title
            && lhs.options == rhs.options
            && lhs.selection == rhs.selection
            && lhs.modes == rhs.modes
            && lhs.modeSelection == rhs.modeSelection
            && lhs.requestedApproval == rhs.requestedApproval
            && lhs.approvalWarning == rhs.approvalWarning
            && lhs.modeFallback == rhs.modeFallback
            && lhs.backendId == rhs.backendId
    }

    private var currentOption: NativeBackendOption? {
        options.first { $0.id == selection }
    }

    private var currentLabel: String {
        currentOption?.label ?? (selection == "custom" ? String(localized: "自定义") : (selection.isEmpty ? String(localized: "默认") : selection))
    }

    private var requestedApprovalLabel: String? {
        guard let requestedApproval else { return nil }
        return options.first { $0.id == requestedApproval }?.label ?? requestedApproval
    }

    private var approvalDifference: String? {
        guard let requestedLabel = requestedApprovalLabel else { return nil }
        return String(localized: "会话选择了 \(requestedLabel)，当前权限为 \(currentLabel)。")
    }

    private var caution: String? {
        approvalWarning ?? (currentOption?.tone == "warning" ? currentOption?.description_ : nil)
    }

    private var modeFallbackMessage: String? {
        guard let modeFallback, let backendId else { return nil }
        let requested = modes.first { $0.id == modeFallback.requestedMode }?.label ?? modeFallback.requestedMode
        let actual = modes.first { $0.id == modeFallback.actualMode }?.label ?? modeFallback.actualMode
        let agent = backendLabel(backendId)
        return String(localized: "\(agent) 无法启用 \(requested)，当前使用 \(actual) 模式。")
    }

    private var modeFallbackTip: String? {
        guard let modeFallback else { return nil }
        let requested = modes.first { $0.id == modeFallback.requestedMode }?.label ?? modeFallback.requestedMode
        if backendId == "antigravity" && modeSelection == "agent" && selection == "proceed-in-sandbox" {
            return String(localized: "\(requested) 未生效，编辑文件需要确认")
        }
        return modeFallbackMessage
    }

    private var hasWarningBadge: Bool {
        modeFallback != nil || approvalDifference != nil || caution != nil || currentOption?.tone == "warning"
    }

    private var isRisky: Bool {
        Self.risky(selection) || currentOption?.tone == "warning"
    }

    private var tooltipText: String {
        if let approvalDifference { return approvalDifference }
        if let modeFallbackTip { return modeFallbackTip }
        var lines: [String] = []
        if showsModes, let mode = modes.first(where: { $0.id == modeSelection }) {
            let modeTitle = String(localized: "工作模式")
            lines.append(String(localized: "\(modeTitle)：\(mode.label)"))
        }
        lines.append(String(localized: "\(title)：\(currentLabel)"))
        if let caution, !caution.isEmpty { lines.append(caution) }
        return lines.joined(separator: "\n")
    }

    var body: some View {
        Button { showMenu() } label: {
            PermissionIconView(mode: selection, color: isRisky ? palette.warning : palette.fg2)
                .overlay(alignment: .topTrailing) {
                    if hasWarningBadge {
                        Image(icon: "exclamationmark.circle.fill")
                            .resizable()
                            .scaledToFit()
                            .frame(width: Space.sm + Space.xxs, height: Space.sm + Space.xxs)
                            .foregroundStyle(palette.warning)
                            .background(Circle().fill(palette.bgElevated))
                            .offset(x: Space.xs, y: -Space.xs)
                            .accessibilityHidden(true)
                    }
                }
        }
        .buttonStyle(ChipButtonStyle())
        .background(MenuAnchorView(anchor: anchor))
        .fixedSize()
        .tip(tooltipText)
        .accessibilityLabel(title)
        .accessibilityValue(value)
    }

    /// The approval, and the mode too when the menu offers one.
    private var value: String {
        var parts = [currentLabel]
        if showsModes, let mode = modes.first(where: { $0.id == modeSelection }) {
            let modeTitle = String(localized: "工作模式")
            parts.append(String(localized: "\(modeTitle)：\(mode.label)"))
        }
        if let approvalDifference { parts.append(approvalDifference) }
        else if let modeFallbackTip { parts.append(modeFallbackTip) }
        else if let caution { parts.append(caution) }
        return parts.joined(separator: " · ")
    }

    /// A mode's symbol on the same 15-point canvas as the permission glyphs, so both groups' titles line up.
    private static func modeImage(_ id: String) -> NSImage? {
        guard let symbol = NSImage.icon(modeSymbol(id))?.withSymbolConfiguration(.init(pointSize: 12, weight: .regular)) else { return nil }
        let side: CGFloat = 15
        let image = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
            let fit = min(1, side / max(symbol.size.width, symbol.size.height))
            let size = NSSize(width: symbol.size.width * fit, height: symbol.size.height * fit)
            symbol.draw(in: NSRect(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2, width: size.width, height: size.height))
            return true
        }
        image.isTemplate = true
        return image
    }

    private static func modeSymbol(_ id: String) -> String {
        switch id {
        case "plan", "spec": "list.bullet.clipboard"
        case "ask": "questionmark.bubble"
        case "accept-edits": "pencil.line"
        case "auto": "sparkles"
        default: "infinity"
        }
    }

    private func showMenu() {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let warningColor = palette.nsColor(\.warning)
        var selectedMode: String?
        if showsModes {
            menu.addItem(.sectionHeader(title: String(localized: "工作模式")))
            if let fallbackMessage = modeFallbackMessage {
                let notice = NSMenuItem(title: modeFallbackTip ?? fallbackMessage, action: nil, keyEquivalent: "")
                if modeFallbackTip != fallbackMessage { notice.subtitle = fallbackMessage }
                notice.image = PermissionIconGlyphs.warningSymbolImage(color: warningColor)
                notice.isEnabled = false
                menu.addItem(notice)
            }
            for mode in modes {
                let id = mode.id
                let item = MenuAction.item(mode.label) { selectedMode = id }
                item.subtitle = mode.description_
                item.state = id == modeSelection ? .on : .off
                item.image = Self.modeImage(id)
                menu.addItem(item)
            }
            menu.addItem(.separator())
        }
        menu.addItem(.sectionHeader(title: title))
        if let requestedLabel = requestedApprovalLabel {
            let notice = NSMenuItem(title: String(localized: "当前权限：\(currentLabel)"), action: nil, keyEquivalent: "")
            notice.subtitle = String(localized: "会话原选择 \(requestedLabel)")
            notice.image = PermissionIconGlyphs.warningSymbolImage(color: warningColor)
            notice.isEnabled = false
            menu.addItem(notice)
        }
        let style = DisplayPreferences.shared.permissionIconStyle
        var selected: String?
        if currentOption == nil && selection == "custom" {
            let custom = NSMenuItem(title: String(localized: "自定义"), action: nil, keyEquivalent: "")
            custom.state = .on
            custom.isEnabled = false
            menu.addItem(custom)
        }
        for option in options {
            let id = option.id
            let item = MenuAction.item(option.label) { selected = id }
            item.subtitle = id == selection ? (caution ?? option.description_) : option.description_
            item.state = id == selection ? .on : .off
            let modeRisky = Self.risky(id) || option.tone == "warning" || (id == selection && approvalWarning != nil)
            item.image = PermissionIconGlyphs.menuImage(
                for: id, style: style,
                color: modeRisky ? warningColor : nil
            )
            menu.addItem(item)
        }
        // Apply the choice only after AppKit has finished tracking and closed the menu.
        guard anchor.popUp(menu) else { return }
        if let selected, selected != selection { choose(selected) }
        if let selectedMode, selectedMode != modeSelection { chooseMode?(selectedMode) }
    }

    private static func risky(_ id: String) -> Bool {
        ["unrestricted", "bypassPermissions", "danger-full-access", "always-proceed", "never", "high"].contains(id)
    }
}
