import SwiftUI
import RiffetKit

/// A suggestion always names a local tab or a URL from the current server's library.
private struct BrowserSuggestion: Identifiable {
    let url: String
    let title: String
    let symbol: String
    var tab: String?
    var id: String { url }
}

struct BrowserAddressBar: View {
    let live: BrowserLive
    let active: BrowserLiveTab?
    @Binding var history: BrowserHistorySection?
    @Environment(\.inspectorPanelVisible) private var visible
    @Environment(\.palette) private var palette
    @FocusState private var editing: Bool
    @State private var address = ""
    @State private var selected: String?
    @State private var selection: TextSelection?

    private var library: BrowserLibrary? { active?.isolated == true ? nil : live.library }
    private var url: String { active?.url == "about:blank" ? "" : active?.url ?? "" }
    private var displayAddress: String {
        guard !url.isEmpty else { return "" }
        guard let scheme = URL(string: url)?.scheme, ["http", "https"].contains(scheme) else { return url }
        return browserTabHost(url)
    }
    private var composing: Bool { (NSApp.keyWindow?.firstResponder as? NSTextView)?.hasMarkedText() == true }

    private var matches: [BrowserSuggestion] {
        let query = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard visible, editing, live.state?.pending == nil, query.isEmpty || query != url, let library else { return [] }
        let terms = query.split(whereSeparator: \.isWhitespace).map(String.init)
        let limit = Int(BudgetsKt.BROWSER_PLUGIN_BUDGET_SUGGESTIONS)
        var entries: [BrowserSuggestion] = []
        var seen: Set<String> = [url]
        func add(_ url: String, _ title: String, _ symbol: String, tab: String? = nil) {
            guard terms.allSatisfy({ title.localizedCaseInsensitiveContains($0) || url.localizedCaseInsensitiveContains($0) }),
                  seen.insert(url).inserted else { return }
            entries.append(BrowserSuggestion(url: url, title: title, symbol: symbol, tab: tab))
        }
        for tab in live.state?.tabs ?? [] where !tab.active && tab.isolated != true && tab.canSave == true {
            add(tab.url, tab.title, "macwindow", tab: tab.id)
            if entries.count == limit { return entries }
        }
        for site in library.bookmarks {
            add(site.url, site.title, "star")
            if entries.count == limit { return entries }
        }
        for site in library.history {
            add(site.url, site.title, "clock")
            if entries.count == limit { break }
        }
        return entries
    }

    var body: some View {
        let items = matches
        HStack(spacing: Space.sm) {
            BrowserSiteIcon(url: url, icon: !editing && active?.canSave == true ? library?.icon(for: url) : nil,
                            fallback: editing || url.isEmpty ? "magnifyingglass" : "globe")
            TextField("输入网址或搜索历史", text: $address, selection: $selection)
                .accessibilityLabel(Text("地址"))
                .textFieldStyle(.plain)
                .font(RiffetFont.label)
                .focused($editing)
                .disabled(live.state?.installed != true)
                .onSubmit {
                    guard !composing else { return }
                    let input = address.trimmingCharacters(in: .whitespacesAndNewlines)
                    let keyword = library != nil && !input.isEmpty && input != url
                        && input.lowercased() != "localhost" && !input.contains { ".:/".contains($0) }
                    if keyword && items.isEmpty {
                        selection = TextSelection(range: address.startIndex..<address.endIndex)
                        return
                    }
                    submit(items.first { $0.id == selected } ?? (keyword ? items.first : nil))
                }
                .onKeyPress(.downArrow) { move(1, in: items) }
                .onKeyPress(.upArrow) { move(-1, in: items) }
                .onExitCommand {
                    guard !composing else { return }
                    editing = false
                }
                .onChange(of: active?.id) { _, _ in editing = false; address = displayAddress }
                .onChange(of: url, initial: true) { _, _ in if !editing { address = displayAddress } }
                .onChange(of: address) { _, _ in selected = nil }
                .onChange(of: live.state?.pending?.id) { _, _ in editing = false }
                .onChange(of: visible) { _, shown in if !shown { editing = false } }
                .onChange(of: history) { _, _ in editing = false }
                .onChange(of: editing) { _, focused in
                    selected = nil
                    address = focused ? url : displayAddress
                    selection = focused ? TextSelection(range: address.startIndex..<address.endIndex) : nil
                }
            if let active, let library, active.canSave == true, !editing {
                let saved = library.bookmarks.contains { $0.url == url }
                let label = saved ? Text("移除收藏") : Text("收藏网页")
                Button {
                    if saved { live.unbookmark(url) }
                    else { live.bookmark(url, title: active.title) }
                } label: {
                    Image(icon: saved ? "star.fill" : "star")
                        .font(RiffetFont.caption)
                        .foregroundStyle(saved ? palette.accent : palette.fg3)
                }
                .buttonStyle(IconButtonStyle(size: 22))
                .tip(label)
                .accessibilityLabel(label)
            }
        }
        .padding(.leading, Space.sm)
        .padding(.trailing, Space.xxs)
        .frame(height: 32)
        .fieldBezel(focused: editing)
        .overlay(alignment: .bottom) {
            if !items.isEmpty {
                suggestions(items)
                    .alignmentGuide(.bottom) { $0[.top] - Space.xs }
            }
        }
    }

    private func suggestions(_ items: [BrowserSuggestion]) -> some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(items) { item in
                        Button { submit(item) } label: {
                            HStack(spacing: Space.sm) {
                                let icon = library?.icon(for: item.url)
                                if let icon {
                                    BrowserSiteIcon(url: item.url, icon: icon)
                                } else {
                                    Image(icon: item.symbol).foregroundStyle(palette.fg3)
                                }
                                VStack(alignment: .leading, spacing: Space.xxs) {
                                    Text(verbatim: item.title.isEmpty ? browserTabHost(item.url) : item.title).foregroundStyle(palette.fg)
                                    Text(verbatim: item.url).foregroundStyle(palette.fg3).font(RiffetFont.footnote)
                                }
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                if icon != nil {
                                    Image(icon: item.symbol).foregroundStyle(palette.fg3)
                                }
                            }
                            .font(RiffetFont.caption)
                            .padding(.horizontal, Space.sm)
                            .frame(height: 44)
                            .background(selected == item.id ? palette.bgActive : .clear,
                                        in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                        }
                        .buttonStyle(HoverRowStyle())
                    }
                }
                .onChange(of: selected) { _, value in
                    if let value { reader.scrollTo(value) }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(CGFloat(items.count) * 44, 220))
        }
        .padding(Space.xs)
        .background(palette.bgPopover, in: RoundedRectangle(cornerRadius: Radius.menu, style: .continuous))
        .elevation(.pop)
    }

    private func move(_ step: Int, in items: [BrowserSuggestion]) -> KeyPress.Result {
        guard !composing, !items.isEmpty else { return .ignored }
        let index = items.firstIndex { $0.id == selected } ?? (step > 0 ? -1 : 0)
        selected = items[(index + step + items.count) % items.count].id
        return .handled
    }

    private func submit(_ item: BrowserSuggestion?) {
        let target = item?.url ?? address.trimmingCharacters(in: .whitespacesAndNewlines)
        editing = false
        history = nil
        if let tab = item?.tab { live.select(tab) }
        else if !target.isEmpty { live.navigate(target) }
    }
}
