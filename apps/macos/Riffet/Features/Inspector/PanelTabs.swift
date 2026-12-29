import SwiftUI

/// A tab of the side panel as the bar draws it.
struct PanelTabItem: Identifiable, Equatable {
    let tab: InspectorTab
    let title: String
    let symbol: String
    var tip: String?
    var passwordInput = false
    var recording = false
    var failedExit = false
    var listeningPort: Int?
    var portTip: String?
    var id: String { tab.id }
}

/// The panel's tabs: what is open there, each with its own close. They scroll sideways when they do
/// not fit; the new-tab button stays after the last one.
struct PanelTabBar: View {
    let items: [PanelTabItem]
    let selected: InspectorTab
    let select: (InspectorTab) -> Void
    let close: (InspectorTab) -> Void
    let newTab: () -> Void
    var inspectPorts: ((InspectorTab) -> Void)?

    var body: some View {
        // Side by side with the new-tab button while they fit; scrolling beside it when they do not.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.xxs) {
                tabs
                newTabButton
            }
            HStack(spacing: Space.xxs) {
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) { tabs }
                        .onChange(of: selected, initial: true) { _, tab in proxy.scrollTo(tab.id) }
                }
                newTabButton
            }
        }
    }

    private var tabs: some View {
        HStack(spacing: Space.xxs) {
            ForEach(items) { item in
                PanelTabLabel(
                    item: item,
                    selected: item.tab == selected,
                    select: { select(item.tab) },
                    close: { close(item.tab) },
                    inspectPorts: inspectPorts.map { handler in { handler(item.tab) } }
                )
                .id(item.id)
            }
        }
    }

    private var newTabButton: some View {
        Button(action: newTab) {
            Image(icon: "plus").font(RiffetFont.text(RiffetTextSize.sm))
        }
        .buttonStyle(IconButtonStyle(size: PanelWindowControls.width))
        .tip("新标签页")
        .accessibilityLabel("新标签页")
    }
}

/// The selected tab keeps its underline when the window loses focus. Only hover adds a fill.
private struct PanelTabLabel: View {
    let item: PanelTabItem
    let selected: Bool
    let select: () -> Void
    let close: () -> Void
    var inspectPorts: (() -> Void)?
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @State private var hovering = false

    /// The longest a name runs before it is cut, as the web's tabs (`max-w-48` less icon and close).
    private static let titleWidth: CGFloat = 140

    var body: some View {
        let style = DisplayPreferences.shared.style
        let ink = appearsActive ? palette.fg : palette.fg2
        HStack(spacing: 0) {
            Button(action: select) {
                HStack(spacing: Space.xs + Space.xxs) {
                    if item.passwordInput {
                        Image(icon: "lock")
                            .font(RiffetFont.text(RiffetTextSize.xs))
                            .foregroundStyle(palette.warning)
                    } else {
                        Image(icon: item.symbol).font(RiffetFont.text(RiffetTextSize.xs))
                    }
                    if item.recording || item.failedExit {
                        Circle()
                            .fill(palette.danger)
                            .frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                            .accessibilityHidden(true)
                    }
                    Text(verbatim: item.title)
                        .font(.riffet(size: S(style.text.body)))
                        .lineLimit(1)
                        .frame(maxWidth: Self.titleWidth, alignment: .leading)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .foregroundStyle(selected || (hovering && appearsActive) ? ink : palette.fg3)
                .padding(.leading, Space.sm)
                .frame(height: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .tip(item.tip ?? item.title)
            if let port = item.listeningPort {
                Button {
                    if let inspectPorts { inspectPorts() } else { select() }
                } label: {
                    Text(verbatim: ":\(port)")
                        .font(RiffetFont.footnote.monospacedDigit())
                        .foregroundStyle(selected ? palette.fg2 : palette.fg3)
                        .padding(.horizontal, Space.xs)
                        .padding(.vertical, Space.xxs)
                        .background(
                            selected ? palette.bgElevated : palette.bgSubtle,
                            in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
                .padding(.leading, Space.xs)
                .tip(item.portTip ?? String(localized: "进程与端口"))
                .accessibilityLabel(String(localized: "查看端口 \(port) 与进程"))
            }
            Button(action: close) {
                Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.x2xs))
            }
            .buttonStyle(IconButtonStyle(size: 20))
            .foregroundStyle(selected || hovering ? palette.fg3 : palette.fg4)
            .tip("关闭标签页")
            .accessibilityLabel("关闭标签页")
        }
        .background(hovering && appearsActive ? palette.bgHover : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .overlay(alignment: .bottom) {
            Capsule().fill(appearsActive ? palette.primary : palette.fg3)
                .modifier(TabUnderline(selected: selected))
                .padding(.horizontal, Space.sm)
        }
        .onHover { hovering = $0 }
    }
}

/// The panel's own controls at the end of its bar: where it sits, full screen, close.
struct PanelChrome {
    var placement: PanelPlacement
    /// Docking beside the conversation needs a window wide enough.
    var canDockRight: Bool
    var setPlacement: (PanelPlacement) -> Void
    var maximized: Bool
    var toggleMaximized: () -> Void
    var close: () -> Void
}

struct PanelWindowControls: View {
    static let width: CGFloat = 26
    let chrome: PanelChrome
    @State private var anchor = MenuAnchor()

    var body: some View {
        let glyph = RiffetFont.text(RiffetTextSize.sm), box = Self.width
        // One run of buttons, spaced as one.
        HStack(spacing: 0) {
            if !chrome.maximized {
                Button { showPlacements() } label: {
                    Image(icon: chrome.placement.symbol).font(glyph)
                }
                .buttonStyle(IconButtonStyle(size: box))
                .background(MenuAnchorView(anchor: anchor))
                .tip("面板位置")
                .accessibilityLabel("面板位置")
            }
            HStack(spacing: 0) {
                Button(action: chrome.toggleMaximized) {
                    Image(icon: chrome.maximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right").font(glyph)
                }
                .buttonStyle(IconButtonStyle(size: box))
                .tip(chrome.maximized ? "退出全屏 (⌥⌘F)" : "全屏 (⌥⌘F)")
                .accessibilityLabel(chrome.maximized ? "退出全屏 (⌥⌘F)" : "全屏 (⌥⌘F)")
                Button(action: chrome.close) {
                    Image(icon: "xmark").font(glyph)
                }
                .buttonStyle(IconButtonStyle(size: box))
                .tip("关闭")
                .accessibilityLabel("关闭")
            }
            .panelDragHandle()
        }
    }

    private func showPlacements() {
        let menu = NSMenu()
        menu.autoenablesItems = false
        var picked: PanelPlacement?
        for placement in PanelPlacement.allCases {
            let item = MenuAction.item(String(localized: placement.title)) { picked = placement }
            item.state = placement == chrome.placement ? .on : .off
            item.isEnabled = placement != .right || chrome.canDockRight
            menu.addItem(item)
        }
        if anchor.popUp(menu), let picked { chrome.setPlacement(picked) }
    }
}
