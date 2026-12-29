import SwiftUI

enum BrowserHistorySection { case visits, closed }

/// Both lists keep the server's order. Day boundaries use the reader's time zone.
struct BrowserHistory: View {
    let live: BrowserLive
    let library: BrowserLibrary
    let openSession: (String) -> Void
    @Binding var section: BrowserHistorySection
    let back: () -> Void
    @State private var query = ""
    private var showClosed: Bool { section == .closed }
    @State private var confirmClear = false
    @Environment(\.palette) private var palette

    private struct Day: Identifiable {
        let id: Date
        var visits: [BrowserVisit]
    }

    private var days: [Day] {
        let calendar = Calendar.current
        let terms = query.split(whereSeparator: \.isWhitespace).map(String.init)
        var result: [Day] = []
        for item in showClosed ? library.closed : library.history {
            guard terms.allSatisfy({ word in
                item.title.localizedCaseInsensitiveContains(word) || item.url.localizedCaseInsensitiveContains(word)
                    || item.sessionTitle?.localizedCaseInsensitiveContains(word) == true
            }) else { continue }
            let start = calendar.startOfDay(for: item.date)
            if result.last?.id == start {
                result[result.count - 1].visits.append(item)
            } else {
                result.append(Day(id: start, visits: [item]))
            }
        }
        return result
    }

    var body: some View {
        let groups = days
        VStack(spacing: Space.md) {
            HStack(spacing: Space.sm) {
                Button(action: back) { Image(icon: "chevron.left").font(RiffetFont.caption) }
                    .buttonStyle(IconButtonStyle())
                    .tip(Text("返回"))
                    .accessibilityLabel(Text("返回"))
                SegmentedTrack(selection: $section, fontSize: RiffetTextSize.xs.size, inset: Space.sm) {
                    Text("浏览历史").tag(BrowserHistorySection.visits)
                    Text("最近关闭").tag(BrowserHistorySection.closed)
                }
                .onChange(of: showClosed) { _, _ in query = "" }
                Spacer(minLength: 0)
                Button { confirmClear = true } label: { Image(icon: "trash").font(RiffetFont.caption) }
                    .buttonStyle(IconButtonStyle())
                    .tip(Text("清空浏览历史？"))
                    .accessibilityLabel(Text("清空浏览历史？"))
                    .disabled(library.history.isEmpty && library.closed.isEmpty)
            }
            TextField("搜索历史记录", text: $query)
                .textFieldStyle(RiffetFieldStyle())
                .font(RiffetFont.label)
            if groups.isEmpty {
                ContentUnavailableView {
                    if !query.isEmpty { Text("没有匹配的历史记录") }
                    else if showClosed { Text("没有最近关闭的标签页") }
                    else { Text("暂无浏览记录") }
                }
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: Space.xxs) {
                        ForEach(groups) { day in
                            Section {
                                ForEach(day.visits) { site in
                                    BrowserVisitRow(live: live, site: site, openSession: openSession, restore: showClosed, didOpen: back)
                                }
                            } header: {
                                Text(day.id, format: .dateTime.year().month().day())
                                    .font(RiffetFont.barTitle)
                                    .padding(.horizontal, Space.sm)
                                    .padding(.top, Space.md)
                                    .padding(.bottom, Space.xs)
                            }
                        }
                    }
                }.id(query)
            }
        }
        .foregroundStyle(palette.fg)
        .frame(maxWidth: SheetWidth.content.points)
        .padding(Space.md)
        .confirmSheet("清空浏览历史？", isPresented: $confirmClear,
                      message: Text("这台服务器上所有会话的浏览历史和最近关闭记录都将删除，无法恢复。"),
                      action: SheetAction("清空", kind: .danger) { live.command("clearHistory") })
        .onExitCommand { if query.isEmpty { back() } else { query = "" } }
    }
}

struct BrowserVisitRow: View {
    let live: BrowserLive
    let site: BrowserVisit
    var openSession: ((String) -> Void)?
    var restore = false
    var didOpen: (() -> Void)?
    var hostWidth: CGFloat?
    @Environment(\.palette) private var palette

    var body: some View {
        let host = browserTabHost(site.url)
        HStack(spacing: Space.xs) {
            Button {
                if restore { live.restore(site.url) } else { live.navigate(site.url) }
                didOpen?()
            } label: {
                HStack(spacing: Space.sm) {
                    BrowserSiteIcon(url: site.url, icon: site.icon)
                    VStack(alignment: .leading, spacing: Space.xxs) {
                        Text(verbatim: site.title.isEmpty ? host : site.title).font(RiffetFont.label)
                        if openSession != nil {
                            Text(verbatim: site.url)
                                .foregroundStyle(palette.fg3)
                                .font(RiffetFont.caption)
                                .truncationMode(.middle)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if let hostWidth {
                        Text(verbatim: host).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                            .frame(width: hostWidth, alignment: .leading)
                    }
                    timestamp.font(RiffetFont.caption).foregroundStyle(palette.fg3).monospacedDigit()
                        .frame(minWidth: 52, alignment: .trailing)
                    if restore {
                        Image(icon: "arrow.counterclockwise").font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                            .accessibilityLabel(Text("恢复"))
                    }
                }
                .padding(.horizontal, Space.sm)
                .frame(minHeight: 44)
            }
            .buttonStyle(HoverRowStyle())
            .tip(Text(verbatim: site.url))
            if let openSession, let id = site.sessionId {
                Button { openSession(id) } label: {
                    HStack(spacing: Space.xs) {
                        Image(icon: "bubble.left")
                        if let title = site.sessionTitle, !title.isEmpty {
                            Text(verbatim: title).frame(maxWidth: 112, alignment: .leading)
                        }
                    }
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg2)
                    .padding(Space.xs)
                }
                .buttonStyle(HoverRowStyle())
                .accessibilityLabel(Text("打开来源会话"))
                .tip(Text(verbatim: site.sessionTitle ?? String(localized: "打开来源会话")))
            }
            if openSession != nil {
                Button { live.forget(site.url) } label: { Image(icon: "xmark").font(RiffetFont.footnote) }
                    .buttonStyle(IconButtonStyle(size: 22))
                    .tip(Text("删除记录"))
                    .accessibilityLabel(Text("删除记录"))
            }
        }
        .lineLimit(1)
        .contextMenu {
            if let openSession, let id = site.sessionId {
                Button("打开来源会话") { openSession(id) }
            }
            Button("删除记录", role: .destructive) { live.forget(site.url) }
        }
    }

    @ViewBuilder private var timestamp: some View {
        if openSession != nil || Calendar.current.isDateInToday(site.date) {
            Text(site.date, format: .dateTime.hour().minute())
        } else {
            Text(site.date, format: .dateTime.month().day())
        }
    }
}
