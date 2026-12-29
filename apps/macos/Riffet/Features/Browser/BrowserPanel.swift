import SwiftUI
import RiffetKit

// The browser plugin's side panel (docs/BROWSER.md §5): the open conversation's browser, live. The web panel
// (`plugins/riffet/browser/web/BrowserPanel.tsx`) is the reference; this one is native, frames drawn by a layer.

struct BrowserPanel: View {
    let workbench: Workbench
    let project: Project

    var body: some View {
        if let session = workbench.selected, session.projectId == project.id {
            BrowserContent(sessionId: session.id).id(session.id)
        } else {
            Color.clear
        }
    }
}

private func browserTabHost(_ urlString: String) -> String {
    guard !urlString.isEmpty, urlString != "about:blank", let url = URL(string: urlString) else { return "" }
    if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https", let host = url.host, !host.isEmpty {
        if let port = url.port { return "\(host):\(port)" }
        return host
    }
    return url.scheme ?? ""
}

private func browserTabTitle(_ tab: BrowserLiveTab) -> String {
    let trimmed = tab.title.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { return trimmed }
    let host = browserTabHost(tab.url)
    return host.isEmpty ? String(localized: "新标签页") : host
}

private struct BrowserContent: View {
    private static let compactTabWidth: CGFloat = 520

    @State private var live: BrowserLive
    @State private var address = ""
    @State private var compact = false
    @State private var tabsOpen = false
    @FocusState private var editing: Bool
    @Environment(\.inspectorPanelVisible) private var visible
    @Environment(\.palette) private var palette

    init(sessionId: String) { _live = State(initialValue: BrowserLive(sessionId: sessionId)) }

    private var state: BrowserLiveState? { live.state }
    private var tabs: [BrowserLiveTab] { state?.tabs ?? [] }
    private var running: Bool { !tabs.isEmpty }
    private var hasMultiTabs: Bool { tabs.count > 1 }
    private var activeTab: BrowserLiveTab? { tabs.first(where: \.active) ?? tabs.first }
    private var activeURL: String { activeTab?.url ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            if let errorMessage = live.errorMessage {
                errorBar(errorMessage)
            }
            if !compact, hasMultiTabs {
                tabStrip(tabs)
            }
            toolbar
            if let pending = state?.pending {
                pendingBar(pending)
            }
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onGeometryChange(for: Bool.self) { $0.size.width > 0 && $0.size.width < Self.compactTabWidth } action: { compact = $0 }
        // Connected only while the panel is on screen.
        .task(id: visible) {
            guard visible else { return }
            await live.run()
        }
        .onChange(of: activeURL, initial: true) { _, url in if !editing { address = url } }
        .onChange(of: tabs.count) { _, count in if count <= 1 { tabsOpen = false } }
    }

    private var toolbar: some View {
        HStack(spacing: Space.xs) {
            navButton("chevron.left", label: "后退") { live.command("back") }
            navButton("chevron.right", label: "前进") { live.command("forward") }
            navButton("arrow.clockwise", label: "刷新") { live.command("reload") }
            TextField("地址", text: $address)
                .textFieldStyle(.plain)
                .font(RiffetFont.caption)
                .focused($editing)
                .disabled(!(state?.installed ?? false))
                .onSubmit {
                    let url = address.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !url.isEmpty { live.navigate(url) }
                    editing = false
                }
                .padding(.horizontal, Space.sm)
                .frame(height: 26)
                .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).strokeBorder(palette.lineSoft))
            if compact, hasMultiTabs {
                tabsMenuButton(tabs, compact: true)
            } else if !hasMultiTabs {
                Button(action: { live.newTab() }) {
                    Image(icon: "plus").font(RiffetFont.caption)
                }
                .buttonStyle(IconButtonStyle())
                .disabled(!(state?.installed ?? false))
                .tip(Text("新标签页"))
                .accessibilityLabel(Text("新标签页"))
            }
        }
        .padding(.horizontal, Space.sm)
        .frame(height: InspectorMetrics.headerHeight)
        .overlay(alignment: .bottom) { PanelRule() }
    }

    private func navButton(_ icon: String, label: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(icon: icon).font(RiffetFont.caption) }
            .buttonStyle(IconButtonStyle())
            .disabled(!running)
            .tip(Text(label))
            .accessibilityLabel(Text(label))
    }

    private func closeOtherTabs(keeping keepId: String) {
        for tab in tabs where tab.id != keepId {
            live.close(tab.id)
        }
    }

    private func tabStrip(_ tabs: [BrowserLiveTab]) -> some View {
        HStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 0) {
                        ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                            let prevActive = index > 0 && tabs[index - 1].active
                            if index > 0, !tab.active, !prevActive {
                                palette.lineStrong.opacity(0.6)
                                    .frame(width: 1, height: 14)
                            }
                            BrowserTabChip(
                                tab: tab,
                                select: { live.select(tab.id) },
                                close: { live.close(tab.id) }
                            )
                            .id(tab.id)
                        }
                    }
                    .padding(.vertical, Space.xs)
                }
                .onChange(of: activeTab?.id) { _, id in
                    guard let id else { return }
                    withAnimation(Motion.fast) { proxy.scrollTo(id) }
                }
            }
            .frame(maxWidth: .infinity)
            HStack(spacing: Space.xxs) {
                palette.line.frame(width: 1, height: 16).padding(.trailing, Space.xxs)
                Button(action: { live.newTab() }) {
                    Image(icon: "plus").font(RiffetFont.caption)
                }
                .buttonStyle(IconButtonStyle(size: 22))
                .tip(Text("新标签页"))
                .accessibilityLabel(Text("新标签页"))
                tabsMenuButton(tabs, compact: false)
            }
            .padding(.leading, Space.xs)
        }
        .padding(.horizontal, Space.sm)
        .frame(height: 32)
        .background(palette.bgSubtle)
        .overlay(alignment: .bottom) { PanelRule() }
    }

    private func tabsMenuButton(_ tabs: [BrowserLiveTab], compact: Bool) -> some View {
        Button(action: { tabsOpen.toggle() }) {
            HStack(spacing: Space.xxs) {
                Text("\(tabs.count)")
                    .font(compact ? RiffetFont.text(RiffetTextSize.xs, weight: .medium) : RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                    .monospacedDigit()
                Image(icon: "chevron.down")
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.fg4)
            }
            .foregroundStyle(compact ? palette.fg2 : palette.fg3)
            .padding(.horizontal, Space.xs)
            .frame(height: compact ? 26 : 22)
            .background(
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .fill(compact ? palette.bgSubtle : .clear)
            )
            .overlay {
                if compact {
                    RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                        .strokeBorder(palette.lineStrong)
                }
            }
        }
        .buttonStyle(.plain)
        .tip(Text("全部标签页"))
        .accessibilityLabel(Text("全部标签页"))
        .stylePopover(isPresented: $tabsOpen, arrowEdge: .bottom, alignment: .trailing) {
            BrowserTabsPopover(
                tabs: tabs,
                activeId: activeTab?.id,
                select: { id in live.select(id); tabsOpen = false },
                close: { id in live.close(id) },
                closeOthers: { keepId in closeOtherTabs(keeping: keepId); tabsOpen = false },
                newTab: { live.newTab(); tabsOpen = false }
            )
        }
    }

    private func errorBar(_ message: String) -> some View {
        HStack(spacing: Space.sm) {
            Image(icon: "xmark.octagon")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.danger)
            Text(verbatim: message)
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            Button(action: { live.dismissError() }) {
                Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
            }
            .buttonStyle(IconButtonStyle(size: 22))
            .tip(Text("关闭"))
            .accessibilityLabel(Text("关闭"))
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm)
        .background(palette.danger.opacity(0.12))
    }

    private func pendingBar(_ pending: BrowserPending) -> some View {
        HStack(alignment: .top, spacing: Space.sm) {
            if pending.kind == "confirm" {
                (Text(category(pending.category)) + Text(verbatim: " · \(pending.target ?? "")"))
                    .lineLimit(3).frame(maxWidth: .infinity, alignment: .leading)
                Button("拒绝") { live.answer(pending.id, allow: false) }.buttonStyle(SolidButtonStyle(kind: .secondary))
                Button("允许") { live.answer(pending.id, allow: true) }.buttonStyle(SolidButtonStyle(kind: .primary))
            } else {
                Text(verbatim: pending.reason ?? "").lineLimit(4).frame(maxWidth: .infinity, alignment: .leading)
                Button("完成") { live.command("done") }.buttonStyle(SolidButtonStyle(kind: .primary))
            }
        }
        .font(RiffetFont.caption)
        .foregroundStyle(palette.fg)
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm)
        .background(palette.warning.opacity(0.12))
    }

    private func category(_ value: String?) -> LocalizedStringKey {
        switch value {
        case "send": "发送"
        case "submit": "提交"
        case "delete": "删除"
        case "order": "下单"
        default: "付款"
        }
    }

    @ViewBuilder private var content: some View {
        ZStack {
            palette.bgSubtle
            if let state, !state.installed {
                Text("需要先选择或下载浏览器").font(RiffetFont.label).foregroundStyle(palette.fg3)
                    .multilineTextAlignment(.center).padding(Space.lg)
            } else if !running {
                Image(icon: "globe").font(RiffetFont.pageTitle).foregroundStyle(palette.fg4)
            } else {
                BrowserCanvas(live: live, image: live.frame, viewport: CGSize(width: state?.viewport.width ?? 1280, height: state?.viewport.height ?? 800))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Reserve the close slot on every tab so hovering never shifts the title or changes its width.
private struct BrowserTabChip: View {
    let tab: BrowserLiveTab
    let select: () -> Void
    let close: () -> Void
    @State private var hovering = false
    @Environment(\.palette) private var palette

    @FocusState private var closeFocused: Bool

    private var showClose: Bool { tab.active || hovering || closeFocused }

    var body: some View {
        let title = browserTabTitle(tab)
        let host = browserTabHost(tab.url)
        let tipText = !host.isEmpty && host != title ? "\(title) · \(host)" : (tab.url.isEmpty ? title : tab.url)

        ZStack(alignment: .trailing) {
            Button(action: select) {
                HStack(spacing: Space.xs) {
                    if tab.isolated == true {
                        Image(icon: "lock")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.fg4)
                    }
                    Text(verbatim: title)
                        .lineLimit(1).truncationMode(.tail)
                        .font(tab.active ? RiffetFont.text(RiffetTextSize.xs, weight: .medium) : RiffetFont.caption)
                        .foregroundStyle(tab.active || hovering ? palette.fg : palette.fg3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, Space.sm)
                .padding(.trailing, Space.xl)
                .frame(minWidth: 96, maxWidth: 180)
                .frame(height: 24)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(tab.active ? .isSelected : [])

            Button(action: close) {
                Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
            }
            .buttonStyle(IconButtonStyle(size: Space.lg))
            .focused($closeFocused)
            .opacity(showClose ? 1 : 0)
            .allowsHitTesting(showClose)
            .tip(Text("关闭标签页"))
            .accessibilityLabel(Text("关闭标签页"))
        }
        .background(
            RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                .fill(tab.active ? palette.bgPopover : (hovering ? palette.bgHover : .clear))
        )
        .overlay {
            if tab.active {
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .strokeBorder(palette.lineStrong)
            }
        }
        .padding(.horizontal, Space.xxs)
        .onHover { hovering = $0 }
        .tip(Text(verbatim: tipText))
    }
}

private struct BrowserTabsPopover: View {
    let tabs: [BrowserLiveTab]
    let activeId: String?
    let select: (String) -> Void
    let close: (String) -> Void
    let closeOthers: (String) -> Void
    let newTab: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: Space.sm) {
                Text("\(tabs.count) 个标签页")
                    .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(palette.fg2)
                Spacer(minLength: Space.sm)
                if tabs.count > 1, let activeId {
                    Button("关闭其他") { closeOthers(activeId) }
                        .buttonStyle(SolidButtonStyle(kind: .quiet))
                        .controlSize(.small)
                }
                Button(action: newTab) {
                    Image(icon: "plus").font(RiffetFont.caption)
                }
                .buttonStyle(IconButtonStyle(size: 22))
                .tip(Text("新标签页"))
                .accessibilityLabel(Text("新标签页"))
            }
            .padding(.horizontal, Space.md)
            .padding(.vertical, Space.sm)
            .overlay(alignment: .bottom) { PanelRule() }

            ScrollView {
                VStack(spacing: Space.xxs) {
                    ForEach(tabs) { tab in
                        BrowserTabPopoverRow(
                            tab: tab,
                            select: { select(tab.id) },
                            close: { close(tab.id) }
                        )
                    }
                }
                .padding(Space.xs)
            }
            .frame(maxHeight: 288)
        }
        .frame(width: 288)
    }
}

private struct BrowserTabPopoverRow: View {
    let tab: BrowserLiveTab
    let select: () -> Void
    let close: () -> Void
    @State private var hovering = false
    @FocusState private var closeFocused: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        let title = browserTabTitle(tab)
        let host = browserTabHost(tab.url)

        HStack(spacing: Space.xs) {
            Button(action: select) {
                HStack(spacing: Space.sm) {
                    Image(icon: "checkmark")
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.fg)
                        .opacity(tab.active ? 1 : 0)
                        .frame(width: 14)
                    VStack(alignment: .leading, spacing: Space.xxs) {
                        HStack(spacing: Space.xs) {
                            if tab.isolated == true {
                                Image(icon: "lock")
                                    .font(RiffetFont.footnote)
                                    .foregroundStyle(palette.fg4)
                            }
                            Text(verbatim: title)
                                .lineLimit(1).truncationMode(.tail)
                                .font(tab.active ? RiffetFont.text(RiffetTextSize.xs, weight: .medium) : RiffetFont.caption)
                                .foregroundStyle(tab.active || hovering ? palette.fg : palette.fg2)
                        }
                        if !host.isEmpty, host != title {
                            Text(verbatim: host)
                                .lineLimit(1).truncationMode(.tail)
                                .font(RiffetFont.footnote)
                                .foregroundStyle(palette.fg3)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(tab.active ? .isSelected : [])

            Button(action: close) {
                Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
            }
            .buttonStyle(IconButtonStyle(size: Space.lg + Space.xs))
            .focused($closeFocused)
            .opacity(tab.active || hovering || closeFocused ? 1 : 0)
            .allowsHitTesting(tab.active || hovering || closeFocused)
            .tip(Text("关闭标签页"))
            .accessibilityLabel(Text("关闭标签页"))
        }
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.xs)
        .background(
            RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                .fill(tab.active ? palette.bgActive : (hovering ? palette.bgHover : .clear))
        )
        .onHover { hovering = $0 }
    }
}
