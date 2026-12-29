import SwiftUI
import UniformTypeIdentifiers
import RiffetKit

struct BrowserStartPage: View {
    let live: BrowserLive
    let library: BrowserLibrary
    let narrow: Bool
    let showHistory: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        GeometryReader { geometry in
            let short = geometry.size.height < 360
            let width = min(560, max(0, geometry.size.width - (narrow ? Space.lg : Space.xl) * 2))
            ScrollView {
                VStack(alignment: .leading, spacing: short ? Space.sm : narrow ? Space.lg : Space.xl) {
                    BrowserBookmarks(live: live, sites: library.bookmarks, narrow: narrow)
                    if !library.history.isEmpty {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            HStack {
                                Text("最近访问").font(RiffetFont.barTitle)
                                Spacer()
                                Button(action: showHistory) {
                                    HStack(spacing: Space.xxs) {
                                        Text("全部")
                                        Image(icon: "chevron.right").font(RiffetFont.footnote)
                                    }
                                    .font(RiffetFont.caption)
                                    .foregroundStyle(palette.fg3)
                                    .padding(Space.xs)
                                }
                                .buttonStyle(HoverRowStyle())
                                .accessibilityLabel(Text("浏览历史"))
                            }
                            .padding(.horizontal, Space.sm)
                            .padding(.bottom, Space.xs)
                            ForEach(library.history.prefix(Int(BudgetsKt.BROWSER_PLUGIN_BUDGET_RECENT_SITES))) { site in
                                BrowserVisitRow(live: live, site: site, hostWidth: narrow ? nil : width / 4)
                            }
                        }
                    }
                }
                .frame(width: width, alignment: .leading)
                .padding(.vertical, short ? Space.sm : narrow ? Space.lg : Space.xxl)
                .frame(maxWidth: .infinity)
            }
            .foregroundStyle(palette.fg)
        }
    }
}

/// Only a drag from this grid can change its ordering. The pasteboard contains no URL.
private struct BookmarkDrag: Codable, Transferable {
    let source: UUID
    let index: Int
    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: UTType(exportedAs: "io.github.riffable.mac.browser-bookmark"))
            .visibility(.ownProcess)
    }
}

private struct BrowserBookmarks: View {
    let live: BrowserLive
    let sites: [BrowserSite]
    let narrow: Bool
    @State private var editing = false
    @State private var adding = false
    @State private var rename: BrowserSite?
    @State private var dragSource = UUID()
    @State private var dropTarget: String?
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack {
                Text("收藏").font(RiffetFont.barTitle)
                Spacer()
                if !sites.isEmpty {
                    Button { editing.toggle() } label: {
                        Group { if editing { Text("完成") } else { Text("编辑") } }
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                            .padding(Space.xs)
                    }
                    .buttonStyle(HoverRowStyle())
                }
            }
            .padding(.horizontal, Space.sm)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Space.xxs), count: narrow ? 3 : 6), spacing: Space.xs) {
                ForEach(Array(sites.enumerated()), id: \.element.url) { index, site in
                    Button { if editing { rename = site } else { live.navigate(site.url) } } label: {
                        tile(Text(verbatim: site.title.isEmpty ? browserTabHost(site.url) : site.title)) {
                            BrowserSiteIcon(url: site.url, icon: site.icon, large: true)
                        }
                    }
                    .buttonStyle(HoverRowStyle(radius: Radius.card))
                    .overlay(alignment: .topTrailing) {
                        if editing {
                            Button { live.unbookmark(site.url) } label: {
                                Image(icon: "xmark").font(RiffetFont.footnote)
                            }
                            .buttonStyle(IconButtonStyle(size: 20))
                            .tip(Text("移除收藏"))
                            .accessibilityLabel(Text("移除收藏"))
                        }
                    }
                    .tip(Text(verbatim: site.url))
                    .contextMenu {
                        Button("重命名") { rename = site }
                        if index > 0 { Button("向前移动") { live.moveBookmark(site.url, before: sites[index - 1].url) } }
                        if index + 1 < sites.count {
                            Button("向后移动") { live.moveBookmark(site.url, before: sites.dropFirst(index + 2).first?.url) }
                        }
                        Divider()
                        Button("移除收藏", role: .destructive) { live.unbookmark(site.url) }
                    }
                    .draggable(BookmarkDrag(source: dragSource, index: index))
                    .dropDestination(for: BookmarkDrag.self) { items, _ in
                        guard let item = items.first, item.source == dragSource,
                              sites.indices.contains(item.index), item.index != index else { return false }
                        let before = item.index < index ? sites.dropFirst(index + 1).first?.url : site.url
                        live.moveBookmark(sites[item.index].url, before: before)
                        return true
                    } isTargeted: { active in
                        if active { dropTarget = site.url } else if dropTarget == site.url { dropTarget = nil }
                    }
                    .background(dropTarget == site.url ? palette.bgActive : .clear,
                                in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
                }
                Button { adding = true } label: {
                    tile(Text("添加"), adding: true) {
                        Image(icon: "plus").font(RiffetFont.body).foregroundStyle(palette.fg3)
                    }
                }
                .buttonStyle(HoverRowStyle(radius: Radius.card))
                .accessibilityLabel(Text("添加收藏"))
            }
            .onChange(of: sites.map(\.url)) { _, urls in
                dragSource = UUID()
                dropTarget = nil
                if urls.isEmpty { editing = false }
            }
        }
        .sheet(isPresented: $adding) { BrowserBookmarkEditor(live: live) }
        .sheet(item: $rename) { site in BrowserBookmarkEditor(live: live, site: site) }
    }

    private func tile(_ title: Text, adding: Bool = false, @ViewBuilder icon: () -> some View) -> some View {
        let size: CGFloat = narrow ? 42 : 48
        let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
        return VStack(spacing: Space.sm) {
            icon()
                .frame(width: size, height: size)
                .background {
                    if adding {
                        shape.strokeBorder(palette.lineStrong, style: StrokeStyle(lineWidth: 1, dash: [Space.xs]))
                    } else {
                        shape.fill(palette.bgElevated).elevation(.raised)
                            .overlay(shape.strokeBorder(palette.lineSoft))
                    }
                }
            title.font(RiffetFont.caption).lineLimit(1)
        }
        .padding(.vertical, Space.sm)
        .padding(.horizontal, Space.xs)
        .frame(maxWidth: .infinity)
    }
}

private struct BrowserBookmarkEditor: View {
    let live: BrowserLive
    let site: BrowserSite?
    @State private var name: String
    @State private var url = ""
    @Environment(\.dismiss) private var dismiss

    init(live: BrowserLive, site: BrowserSite? = nil) {
        self.live = live
        self.site = site
        _name = State(initialValue: site?.title ?? "")
    }

    var body: some View {
        let address = site?.url ?? url.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        SheetScaffold(site == nil ? Text("添加收藏") : Text("重命名"), width: .confirm, primary: SheetAction(
            "保存", isEnabled: !address.isEmpty && (site == nil || !title.isEmpty)
        ) {
            live.bookmark(address, title: title)
            dismiss()
        }, autoFocus: true) {
            VStack(spacing: Space.md) {
                if site == nil { TextField("地址", text: $url) }
                TextField("名称", text: $name)
            }
            .textFieldStyle(RiffetFieldStyle())
        }
    }
}

struct BrowserSiteIcon: View {
    let url: String
    let icon: String?
    var large = false
    var fallback: String?
    @Environment(\.palette) private var palette
    @State private var image: (source: String, bitmap: CGImage)?

    var body: some View {
        Group {
            if let image, image.source == icon {
                Image(decorative: image.bitmap, scale: 1).resizable().scaledToFit()
            } else if let fallback {
                Image(icon: fallback).font(RiffetFont.caption).foregroundStyle(palette.fg3)
            } else {
                Text(verbatim: browserTabHost(url).prefix(1).uppercased())
                    .font(large ? RiffetFont.dialogTitle : RiffetFont.caption)
                    .foregroundStyle(palette.fg2)
            }
        }
        .frame(width: large ? 24 : 16, height: large ? 24 : 16)
        .accessibilityHidden(true)
        .task(id: icon) {
            image = nil
            let prefix = "data:image/png;base64,"
            let limit = Int(BudgetsKt.BROWSER_PLUGIN_BUDGET_ICON_BYTES)
            guard let icon, icon.hasPrefix(prefix), icon.utf8.count <= prefix.utf8.count + ((limit + 2) / 3) * 4 else { return }
            let decoded = await Task.detached {
                guard let data = Data(base64Encoded: String(icon.dropFirst(prefix.count))), data.count <= limit,
                      let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil as CGImage? }
                return CGImageSourceCreateThumbnailAtIndex(source, 0, [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceThumbnailMaxPixelSize: 48,
                    kCGImageSourceShouldCacheImmediately: true
                ] as CFDictionary)
            }.value
            if !Task.isCancelled, let decoded { image = (icon, decoded) }
        }
    }
}
