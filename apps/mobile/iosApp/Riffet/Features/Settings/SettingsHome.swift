import SwiftUI
import RiffetKit

/// The phone's settings home (mobile.md §2.4「设置首页」): the cover, then the groups. No large title and no search field
/// at rest; search is the bar's key, which opens the system search (`.searchable(isPresented:)`).
extension SettingsView {
    var phoneSettings: some View {
        let groups = visibleGroups
        let showsCover = !searching && query.isEmpty
        return RiffetList(backdrop: showsCover && workbench != nil ? AnyView(SettingsPhoneCoverPaper(fold: fold, reach: coverReach)) : nil) {
            if showsCover, let workbench {
                Section {
                    SettingsPhoneCover(workbench: workbench, server: coverServer, fold: fold,
                                       openProfile: { openingProfile = true }, openServer: { openingServers = true })
                        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
            }
            ForEach(groups) { group in
                Section {
                    ForEach(group.entries) { row($0) }
                } header: {
                    // No server name over the server's groups: the cover's server line already names it.
                    RiffetSectionTitle(group.title)
                }
            }
            if let exportError { RiffetNotice.section(.error, exportError) }
        }
        .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { coverReach = $0 }
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, offset in
            fold.offset = offset
        }
        .overlay {
            if groups.isEmpty && !query.isEmpty { ContentUnavailableView.search(text: query) }
        }
        .modifier(SettingsSearch(active: searching, query: $query, prompt: String(localized: "搜索设置", bundle: .riffet)) {
            searching = false
            query = ""
        })
        // The title fades into the bar as the cover folds; `navigationTitle` still names the page for the back button.
        .navigationTitle(String(localized: "设置", bundle: .riffet))
        .toolbarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { SettingsBarTitle(fold: fold, folded: !showsCover || workbench == nil) }
            if let workbench, showsCover {
                ToolbarItem(placement: .topBarTrailing) {
                    SettingsBarAvatar(workbench: workbench, fold: fold) { openingProfile = true }
                }
                .settingsBarBackgroundHidden()
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { searching = true } label: { Image(systemName: "magnifyingglass") }
                    .accessibilityLabel(String(localized: "搜索设置", bundle: .riffet))
                    .accessibilityIdentifier("settingsSearch")
            }
        }
        .toolbar(.hidden, for: .bottomBar)
        .background(TabBarVisibility(hidden: false))
        .navigationDestination(isPresented: $openingProfile) {
            if let workbench { OwnerProfileView(workbench: workbench).background(TabBarVisibility(hidden: pushHidesTabs)) }
        }
        .navigationDestination(isPresented: $openingServers) {
            ConnectionSettingsView(workbench: workbench).background(TabBarVisibility(hidden: pushHidesTabs))
        }
    }
}

/// The system search, attached only while the reader is searching: at rest the page shows no field and pulling down
/// is only the list's bounce (the cover owns the top). Dismissing the search detaches it again.
private struct SettingsSearch: ViewModifier {
    let active: Bool
    @Binding var query: String
    let prompt: String
    let end: () -> Void
    @State private var presented = false

    func body(content: Content) -> some View {
        if active {
            content
                .searchable(text: $query, isPresented: $presented, placement: .navigationBarDrawer(displayMode: .always), prompt: prompt)
                .task { presented = true }
                .onChange(of: presented) { _, shown in if !shown { end() } }
        } else {
            content
        }
    }
}

private extension ToolbarContent {
    /// The folded avatar is a picture on the bar, not a control: no glass capsule around it.
    @ToolbarContentBuilder func settingsBarBackgroundHidden() -> some ToolbarContent {
        if #available(iOS 26.0, *) { sharedBackgroundVisibility(.hidden) } else { self }
    }
}
