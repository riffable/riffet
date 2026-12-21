import SwiftUI
import RiffetKit

/// One top-level directory entry in the new-session picker: a root project (with its active
/// worktrees folded underneath) or an orphan worktree whose origin project is missing/archived.
struct DirectoryProjectGroup: Identifiable {
    let project: Project
    var worktrees: [Project]
    var id: String { project.id }
}

/// Groups active worktrees under their root project for directory pickers so worktrees do not flood
/// the top-level list (`groupDirectoryProjects` in `apps/web/src/lib/project-family.ts`).
/// Caller order (recent use) is preserved: a root project floats to the earliest position held by
/// itself or any of its worktrees, and orphan worktrees remain top-level.
func groupDirectoryProjects(
    _ projects: [Project],
    objectServers: [String: String] = [:]
) -> [DirectoryProjectGroup] {
    groupDirectoryProjects(projects) { objectServers[$0] ?? "" }
}

func groupDirectoryProjects(
    _ projects: [Project],
    serverOf: (String) -> String
) -> [DirectoryProjectGroup] {
    let active = projects.filter { $0.archivedAt == nil }
    let byId = Dictionary(active.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

    func rootOf(_ project: Project) -> Project {
        var current = project
        var visited: Set<String> = [current.id]
        let server = serverOf(project.id)
        while let originId = current.worktree?.originProjectId,
              let parent = byId[originId],
              serverOf(parent.id) == server,
              visited.insert(parent.id).inserted {
            current = parent
        }
        return current
    }

    var order: [String] = []
    var groups: [String: DirectoryProjectGroup] = [:]
    for project in active {
        let root = rootOf(project)
        if groups[root.id] == nil {
            order.append(root.id)
            groups[root.id] = DirectoryProjectGroup(project: root, worktrees: [])
        }
        if project.id != root.id {
            groups[root.id]?.worktrees.append(project)
        }
    }
    return order.compactMap { groups[$0] }
}

/// Where the conversation runs: projects with folded worktrees in recent-use order, a fresh
/// isolated checkout, or any other directory (`DirectoryMenu.tsx`).
struct DirectoryChoices {
    let projects: [Project]
    let serverOf: (String) -> String
    let selected: Project?
    let allowsProjectless: Bool
    let allowsWorktree: Bool
    let isolating: Bool
    /// Favorite folders that are not projects yet, most recently used first.
    let favorites: [FolderFavorite]
    let select: (String?) -> Void
    let isolate: () -> Void
    let chooseOther: () -> Void
    let openFavorite: (String) -> Void
}

/// The directory chip above the new-session composer; opens an anchored surface whose project rows
/// fold their worktrees inline instead of flooding the top-level list.
struct DirectoryMenu: View {
    let choices: DirectoryChoices
    @State private var open = false

    var body: some View {
        let selected = choices.selected
        Button { open.toggle() } label: {
            ChipLabel(
                text: selected.map { $0.worktree?.branch ?? $0.name }
                    ?? (choices.allowsProjectless ? String(localized: "未关联项目") : String(localized: "选择项目")),
                symbol: selected?.worktree == nil ? "folder" : "arrow.triangle.branch"
            )
        }
        .buttonStyle(ChipButtonStyle(active: open))
        .fixedSize()
        .tip(selected?.cwd ?? String(localized: "选择项目"))
        .stylePopover(isPresented: $open, arrowEdge: .bottom) {
            DirectoryMenuPanel(choices: choices, dismiss: { open = false })
        }
    }
}

private struct DirectoryMenuPanel: View {
    private static let worktreePreviewLimit = 5

    let choices: DirectoryChoices
    let dismiss: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.popupAvailableSize) private var availableSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expandedIds: Set<String> = []
    @State private var showAllIds: Set<String> = []
    @State private var initializedSelection = false

    private var groups: [DirectoryProjectGroup] {
        groupDirectoryProjects(choices.projects, serverOf: choices.serverOf)
    }

    private var selectedId: String? { choices.selected?.id }

    var body: some View {
        let groups = self.groups
        let panelWidth = min(384, availableSize.width)
        let maxHeight = min(440, max(180, availableSize.height - Space.xxl))

        ScrollView {
            VStack(alignment: .leading, spacing: Space.xxs) {
                if choices.allowsProjectless {
                    actionRow(
                        title: String(localized: "不选择项目"),
                        symbol: "folder",
                        selected: selectedId == nil
                    ) {
                        dismiss()
                        choices.select(nil)
                    }
                    sectionRule
                }

                if choices.allowsWorktree, choices.selected != nil {
                    actionRow(
                        title: choices.isolating ? String(localized: "正在创建 Worktree…") : String(localized: "新建 Worktree"),
                        symbol: "arrow.triangle.branch",
                        disabled: choices.isolating
                    ) {
                        dismiss()
                        choices.isolate()
                    }
                }

                actionRow(
                    title: String(localized: "选择其他目录…"),
                    symbol: "folder.badge.plus"
                ) {
                    dismiss()
                    choices.chooseOther()
                }

                sectionRule

                sectionHeader(String(localized: "在哪个目录新建？"))

                if groups.isEmpty {
                    Text("还没有目录")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                        .padding(.horizontal, Space.sm)
                        .padding(.vertical, Space.xs)
                } else {
                    ForEach(groups) { group in
                        groupSection(group)
                    }
                }

                if !choices.favorites.isEmpty {
                    sectionRule
                    sectionHeader(String(localized: "收藏的目录"))
                    ForEach(choices.favorites, id: \.id) { favorite in
                        favoriteRow(favorite)
                    }
                }
            }
            .padding(Space.xs)
        }
        .scrollIndicators(.automatic)
        .frame(width: panelWidth)
        .frame(maxHeight: maxHeight)
        .fixedSize(horizontal: false, vertical: true)
        .onAppear {
            guard !initializedSelection else { return }
            initializedSelection = true
            seedExpandedState(groups: groups)
        }
    }

    private var sectionRule: some View {
        PanelRule()
            .padding(.vertical, Space.xs)
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
            .foregroundStyle(palette.fg3)
            .padding(.horizontal, Space.sm)
            .padding(.top, Space.xs)
            .padding(.bottom, Space.xxs)
    }

    private func actionRow(
        title: String,
        symbol: String,
        selected: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Image(icon: symbol)
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg3)
                    .frame(width: Space.lg)
                Text(title)
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                Spacer(minLength: Space.sm)
                checkmarkSlot(visible: selected)
            }
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: Space.xxl)
        }
        .buttonStyle(HoverRowStyle(radius: Radius.control))
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }

    @ViewBuilder
    private func groupSection(_ group: DirectoryProjectGroup) -> some View {
        let project = group.project
        let worktrees = group.worktrees
        let hasWorktrees = !worktrees.isEmpty
        let expanded = hasWorktrees && expandedIds.contains(project.id)
        let hasSelectedWorktree = hasWorktrees && worktrees.contains { $0.id == selectedId }
        let showingAll = showAllIds.contains(project.id)
        let visibleWorktrees = showingAll ? worktrees : Array(worktrees.prefix(Self.worktreePreviewLimit))
        let remaining = worktrees.count - visibleWorktrees.count

        VStack(alignment: .leading, spacing: Space.xxs) {
            DirectoryProjectRow(
                project: project,
                selected: project.id == selectedId,
                worktreeCount: worktrees.count,
                expanded: expanded,
                hasSelectedWorktree: hasSelectedWorktree,
                select: {
                    dismiss()
                    choices.select(project.id)
                },
                toggleWorktrees: {
                    withAnimation(reduceMotion ? nil : Motion.fast) {
                        if expandedIds.contains(project.id) {
                            expandedIds.remove(project.id)
                        } else {
                            expandedIds.insert(project.id)
                        }
                    }
                }
            )

            if expanded {
                HStack(alignment: .top, spacing: Space.xs) {
                    Rectangle()
                        .fill(palette.line)
                        .frame(width: 1)
                        .padding(.vertical, Space.xxs)
                    VStack(alignment: .leading, spacing: Space.xxs) {
                        ForEach(visibleWorktrees, id: \.id) { wt in
                            worktreeRow(wt)
                        }
                        if remaining > 0 {
                            Button {
                                withAnimation(reduceMotion ? nil : Motion.fast) {
                                    _ = showAllIds.insert(project.id)
                                }
                            } label: {
                                Text("展开其余 \(remaining) 个")
                                    .font(RiffetFont.caption)
                                    .foregroundStyle(palette.fg3)
                                    .padding(.horizontal, Space.sm)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .frame(height: Space.xl + Space.xs)
                            }
                            .buttonStyle(HoverRowStyle(radius: Radius.control))
                        }
                    }
                }
                .padding(.leading, Space.md + Space.xs)
                .padding(.vertical, Space.xxs)
            }
        }
    }

    private func worktreeRow(_ wt: Project) -> some View {
        let branch = wt.worktree?.branch ?? wt.name
        let selected = wt.id == selectedId
        return Button {
            dismiss()
            choices.select(wt.id)
        } label: {
            HStack(spacing: Space.sm) {
                Image(icon: "arrow.triangle.branch")
                    .font(RiffetFont.footnote)
                    .foregroundStyle(selected ? palette.fg2 : palette.fg4)
                    .frame(width: Space.md)
                Text(verbatim: branch)
                    .font(RiffetFont.mono(RiffetTextSize.xs.size))
                    .fontWeight(selected ? .medium : .regular)
                    .foregroundStyle(selected ? palette.fg : palette.fg2)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: Space.sm)
                checkmarkSlot(visible: selected)
            }
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: Space.xl + Space.xs)
        }
        .buttonStyle(HoverRowStyle(radius: Radius.control))
        .tip("\(branch)\n\(wt.cwd)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func favoriteRow(_ favorite: FolderFavorite) -> some View {
        Button {
            dismiss()
            choices.openFavorite(favorite.path)
        } label: {
            HStack(spacing: Space.sm) {
                Image(icon: "star")
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg3)
                    .frame(width: Space.lg)
                Text(verbatim: favoriteName(favorite))
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg)
                    .lineLimit(1)
                Spacer(minLength: Space.sm)
                Text(verbatim: abbreviateHome(favorite.path))
                    .font(RiffetFont.mono(RiffetTextSize.x2xs.size))
                    .foregroundStyle(palette.fg4)
                    .lineLimit(1)
                    .truncationMode(.head)
                    .frame(maxWidth: 136, alignment: .trailing)
                checkmarkSlot(visible: false)
            }
            .padding(.horizontal, Space.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: Space.xxl)
        }
        .buttonStyle(HoverRowStyle(radius: Radius.control))
        .tip(favorite.path)
    }

    private func checkmarkSlot(visible: Bool) -> some View {
        Image(icon: "checkmark")
            .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
            .foregroundStyle(palette.fg2)
            .opacity(visible ? 1 : 0)
            .frame(width: Space.md + Space.xxs)
    }

    private func seedExpandedState(groups: [DirectoryProjectGroup]) {
        guard let selectedId else { return }
        for group in groups {
            if let index = group.worktrees.firstIndex(where: { $0.id == selectedId }) {
                expandedIds.insert(group.project.id)
                if index >= Self.worktreePreviewLimit {
                    showAllIds.insert(group.project.id)
                }
            }
        }
    }
}

private struct DirectoryProjectRow: View {
    let project: Project
    let selected: Bool
    let worktreeCount: Int
    let expanded: Bool
    let hasSelectedWorktree: Bool
    let select: () -> Void
    let toggleWorktrees: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var rowHovering = false
    @State private var badgeHovering = false

    private var displayName: String { project.worktree?.branch ?? project.name }

    private var badgeFill: Color {
        if badgeHovering { return palette.bgActive }
        if hasSelectedWorktree && !expanded { return palette.bgActive }
        if expanded { return palette.bgHover }
        return .clear
    }

    private var badgeInk: Color {
        (badgeHovering || expanded || hasSelectedWorktree) ? palette.fg : palette.fg3
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
        HStack(spacing: Space.xs) {
            Button(action: select) {
                HStack(spacing: Space.sm) {
                    Image(icon: project.worktree != nil ? "arrow.triangle.branch" : "folder")
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg3)
                        .frame(width: Space.lg)
                    Text(verbatim: displayName)
                        .font(RiffetFont.label)
                        .foregroundStyle(palette.fg)
                        .lineLimit(1)
                        .layoutPriority(1)
                }
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if worktreeCount > 0 {
                Button(action: toggleWorktrees) {
                    HStack(spacing: Space.xxs) {
                        Image(icon: "arrow.triangle.branch")
                            .font(RiffetFont.footnote)
                        Text(verbatim: "\(worktreeCount)")
                            .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                            .monospacedDigit()
                        Image(icon: "chevron.right")
                            .font(RiffetFont.footnote)
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .animation(reduceMotion ? nil : Motion.fast, value: expanded)
                    }
                    .foregroundStyle(badgeInk)
                    .padding(.horizontal, Space.xs + Space.xxs)
                    .frame(height: Space.lg + Space.xs)
                    .background(badgeFill, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { badgeHovering = $0 }
                .animation(reduceMotion ? nil : Motion.fast, value: badgeHovering)
                .accessibilityLabel(expanded ? String(localized: "收起 \(project.name) 的 Worktree") : String(localized: "展开 \(project.name) 的 Worktree"))
            }

            Button(action: select) {
                HStack(spacing: Space.sm) {
                    Spacer(minLength: Space.xs)
                    Text(verbatim: abbreviateHome(project.cwd))
                        .font(RiffetFont.mono(RiffetTextSize.x2xs.size))
                        .foregroundStyle(palette.fg4)
                        .lineLimit(1)
                        .truncationMode(.head)
                        .frame(maxWidth: 136, alignment: .trailing)
                    Image(icon: "checkmark")
                        .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                        .foregroundStyle(palette.fg2)
                        .opacity(selected ? 1 : 0)
                        .frame(width: Space.md + Space.xxs)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: Space.xxl)
        .background(rowHovering ? palette.bgHover : .clear, in: shape)
        .onHover { rowHovering = $0 }
        .animation(reduceMotion ? nil : Motion.fast, value: rowHovering)
        .tip(project.cwd)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// A path with the home directory written as `~`, enforcing path-separator boundaries and
/// checking both raw and symlink-resolved spellings of `home` (longest first).
func abbreviateHome(_ path: String, home: String = NSHomeDirectory()) -> String {
    guard !home.isEmpty else { return path }
    func stripTrailingSlashes(_ value: String) -> String {
        var result = value
        while result.count > 1 && result.hasSuffix("/") { result.removeLast() }
        return result
    }
    let raw = stripTrailingSlashes(home)
    var candidates: [String] = []
    if !raw.isEmpty && raw != "/" { candidates.append(raw) }
    let resolved = stripTrailingSlashes(URL(fileURLWithPath: raw).resolvingSymlinksInPath().path)
    if !resolved.isEmpty && resolved != "/" && !candidates.contains(resolved) { candidates.append(resolved) }
    candidates.sort { $0.count > $1.count }
    for candidate in candidates {
        if path == candidate { return "~" }
        if path.hasPrefix(candidate + "/") { return "~" + path.dropFirst(candidate.count) }
    }
    return path
}

/// Browses the server's filesystem (`POST /api/browse`) for a remote server, whose folders the
/// system open panel cannot see.
struct DirectoryBrowser: View {
    let workbench: Workbench
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var result: BrowseResult?
    @State private var showHidden = false
    @State private var error: String?
    @State private var favorites = FolderFavoritesModel()

    var body: some View {
        SheetScaffold(
            "选择目录",
            surface: .flush,
            primary: SheetAction("在此新建会话", isEnabled: result != nil) {
                if let path = result?.path { choose(path) }
                dismiss()
            }
        ) {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Button { load(result?.parent) } label: { Image(icon: "chevron.up") }.disabled(result?.parent == nil)
                    Text(displayPath).font(RiffetFont.codeSmall).lineLimit(1).truncationMode(.head)
                    Spacer()
                    if let path = result?.path {
                        let starred = favorites.favorite(at: path) != nil
                        Button { Task { await favorites.toggle(path) } } label: {
                            Image(icon: starred ? "star.fill" : "star").foregroundStyle(starred ? palette.warning : palette.fg3)
                        }
                        .buttonStyle(IconButtonStyle())
                        .tip(starred ? "取消收藏此目录" : "收藏此目录")
                    }
                    Toggle("隐藏目录", isOn: $showHidden).toggleStyle(.riffetCheckbox)
                }
                .padding(.horizontal, Space.lg + Space.xs)
                .padding(.bottom, Space.sm)
                if !favorites.favorites.isEmpty {
                    FolderFavoriteStrip(model: favorites, currentPath: result?.path) { load($0.path) }
                        .padding(.horizontal, Space.lg + Space.xs)
                        .padding(.bottom, Space.sm)
                }
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(entries, id: \.name) { entry in
                            let path = ((result?.path ?? "") as NSString).appendingPathComponent(entry.name)
                            // The listing marks a symlinked favorite by its target; the model knows the rest.
                            let favorite = favorites.favorite(at: path) ?? entry.favoriteId.flatMap { id in favorites.favorites.first { $0.id == id } }
                            HStack(spacing: Space.xs) {
                                Button { load(path) } label: {
                                    Label(entry.name, icon: "folder").frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                Button {
                                    Task { if let favorite { await favorites.remove(favorite) } else { await favorites.add(path) } }
                                } label: {
                                    Image(icon: favorite == nil ? "star" : "star.fill").foregroundStyle(favorite == nil ? palette.fg4 : palette.warning)
                                }
                                .buttonStyle(IconButtonStyle())
                                .tip(favorite == nil ? "收藏" : "取消收藏")
                            }
                            .padding(.horizontal, Space.sm)
                            .padding(.vertical, Space.xxs)
                        }
                    }
                    .padding(.horizontal, Space.lg)
                }
                .frame(height: 300)
                if let error { Text(error).foregroundStyle(palette.danger).font(RiffetFont.caption).padding(Space.sm) }
            }
        }
        .task {
            load(nil)
            await favorites.load(workbench.host.api)
        }
    }

    private var entries: [BrowseEntry] { (result?.entries ?? []).filter { showHidden || !$0.hidden } }

    private var displayPath: String {
        guard let result else { return "" }
        return abbreviateHome(result.path, home: result.home)
    }

    private func load(_ path: String?) {
        Task {
            do {
                result = try await workbench.host.api?.browse(path: path)
                error = nil
            } catch {
                self.error = error.riffetMessage
            }
        }
    }
}
