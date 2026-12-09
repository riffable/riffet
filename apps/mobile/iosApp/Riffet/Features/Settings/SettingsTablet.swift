import SwiftUI
import RiffetKit

/// The iPad settings sheet (mobile.md §9.10): the categories in a column on the left, the chosen one's page on the right.
extension SettingsView {
    var tabletSettings: some View {
        let groups = groups
        let entries = groups.flatMap(\.entries)
        let current = categoryIndex ?? entries.firstIndex(where: { $0.identifier == "agentSettings" }) ?? 0
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return HStack(spacing: 0) {
            GeometryReader { pane in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if needle.isEmpty, let workbench { tabletCover(workbench, reach: categoryBarHeight + pane.safeAreaInsets.top) }
                        ForEach(Array(groups.enumerated()), id: \.offset) { index, group in
                            let start = groups.prefix(index).reduce(0) { $0 + $1.entries.count }
                            let visible = Array(group.entries.enumerated()).filter { $0.element.matches(needle) }
                            if !visible.isEmpty {
                                // No server name over the server's groups: the cover's server line names it.
                                Text(group.title)
                                    .riffetFont(.caption, weight: .medium).foregroundStyle(palette.fg3)
                                    .padding(.horizontal, RiffetMetrics.groupInset)
                                    .padding(.top, RiffetMetrics.groupGap)
                                ForEach(visible, id: \.offset) { offset, entry in
                                    let selected = !openingProfile && current == start + offset
                                    Button {
                                        categoryIndex = start + offset; openingProfile = false
                                        detailScrolled = false
                                    } label: {
                                        HStack(spacing: RiffetMetrics.floatingGap) {
                                            Image(systemName: entry.icon).foregroundStyle(palette.fg2).frame(width: RiffetMetrics.iconSlot)
                                            Text(entry.title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                                            Spacer(minLength: 0)
                                        }
                                        .padding(.horizontal, RiffetMetrics.floatingGap)
                                        .frame(minHeight: RiffetMetrics.hitTarget)
                                        .background(selected ? palette.bgActive : .clear, in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius))
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(RiffetRowPressStyle.rounded)
                                    .accessibilityAddTraits(selected ? .isSelected : [])
                                    .padding(.horizontal, RiffetMetrics.floatingGap)
                                    .id(start + offset)
                                }
                            }
                        }
                    }
                    .padding(.bottom, RiffetMetrics.floatingGap)
                }
                .onScrollGeometryChange(for: Bool.self) { scroll in
                    scroll.contentOffset.y + scroll.contentInsets.top > 0
                } action: { _, scrolled in
                    categoryScrolled = scrolled
                }
                // Its own bar (the sheet has two columns, the system bar spans one stack); iOS 26 gives it the
                // scroll edge effect, as under a navigation bar. At rest the cover runs up behind it.
                .riffetTopBar(material: categoryScrolled) {
                    VStack(spacing: 0) {
                        HStack {
                            tabletTool(String(localized: "关闭", bundle: .riffet), "xmark") { dismiss() }
                            Spacer()
                            tabletTool(String(localized: "搜索设置", bundle: .riffet), "magnifyingglass") {
                                searching.toggle()
                                searchFocused = searching
                                if !searching { query = "" }
                            }
                        }
                        .padding(RiffetMetrics.floatingGap)
                        if searching {
                            // The bar's own inset (8) lines the field up with the rows.
                            RiffetSearchBar(prompt: String(localized: "搜索设置", bundle: .riffet), text: $query, focused: $searchFocused)
                                .padding(.horizontal, RiffetMetrics.groupInset - RiffetMetrics.floatingGap)
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { categoryBarHeight = $0 }
                }
            }
            .frame(width: RiffetMetrics.settingsCategoryWidth)
            .background(palette.groupedRow)
            // The cover opens the profile here, beside the categories, as the server line opens 服务器与设备.
            if openingProfile, let workbench {
                tabletCategory(String(localized: "个人资料", bundle: .riffet)) { AnyView(OwnerProfileView(workbench: workbench)) }
                    .id(-1).riffetTypeBoundary()
            } else if entries.indices.contains(current) {
                tabletCategory(entries[current]).id(current).riffetTypeBoundary()
            }
        }
        .background(palette.bg)
    }

    /// The profile at the column's top, laid out as the phone's cover at the column's size and without its fold; its
    /// paper runs up `reach` behind the bar and the window's top edge.
    private func tabletCover(_ workbench: Workbench, reach: CGFloat) -> some View {
        SettingsCoverIdentity(workbench: workbench, server: coverServer, avatar: RiffetSettingsCover.tabletAvatar, nameSize: RiffetMetrics.settingsCoverTitleSize,
                              openProfile: { openingProfile = true }, openServer: { openServersCategory() })
            .padding(.bottom, RiffetMetrics.pageInset)
            .frame(maxWidth: .infinity)
            .background(alignment: .top) {
                SettingsCoverPaper(reach: reach, solid: RiffetSettingsCover.tabletAvatar / 2, height: RiffetSettingsCover.height / 2)
                    .offset(y: -reach)
            }
    }

    /// 服务器与设备 in the right column, as its row in the list would open it.
    private func openServersCategory() {
        let entries = groups.flatMap(\.entries)
        guard let index = entries.firstIndex(where: { $0.identifier == "connection" }) else { return }
        categoryIndex = index; openingProfile = false
        detailScrolled = false
    }

    private func tabletCategory(_ entry: SettingsEntry) -> some View {
        tabletCategory(entry.title) {
            if case let .link(destination) = entry.kind { return destination() }
            return AnyView(RiffetList {
                Section { row(entry) }
                if let exportError { RiffetNotice.section(.error, exportError) }
            })
        }
    }

    private func tabletCategory(_ title: String, content: () -> AnyView) -> some View {
        NavigationStack {
            content()
            .onScrollGeometryChange(for: Bool.self) { scroll in
                scroll.contentOffset.y + scroll.contentInsets.top > 0
            } action: { _, scrolled in detailScrolled = scrolled }
            .background(palette.bg)
            // Its own bar, like the category column's, so both columns' bars line up.
            .riffetTopBar(material: detailScrolled) {
                Text(title).riffetFont(.barTitle, weight: .medium).foregroundStyle(palette.fg)
                    .lineLimit(1).padding(.horizontal, RiffetMetrics.pageInset)
                    .frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget, alignment: .leading)
                    .padding(.vertical, RiffetMetrics.floatingGap)
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .navigationBar)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func tabletTool(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).foregroundStyle(palette.fg2)
                .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
                .contentShape(Rectangle())
        }.buttonStyle(RiffetDimPressStyle()).accessibilityLabel(title)
    }
}
