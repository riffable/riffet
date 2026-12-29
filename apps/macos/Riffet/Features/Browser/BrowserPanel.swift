import SwiftUI
import RiffetKit

// The browser plugin's side panel (docs/BROWSER.md §5): the open conversation's browser, live. The web panel
// (`plugins/riffet/browser/web/BrowserPanel.tsx`) is the reference; this one is native, frames drawn by a layer.

struct BrowserPanel: View {
    let workbench: Workbench
    let project: Project

    var body: some View {
        if let session = workbench.selected, session.projectId == project.id {
            BrowserContent(sessionId: session.id) { workbench.open(sessionId: $0) }.id(session.id)
        } else {
            Color.clear
        }
    }
}

func browserTabHost(_ urlString: String) -> String {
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
    return host.isEmpty ? String(localized: "起始页") : host
}

private struct BrowserContent: View {
    @State private var live: BrowserLive
    private let openSession: (String) -> Void
    @State private var history: BrowserHistorySection?
    @State private var narrow = false
    @State private var machinesOpen = false
    @Environment(\.inspectorPanelVisible) private var visible
    @Environment(\.palette) private var palette

    init(sessionId: String, openSession: @escaping (String) -> Void) {
        _live = State(initialValue: BrowserLive(sessionId: sessionId))
        self.openSession = openSession
    }

    private var state: BrowserLiveState? { live.state }
    private var activeTab: BrowserLiveTab? { state?.tabs.first(where: \.active) ?? state?.tabs.first }
    private var library: BrowserLibrary? { activeTab?.isolated == true ? nil : live.library }
    private var startPage: Bool {
        guard let activeTab else { return true }
        return activeTab.isolated != true && activeTab.url == "about:blank"
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar.zIndex(1)
            if let errorMessage = live.errorMessage { errorBar(errorMessage) }
            if let pending = state?.pending { pendingBar(pending) }
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onGeometryChange(for: Bool.self) { $0.size.width < 500 } action: { narrow = $0 }
        .task(id: visible) {
            guard visible else { return }
            await live.run()
        }
        .onChange(of: activeTab?.id) { _, _ in history = nil }
        .onChange(of: activeTab?.url) { _, _ in history = nil }
        .onChange(of: state?.pending?.id) { _, _ in history = nil }
    }

    private var toolbar: some View {
        HStack(spacing: Space.xxs) {
            navButton("chevron.left", label: "后退", enabled: history != nil || activeTab != nil) {
                if history != nil { history = nil } else { live.command("back") }
            }
            if !narrow {
                navButton("chevron.right", label: "前进", enabled: activeTab != nil && history == nil) { live.command("forward") }
                navButton("arrow.clockwise", label: "刷新", enabled: !startPage && history == nil) { live.command("reload") }
            }
            BrowserAddressBar(live: live, active: activeTab, history: $history)
                .padding(.horizontal, Space.xs)
            if library != nil {
                navButton("clock.arrow.circlepath", label: "浏览历史", enabled: state?.pending == nil) {
                    history = history == nil ? .visits : nil
                }
            }
            if let targets = live.targets, !targets.options.isEmpty || !targets.selected.isEmpty {
                navButton("server.rack", label: "浏览器运行位置", enabled: state?.pending == nil) { machinesOpen.toggle() }
                    .stylePopover(isPresented: $machinesOpen, arrowEdge: .bottom, alignment: .trailing) {
                        VStack(spacing: Space.xxs) {
                            machine("", title: Text("会话服务器"), selected: targets.selected.isEmpty)
                            ForEach(targets.options) { item in
                                machine(item.id, title: Text(verbatim: item.name), selected: targets.selected == item.id)
                            }
                        }
                        .padding(Space.xs)
                    }
            }
            if state?.installed == true {
                if activeTab == nil {
                    navButton("plus.rectangle.on.rectangle", label: "新建网页标签页", enabled: true) {
                        history = nil
                        live.newTab()
                    }
                } else {
                    BrowserTabControls(live: live, history: $history, narrow: narrow)
                }
            }
        }
        .padding(.horizontal, Space.sm)
        .frame(height: InspectorMetrics.headerHeight)
        .overlay(alignment: .bottom) { PanelRule() }
    }

    private func machine(_ id: String, title: Text, selected: Bool) -> some View {
        Button {
            machinesOpen = false
            history = nil
            live.selectTarget(id)
        } label: {
            HStack(spacing: Space.sm) {
                title.lineLimit(1)
                Spacer()
                if selected { Image(icon: "checkmark") }
            }
            .font(RiffetFont.label)
            .padding(Space.sm)
        }
        .buttonStyle(HoverRowStyle())
    }

    private func navButton(_ icon: String, label: LocalizedStringKey, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(icon: icon).font(RiffetFont.label) }
            .buttonStyle(IconButtonStyle())
            .disabled(!enabled)
            .tip(Text(label))
            .accessibilityLabel(Text(label))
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
                (pending.reason?.isEmpty == false ? Text(verbatim: pending.reason ?? "") : Text("已暂停 Agent 操作")).lineLimit(4).frame(maxWidth: .infinity, alignment: .leading)
                Button("完成") { live.done(pending.id) }.buttonStyle(SolidButtonStyle(kind: .primary))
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
            if let state, !state.installed, live.errorMessage == nil {
                Text("需要先选择或下载浏览器").font(RiffetFont.label).foregroundStyle(palette.fg3)
                    .multilineTextAlignment(.center).padding(Space.lg)
            } else if let section = Binding($history), let library, state?.pending == nil {
                BrowserHistory(live: live, library: library, openSession: openSession, section: section) { history = nil }
            } else if startPage, let library, state?.installed == true, state?.pending == nil {
                BrowserStartPage(live: live, library: library, narrow: narrow) { history = .visits }
                    .id(activeTab?.id)
            } else if activeTab == nil {
                Image(icon: "globe").font(RiffetFont.pageTitle).foregroundStyle(palette.fg4)
            } else {
                BrowserCanvas(live: live, image: live.frame, viewport: CGSize(width: state?.viewport.width ?? 1280, height: state?.viewport.height ?? 800))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Shares the panel's live connection without owning a second set of tabs.
private struct BrowserTabControls: View {
    let live: BrowserLive
    @Binding var history: BrowserHistorySection?
    let narrow: Bool
    @State private var tabsOpen = false
    @Environment(\.palette) private var palette

    private var tabs: [BrowserLiveTab] { live.state?.tabs ?? [] }
    private var active: BrowserLiveTab? { tabs.first(where: \.active) ?? tabs.first }

    var body: some View {
        Button { tabsOpen.toggle() } label: {
            HStack(spacing: Space.xs) {
                Text(verbatim: String(tabs.count))
                Image(icon: "chevron.down").font(RiffetFont.footnote)
            }
            .font(RiffetFont.caption.monospacedDigit())
            .foregroundStyle(palette.fg2)
            .padding(.horizontal, Space.xs)
            .frame(height: 28)
        }
        .buttonStyle(HoverRowStyle())
        .accessibilityLabel(Text("\(tabs.count) 个标签页"))
        .tip(Text("全部标签页"))
        .stylePopover(isPresented: $tabsOpen, arrowEdge: .bottom, alignment: .trailing) { menu }
        .onChange(of: live.state?.pending?.id) { _, _ in tabsOpen = false }
    }

    private func run(_ action: () -> Void) {
        tabsOpen = false
        history = nil
        action()
    }

    private func command(_ label: LocalizedStringKey, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Image(icon: icon).foregroundStyle(palette.fg3).frame(width: 14)
                Text(label)
            }
            .font(RiffetFont.label)
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
        }
        .buttonStyle(HoverRowStyle())
    }

    private var menu: some View {
        VStack(spacing: Space.xxs) {
            BrowserPageList(tabs: tabs, library: active?.isolated == true ? nil : live.library, select: { id in run { live.select(id) } }, close: { id in
                if tabs.count == 1 { tabsOpen = false }
                live.close(id)
            })
            PanelRule()
            command("新建网页标签页", icon: "plus") { run { live.newTab() } }
            if live.state?.pending == nil {
                command("接管浏览器", icon: "hand.raised") { run { live.command("takeOver") } }
            }
            if active?.isolated != true, live.library != nil, live.state?.pending == nil {
                command("最近关闭", icon: "clock.arrow.circlepath") { tabsOpen = false; history = .closed }
            }
            if tabs.count > 1, let active {
                command("关闭其他", icon: "xmark") {
                    for tab in tabs where tab.id != active.id { live.close(tab.id) }
                    tabsOpen = false
                }
            }
            if narrow, let active {
                PanelRule()
                command("前进", icon: "chevron.right") { run { live.command("forward") } }
                    .disabled(history != nil)
                command("刷新", icon: "arrow.clockwise") { run { live.command("reload") } }
                    .disabled(history != nil || active.url == "about:blank")
            }
        }
        .padding(Space.xs)
        .frame(width: 240)
    }
}

private struct BrowserPageList: View {
    let tabs: [BrowserLiveTab]
    let library: BrowserLibrary?
    let select: (String) -> Void
    let close: (String) -> Void
    @FocusState private var focused: String?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: Space.xxs) {
                    ForEach(tabs) { tab in
                        BrowserTabPopoverRow(tab: tab, icon: tab.isolated != true && tab.canSave == true ? library?.icon(for: tab.url) : nil,
                                             focus: $focused,
                                             select: { select(tab.id) }, close: { close(tab.id) })
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(288, CGFloat(tabs.count) * 44))
            .onAppear { focused = tabs.first(where: \.active)?.id ?? tabs.first?.id }
            .onChange(of: focused) { _, id in if let id { proxy.scrollTo(id) } }
            .onKeyPress(.downArrow) { move(1) }
            .onKeyPress(.upArrow) { move(-1) }
        }
    }

    private func move(_ step: Int) -> KeyPress.Result {
        guard !tabs.isEmpty else { return .ignored }
        let current = tabs.firstIndex { $0.id == focused } ?? (step > 0 ? -1 : 0)
        focused = tabs[(current + step + tabs.count) % tabs.count].id
        return .handled
    }
}

private struct BrowserTabPopoverRow: View {
    let tab: BrowserLiveTab
    let icon: String?
    let focus: FocusState<String?>.Binding
    let select: () -> Void
    let close: () -> Void
    @State private var hovering = false
    @FocusState private var closeFocused: Bool
    @Environment(\.palette) private var palette

    private var showClose: Bool { tab.active || hovering || focus.wrappedValue == tab.id || closeFocused }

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
                    if let icon {
                        BrowserSiteIcon(url: tab.url, icon: icon)
                    }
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
            .focused(focus, equals: tab.id)
            .onKeyPress(.delete) { close(); return .handled }
            .onKeyPress(.return) { select(); return .handled }

            Button(action: close) {
                Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
            }
            .buttonStyle(IconButtonStyle(size: Space.lg + Space.xs))
            .focused($closeFocused)
            .opacity(showClose ? 1 : 0)
            .allowsHitTesting(showClose)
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
