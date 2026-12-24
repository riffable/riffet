import SwiftUI
import RiffetKit

/// Session facts and activity. The adjacent panel button owns tab navigation.
struct SessionInfoButton: View {
    let workbench: Workbench
    let session: Session
    var size: CGFloat = 28
    @State private var open = false

    var body: some View {
        Button { open.toggle() } label: {
            Image(icon: "info.circle").font(.riffet(size: S(13)))
                .overlay(alignment: .topTrailing) {
                    if working { RunningDot().offset(x: 3, y: -2) }
                }
        }
        .buttonStyle(IconButtonStyle(size: size, active: open))
        .tip("会话信息")
        .accessibilityLabel("会话信息")
        .stylePopover(isPresented: $open, arrowEdge: .bottom) {
            SessionInfoView(workbench: workbench, session: workbench.selected ?? session) { open = false }
        }
        .onChange(of: session.id) { open = false }
        .onChange(of: workbench.sessionInfoRequests) { open = true }
    }

    private var working: Bool {
        workbench.subagentEntries.contains { $0.state == .running } || !workbench.dock.tasks.isEmpty || workbench.jobs.contains { $0.status == .running }
    }
}

/// The dot is ink, not the accent: it marks work in this conversation, which is content.
private struct RunningDot: View {
    @Environment(\.palette) private var palette

    var body: some View {
        Circle().fill(palette.fg2).frame(width: 5, height: 5)
            .overlay(Circle().strokeBorder(palette.bg, lineWidth: 1).padding(-1))
    }
}

private struct SessionInfoView: View {
    let workbench: Workbench
    let session: Session
    let close: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.popupAvailableSize) private var available

    private var quickChat: Bool { session.agentID == AgentDirectory.quickChat }
    private var project: Project? { quickChat ? nil : workbench.project(session.projectId) }
    private var assistant: Bool { workbench.isAssistantSession(session) }
    private var member: AgentMember? { workbench.foregroundMember(session) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                facts
                if let task = workbench.task(for: workbench.listedSession(session.id) ?? session) {
                    PanelRule()
                    taskRow(task)
                }
                if let member {
                    MemberRunsSection(workbench: workbench, member: member, onOpen: close)
                        .id(member.id)
                }
                DiscussionRows(workbench: workbench, session: session, close: close)
                SessionMarksSection(workbench: workbench, session: session, close: close)
                SessionWorkActions(workbench: workbench, onOpen: close)
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        // Reserve space inside the rounded surface even when the list scrolls to the last row.
        .padding(.vertical, Space.xs)
        .frame(width: 320)
        .frame(maxHeight: min(560, available.height), alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
    }

    // MARK: Facts

    private var facts: some View {
        let branch = project.flatMap { assistant ? nil : GitStatusModel.model(for: $0.id).status?.branch }.flatMap { $0.isEmpty ? nil : $0 }
        let catalog = workbench.catalogs.cached(for: session)
        let model = (session.model ?? "").isEmpty ? nil : modelSelectionSummary(catalog: catalog?.models ?? [], selection: session.model)
        let approval = quickChat ? nil : (workbench.status?.approval ?? session.approval).flatMap { $0.isEmpty ? nil : $0 }
        return Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: Space.md, verticalSpacing: 6) {
            if let badge = workbench.serverBadge(session.id) {
                GridRow {
                    label("服务器")
                    Text(badge.label).font(RiffetFont.caption).foregroundStyle(badge.offline ? palette.warning : palette.fg)
                }
            }
            if let model {
                GridRow {
                    label("模型")
                    Text(model).font(.riffet(size: S(12), design: .monospaced)).foregroundStyle(palette.fg)
                }
            }
            if let approval {
                GridRow {
                    label("权限")
                    Text(catalog?.capabilities.permissions.first { $0.id == approval }?.label ?? approval)
                        .font(.riffet(size: S(12.5))).foregroundStyle(palette.fg)
                }
            }
            if let project {
                GridRow {
                    label("目录")
                    CopyValue(value: project.cwd, label: String(localized: "目录")) {
                        Text(project.isTaskWorkspace ? String(localized: "未关联项目") : project.name).foregroundStyle(palette.fg)
                            + Text("  " + (workbench.isOnThisMac(project.id) ? (project.cwd as NSString).abbreviatingWithTildeInPath : project.cwd)).foregroundStyle(palette.fg3)
                    }
                }
            }
            if let branch {
                GridRow {
                    label("分支")
                    CopyValue(value: branch, label: String(localized: "分支")) {
                        Text(branch).font(.riffet(size: S(12), design: .monospaced)).foregroundStyle(palette.fg)
                    }
                }
            }
            if let created = ServerTime.date(session.createdAt) {
                GridRow {
                    label("创建")
                    Text(created.formatted(date: .abbreviated, time: .shortened))
                        .font(.riffet(size: S(12.5)))
                        .foregroundStyle(palette.fg)
                        .monospacedDigit()
                }
            }
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm)
    }

    private func label(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.riffet(size: S(12))).foregroundStyle(palette.fg3).gridColumnAlignment(.leading)
    }

    @ViewBuilder private func taskRow(_ task: WorkItemSummary) -> some View {
        let title = String(localized: "任务 #\(task.number)")
        let status = WorkItemStatusIcon.label(task.status)
        if WebHandoff.isAvailable(workbench) {
            PlaceRow(symbol: "checklist", title: title, external: true) {
                Text(status).font(RiffetFont.caption).foregroundStyle(palette.fg3)
            } action: {
                close()
                WebHandoff.open(.task(id: task.id), for: session, in: workbench)
            }
            .padding(Space.xs)
        } else {
            HStack(spacing: Space.sm) {
                WorkItemStatusIcon(status: task.status)
                Text(title)
                Spacer()
                Text(status).font(RiffetFont.caption).foregroundStyle(palette.fg3)
            }
            .font(RiffetFont.label)
            .padding(.horizontal, Space.md)
            .padding(.vertical, Space.sm)
        }
    }
}

/// A value that copies itself on click; the icon shows on hover, then confirms.
private struct CopyValue<Content: View>: View {
    let value: String
    let label: String
    @ViewBuilder let content: Content
    @Environment(\.palette) private var palette
    @State private var hovering = false
    @State private var copied = false

    var body: some View {
        Button {
            copyToPasteboard(value)
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { copied = false }
        } label: {
            HStack(spacing: 6) {
                content
                    .font(.riffet(size: S(12.5)))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
                Image(icon: copied ? "checkmark" : "doc.on.doc")
                    .font(.riffet(size: S(10.5)))
                    .foregroundStyle(palette.fg3)
                    .opacity(copied || hovering ? 1 : 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .tip("复制\(label)")
    }
}

/// One place row: icon, name, a hint, and a chevron saying it leads somewhere.
private struct PlaceRow<Hint: View>: View {
    let symbol: String
    let title: String
    var external = false
    @ViewBuilder let hint: Hint
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Image(icon: symbol).font(RiffetFont.label).foregroundStyle(palette.fg3).frame(width: 18)
                Text(title).font(RiffetFont.label).foregroundStyle(palette.fg).lineLimit(1)
                Spacer(minLength: Space.sm)
                hint
                Image(icon: external ? "arrow.up.right" : "chevron.right").font(RiffetFont.footnote).foregroundStyle(palette.fg4)
            }
            .padding(.horizontal, Space.sm)
            .frame(height: Space.xxl)
            .contentShape(Rectangle())
        }
        .buttonStyle(HoverRowStyle())
    }
}

/// A group of 会话信息 under a hairline: a quiet title with its count, then its rows.
struct InfoSection<Content: View>: View {
    let title: String
    let meta: String?
    let hint: String?
    @ViewBuilder let content: Content
    @Environment(\.palette) private var palette

    init(title: String, meta: String?, hint: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.meta = meta
        self.hint = hint
        self.content = content()
    }

    init(title: String, count: Int, hint: String? = nil, @ViewBuilder content: () -> Content) {
        self.init(title: title, meta: "\(count)", hint: hint, content: content)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            PanelRule()
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: Space.xs) {
                    Text(title)
                    if let hint {
                        Image(icon: "info.circle")
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg4)
                            .tip(hint)
                            .accessibilityLabel(hint)
                    }
                    Spacer(minLength: 0)
                    if let meta { Text(meta).monospacedDigit().foregroundStyle(palette.fg4) }
                }
                .font(.riffet(size: S(12)))
                .foregroundStyle(palette.fg3)
                .padding(.horizontal, Space.sm)
                .frame(height: 26)
                content
            }
            .padding(Space.xs)
        }
    }
}

/// Side chats are in the merged list but deliberately absent from normal sidebar groups.
private struct DiscussionRows: View {
    let workbench: Workbench
    let session: Session
    let close: () -> Void
    @State private var expanded = false

    var body: some View {
        let threads = workbench.list.sessions.filter {
            $0.origin?.kind == "discussion" && $0.origin?.sessionId == session.id
                && workbench.serverOf($0.id) == workbench.serverOf(session.id)
        }.sorted { activityAt(session: $0) > activityAt(session: $1) }
        if !threads.isEmpty {
            InfoSection(title: String(localized: "侧边聊天"), count: threads.count) {
                ForEach(expanded ? threads : Array(threads.prefix(3)), id: \.id) { thread in
                    PlaceRow(symbol: "bubble.left", title: thread.origin?.discussion?.quote.exact ?? thread.shownTitle) {
                        EmptyView()
                    } action: {
                        close()
                        workbench.openCall(sessionId: thread.id)
                    }
                }
                if !expanded, threads.count > 3 {
                    Button("其余 \(threads.count - 3) 个") { expanded = true }.buttonStyle(ChipButtonStyle())
                }
            }
        }
    }
}

/// 本会话收藏: this conversation's saved replies, newest first; a row opens it in the transcript.
private struct SessionMarksSection: View {
    let workbench: Workbench
    let session: Session
    let close: () -> Void
    @Environment(\.palette) private var palette
    @State private var expanded = false

    var body: some View {
        let marks = MarksStore.shared.marks(for: session.id)
        if !marks.isEmpty {
            InfoSection(title: String(localized: "本会话收藏"), count: marks.count) {
                ForEach(expanded ? marks : Array(marks.prefix(3))) { mark in
                    SessionMarkRow(mark: mark) {
                        close()
                        workbench.openMark(mark, file: mark.kind == "file")
                    }
                }
                if !expanded, marks.count > 3 {
                    Button { expanded = true } label: {
                        HStack {
                            Text("其余 \(marks.count - 3) 个").font(.riffet(size: S(13))).foregroundStyle(palette.fg3)
                            Spacer(minLength: 0)
                            Image(icon: "chevron.down").font(.riffet(size: S(9), weight: .semibold)).foregroundStyle(palette.fg4)
                        }
                        .padding(.horizontal, Space.sm)
                        .frame(height: 28)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(HoverRowStyle(radius: 8))
                }
            }
        }
    }
}

private struct SessionMarkRow: View {
    let mark: Mark
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let text = (mark.quote?.exact ?? mark.asset?.path ?? mark.asset?.name ?? mark.snapshot.text)
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Group {
                    if mark.isSpan {
                        Circle().fill(Color(nsColor: mark.markColor.nsColor)).frame(width: 8, height: 8)
                    } else {
                        Image(icon: mark.kind == "image" ? "photo" : mark.kind == "file" ? "doc.text" : "bookmark")
                            .font(.riffet(size: S(12))).foregroundStyle(palette.fg3)
                    }
                }
                .frame(width: 18)
                Text(text).font(.riffet(size: S(13))).foregroundStyle(palette.fg).lineLimit(1)
                Spacer(minLength: Space.sm)
                if let created = ServerTime.date(mark.createdAt) {
                    Text(MarksModel.relative.localizedString(for: created, relativeTo: Date()))
                        .font(.riffet(size: S(11.5))).foregroundStyle(palette.fg4).monospacedDigit()
                }
            }
            .padding(.horizontal, Space.sm)
            .frame(height: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(HoverRowStyle(radius: 8))
    }
}
