import SwiftUI
import RiffetKit

/// One project as the session list's scope offers it, with what its listed sessions add up to.
struct ProjectScopeEntry: Identifiable {
    let project: Project
    let sessions: Int
    let running: Int
    let waiting: Int
    /// Newest conversation activity; nil for a project without sessions.
    let lastActivity: Date?
    var id: String { project.id }

    /// The scope's projects, newest activity first (Android `projectScopeEntries`). [groups] are the list's own
    /// `visibleGroups`: archived and team member sessions are already out and worktree sessions already count for their
    /// project, so a project's figures are what choosing it shows. A project without a listed session is left out
    /// unless it is the current scope.
    static func make(groups: [ProjectGroup], selection: String?) -> [ProjectScopeEntry] {
        groups.filter { !$0.sessions.isEmpty || $0.project.id == selection }.map { group in
            ProjectScopeEntry(
                project: group.project,
                sessions: group.sessions.count,
                running: group.sessions.count { SidebarModelKt.isRunningSession(session: $0) },
                waiting: group.sessions.count { SidebarModelKt.needsYou(session: $0) },
                lastActivity: group.sessions.compactMap { ServerTime.date(SidebarModelKt.activityAt(session: $0)) }.max()
            )
        }
        .sorted { ($0.lastActivity ?? .distantPast) > ($1.lastActivity ?? .distantPast) }
    }

    /// A second line for each project whose name another one shares: the server when that alone tells them apart,
    /// otherwise where it lives (Android `disambiguations`).
    static func disambiguations(_ projects: [Project], serverNames: [String: String]) -> [String: String] {
        var lines: [String: String] = [:]
        for same in Dictionary(grouping: projects, by: \.name).values where same.count > 1 {
            let servers = same.map { serverNames[$0.id] }
            let byServer = !servers.contains(nil) && Set(servers.compactMap { $0 }).count == same.count
            for project in same {
                let path = project.cwd.isEmpty ? nil : directoryHint(project)
                let line = byServer ? serverNames[project.id] : [serverNames[project.id], path].compactMap { $0 }.joined(separator: " · ")
                if let line, !line.isEmpty { lines[project.id] = line }
            }
        }
        return lines
    }
}

/// The session list's 项目 scope (mobile.md §2.5「项目范围」, Android `ProjectScopeSheet`): 全部项目, then 最近 (the five
/// with the latest activity, each with its state now) and 全部 (every project by name, with its session count). Eight
/// projects or fewer are one list by recency without a search field; a query is one list of matches by recency. Rows
/// are values: a folder, one line, the check in place of the figure on the current one. The new-session page and
/// member editing keep `ProjectSheet`, which also browses for a folder.
struct ProjectScopeSheet: View {
    let entries: [ProjectScopeEntry]
    let selection: String?
    var serverNames: [String: String] = [:]
    let onSelect: (Project?) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var query = ""

    /// Up to this many projects the sheet is one list by recency, without a search field or sections.
    static let plainListMax = 8
    /// How many projects 最近 lists.
    static let recentCount = 5

    private var sectioned: Bool { entries.count > Self.plainListMax }
    private var needle: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        let seconds = ProjectScopeEntry.disambiguations(entries.map(\.project), serverNames: serverNames)
        let needle = needle
        let now = Date.now
        NavigationStack {
            List {
                if !needle.isEmpty {
                    ForEach(keyed("match", entries.filter { $0.project.name.localizedCaseInsensitiveContains(needle) })) {
                        row($0.entry, counts: false, second: seconds[$0.entry.id], now: now)
                    }
                } else {
                    allRow
                    divider
                    if !sectioned {
                        ForEach(keyed("plain", entries)) { row($0.entry, counts: false, second: seconds[$0.entry.id], now: now) }
                    } else {
                        label(String(localized: "最近", bundle: .riffet), first: true)
                        ForEach(keyed("recent", Array(entries.filter { $0.lastActivity != nil }.prefix(Self.recentCount)))) {
                            row($0.entry, counts: false, second: seconds[$0.entry.id], now: now)
                        }
                        label(String(localized: "全部", bundle: .riffet), first: false)
                        ForEach(keyed("every", alphabetical)) { row($0.entry, counts: true, second: seconds[$0.entry.id], now: now) }
                    }
                }
            }
            .listStyle(.plain).listRowSpacing(0).scrollContentBackground(.hidden)
            .environment(\.defaultMinListRowHeight, 0)
            .overlay { if !needle.isEmpty && !entries.contains(where: { $0.project.name.localizedCaseInsensitiveContains(needle) }) { ContentUnavailableView.search(text: needle) } }
            .navigationTitle(String(localized: "项目", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
            .modifier(ScopeSearch(enabled: sectioned, text: $query))
        }
        // A searchable list keeps its full height, so filtering does not shrink the sheet under the finger.
        .presentationDetents(sectioned || dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
    }

    private var alphabetical: [ProjectScopeEntry] {
        entries.sorted {
            let order = $0.project.name.localizedCaseInsensitiveCompare($1.project.name)
            return order == .orderedSame ? $0.project.name < $1.project.name : order == .orderedAscending
        }
    }

    private var allRow: some View {
        let title = String(localized: "全部项目", bundle: .riffet)
        return choice(selected: selection == nil, label: title) {
            HStack(spacing: RiffetMetrics.groupGap) {
                ProjectRowIcon(symbol: "rectangle.stack")
                Text(title).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg).lineLimit(1)
            }
        } trailing: { EmptyView() } action: { pick(nil) }
            .accessibilityIdentifier("projectScope.all")
    }

    /// Sets 全部项目 apart from the projects.
    private var divider: some View {
        Rectangle().fill(palette.lineSoft).frame(height: 1 / displayScale)
            .padding(.horizontal, RiffetMetrics.pageInset).padding(.vertical, RiffetMetrics.terminalInset)
            .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
            .accessibilityHidden(true)
    }

    /// 最近 / 全部, the session list's group title (13/500 in the text colour) on the rows' text line.
    private func label(_ title: String, first: Bool) -> some View {
        Text(title).riffetFont(.caption, weight: .medium).foregroundStyle(palette.fg)
            .padding(.horizontal, RiffetMetrics.pageInset)
            .padding(.top, first ? RiffetMetrics.floatingGap : RiffetMetrics.groupGap + RiffetMetrics.floatingGap)
            .padding(.bottom, RiffetMetrics.terminalInset)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
            .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
    }

    /// A project can be in 最近 and 全部 at once: each row is keyed by its section too.
    private struct Keyed: Identifiable { let id: String; let entry: ProjectScopeEntry }
    private func keyed(_ section: String, _ entries: [ProjectScopeEntry]) -> [Keyed] { entries.map { Keyed(id: section + ":" + $0.id, entry: $0) } }

    private func row(_ entry: ProjectScopeEntry, counts: Bool, second: String?, now: Date) -> some View {
        let state = counts ? nil : scopeState(entry, now: now)
        let value = counts ? (entry.sessions > 0 ? "\(entry.sessions)" : nil) : state?.word
        return choice(selected: entry.id == selection, label: entry.project.name, value: value) {
            HStack(spacing: RiffetMetrics.groupGap) {
                ProjectRowIcon(symbol: "folder")
                VStack(alignment: .leading, spacing: 2) {
                    name(entry.project.name).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg).lineLimit(1)
                    if let second {
                        Text(second).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1).truncationMode(.head)
                    }
                }
            }
            // A second line takes a two-line row's height, so the pair of same-named rows does not run together.
            .padding(.vertical, second == nil ? 0 : RiffetMetrics.terminalInset)
        } trailing: {
            if let value {
                Text(value).riffetFont(.caption, weight: state?.tone == nil ? nil : .medium)
                    .foregroundStyle(state?.tone ?? palette.fg3).monospacedDigit().lineLimit(1)
            }
        } action: { pick(entry.project) }
            .accessibilityIdentifier("projectChoice.\(entry.id)")
    }

    /// The name with the part a search matched set in 500, without colour.
    private func name(_ name: String) -> Text {
        let needle = needle
        guard !needle.isEmpty, let range = name.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) else { return Text(verbatim: name) }
        return Text(verbatim: String(name[..<range.lowerBound]))
            + Text(verbatim: String(name[range])).fontWeight(.medium)
            + Text(verbatim: String(name[range.upperBound...]))
    }

    /// What a project is doing now: waiting on you (the one coloured state), running, else when it last moved.
    private func scopeState(_ entry: ProjectScopeEntry, now: Date) -> (word: String, tone: Color?)? {
        if entry.waiting > 0 { return (String(localized: "等待你", bundle: .riffet), palette.warning) }
        if entry.running > 0 { return (String(localized: "\(entry.running) 个运行中", bundle: .riffet), nil) }
        if let last = entry.lastActivity { return (relativeTimeLabel(last, now: now), nil) }
        return nil
    }

    /// A value row: the current one ends in the check instead of its figure.
    private func choice<Label: View, Trailing: View>(selected: Bool, label: String, value: String? = nil,
                                                    @ViewBuilder _ content: () -> Label, @ViewBuilder trailing: () -> Trailing,
                                                    action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: RiffetMetrics.groupGap) {
                content()
                Spacer(minLength: RiffetMetrics.floatingGap)
                if selected {
                    Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent)
                } else {
                    trailing()
                }
            }
            .padding(.horizontal, RiffetMetrics.floatingGap)
            .frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget, alignment: .leading)
        }
        .buttonStyle(RiffetRowPressStyle.rounded)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityValue(value ?? "")
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
        .listRowInsets(EdgeInsets(top: 0, leading: RiffetMetrics.floatingGap, bottom: 0, trailing: RiffetMetrics.floatingGap))
        .listRowSeparator(.hidden).listRowBackground(Color.clear)
    }

    private func pick(_ project: Project?) { onSelect(project); dismiss() }
}

private struct ScopeSearch: ViewModifier {
    let enabled: Bool
    @Binding var text: String
    func body(content: Content) -> some View {
        if enabled {
            content.searchable(text: $text, placement: .navigationBarDrawer(displayMode: .always), prompt: String(localized: "搜索项目", bundle: .riffet))
        } else { content }
    }
}

/// A project picker's leading mark: a bare symbol in the row-icon column, so every row's text starts on one line
/// (`ProjectScopeSheet` and `ProjectSheet`).
struct ProjectRowIcon: View {
    let symbol: String
    @Environment(\.palette) private var palette
    var body: some View {
        Image(systemName: symbol).riffetFont(.body).foregroundStyle(palette.fg2)
            .frame(width: RiffetMetrics.iconSlot).accessibilityHidden(true)
    }
}
