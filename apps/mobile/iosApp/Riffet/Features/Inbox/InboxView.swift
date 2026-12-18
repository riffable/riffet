import SwiftUI
import RiffetKit

/// Full-page mobile Inbox pushed from `WorkbenchPanel` (or iPad sidebar):
/// mirrors `SessionMark` (unboxed 28pt AgentGlyph) / `MemberAvatarView` visual weight,
/// divider-free rows with Gmail/Douyin Sender -> Subject -> Preview hierarchy, two filters (`未处理` / `全部`),
/// swipe-to-read/delete on notices, and bottom quick-reply / detail sheets.
struct InboxView: View {
    let workbench: Workbench
    let onOpenSession: (String, Bool) -> Void
    let onOpenApproval: (ServerApproval) -> Void

    @Environment(\.palette) private var palette
    @State private var filter: InboxFilter = .pending
    @State private var query = ""
    @State private var visibleUpdates = Int(InboxStoreKt.INBOX_PAGE_SIZE)
    @State private var activeQuestion: ActiveQuestion?
    @State private var activeNotice: ActiveNotice?

    private struct ActiveQuestion: Identifiable { let question: SessionQuestion; var id: String { question.id } }
    private struct ActiveNotice: Identifiable { let notice: RiffetKit.RiffetNotice; var id: String { notice.id } }

    private var snapshot: InboxSnapshot {
        InboxStoreKt.buildInboxSnapshot(
            list: workbench.list,
            inbox: workbench.inbox.state,
            approvals: workbench.plugins.allApprovals,
            filter: filter,
            query: query,
            nowMillis: Int64(Date().timeIntervalSince1970 * 1000)
        )
    }

    var body: some View {
        let current = snapshot
        let inboxState = workbench.inbox.state
        let showSections = !current.actionItems.isEmpty && !current.updateItems.isEmpty
        let canMarkAllRead = current.unreadNoticeCount > 0 || current.unseenSessionCount > 0

        Group {
            if !inboxState.loaded && inboxState.loading && current.isEmpty {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(palette.bg)
            } else {
                List {
                    Section {
                        chipBar(snapshot: current)
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }

                    if let error = inboxState.error {
                        RiffetNotice.section(.error, error, actionTitle: String(localized: "重试", bundle: .riffet)) {
                            workbench.inbox.clearError()
                            workbench.inbox.refresh()
                        }
                        .listRowSeparator(.hidden)
                    }

                    if current.isEmpty {
                        Section {
                            emptyView(hasHistory: current.hasAllItems)
                                .listRowInsets(EdgeInsets())
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                        }
                    } else {
                        if !current.actionItems.isEmpty {
                            Section {
                                ForEach(current.actionItems, id: \.key) { item in
                                    actionRow(item)
                                        .listRowInsets(EdgeInsets(top: RiffetMetrics.terminalInset, leading: RiffetMetrics.pageInset, bottom: RiffetMetrics.terminalInset, trailing: RiffetMetrics.pageInset))
                                        .listRowBackground(Color.clear)
                                        .listRowSeparator(.hidden)
                                }
                            } header: {
                                if showSections {
                                    RiffetSectionTitle("\(String(localized: "待你处理", bundle: .riffet)) · \(current.actionItems.count)")
                                }
                            }
                        }

                        if !current.updateItems.isEmpty {
                            let shownUpdates = Array(current.updateItems.prefix(visibleUpdates))
                            let hasMore = visibleUpdates < current.updateItems.count
                            Section {
                                ForEach(shownUpdates, id: \.key) { item in
                                    updateRow(item)
                                        .listRowInsets(EdgeInsets(top: RiffetMetrics.terminalInset, leading: RiffetMetrics.pageInset, bottom: RiffetMetrics.terminalInset, trailing: RiffetMetrics.pageInset))
                                        .listRowBackground(Color.clear)
                                        .listRowSeparator(.hidden)
                                        .onAppear {
                                            if hasMore && item.key == shownUpdates.last?.key {
                                                visibleUpdates = min(visibleUpdates + Int(InboxStoreKt.INBOX_PAGE_SIZE), current.updateItems.count)
                                            }
                                        }
                                }
                                if hasMore {
                                    ProgressView()
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, RiffetMetrics.floatingGap)
                                        .listRowBackground(Color.clear)
                                        .listRowSeparator(.hidden)
                                }
                            } header: {
                                if showSections {
                                    RiffetSectionTitle("\(String(localized: "动态", bundle: .riffet)) · \(current.updateItems.count)")
                                }
                            }
                        }
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .background(palette.bg)
                .refreshable {
                    workbench.inbox.refresh()
                    workbench.store.refresh()
                }
            }
        }
        .searchable(text: $query, prompt: String(localized: "搜索收件箱", bundle: .riffet))
        .navigationTitle(String(localized: "收件箱", bundle: .riffet))
        .toolbarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button(String(localized: "全部标为已读", bundle: .riffet), systemImage: "checkmark.circle") {
                        if current.unreadNoticeCount > 0 { workbench.inbox.markAllNoticesRead() }
                        if current.unseenSessionCount > 0 { Task { try? await workbench.store.markAllSeen() } }
                    }
                    .disabled(!canMarkAllRead)
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
            }
        }
        .sheet(item: $activeQuestion) { item in
            InboxQuestionSheet(
                question: item.question,
                busy: workbench.inbox.state.answeringQuestionIds.contains(item.question.id),
                onAnswer: { text in
                    workbench.inbox.answerQuestion(id: item.question.id, text: text)
                    activeQuestion = nil
                },
                onDismissQuestion: {
                    workbench.inbox.dismissQuestion(id: item.question.id)
                    activeQuestion = nil
                },
                onOpenSession: {
                    let targetID = item.question.sessionId
                    activeQuestion = nil
                    onOpenSession(targetID, false)
                }
            )
        }
        .sheet(item: $activeNotice) { item in
            InboxNoticeSheet(
                notice: item.notice,
                onMarkRead: {
                    workbench.inbox.markNoticeRead(id: item.notice.id)
                    activeNotice = nil
                },
                onDelete: {
                    workbench.inbox.deleteNotice(id: item.notice.id)
                    activeNotice = nil
                }
            )
        }
        .task { workbench.inbox.ensureLoaded() }
        .onChange(of: filter) { _, _ in visibleUpdates = Int(InboxStoreKt.INBOX_PAGE_SIZE) }
        .onChange(of: query) { _, _ in visibleUpdates = Int(InboxStoreKt.INBOX_PAGE_SIZE) }
    }

    private func chipLabel(_ title: String, count: Int) -> String {
        count > 0 ? "\(title) \(count)" : title
    }

    private func chipBar(snapshot: InboxSnapshot) -> some View {
        let items: [RiffetChipBar<InboxFilter>.Item] = [
            .init(value: .pending, title: chipLabel(String(localized: "未处理", bundle: .riffet), count: Int(snapshot.pendingCount))),
            .init(value: .all, title: String(localized: "全部", bundle: .riffet)),
        ]
        return RiffetChipBar(items: items, selection: $filter)
            .padding(.vertical, RiffetMetrics.terminalInset)
    }

    private func emptyView(hasHistory: Bool) -> some View {
        let title: String = if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            String(localized: "没有匹配的条目", bundle: .riffet)
        } else if filter == .pending && hasHistory {
            String(localized: "没有未处理条目", bundle: .riffet)
        } else {
            String(localized: "收件箱为空", bundle: .riffet)
        }
        return VStack(spacing: RiffetMetrics.groupGap) {
            Image(systemName: "tray")
                .riffetFont(.barTitle)
                .foregroundStyle(palette.fg3)
            Text(title)
                .riffetFont(.headline)
                .foregroundStyle(palette.fg)
            if query.isEmpty && filter == .pending && hasHistory {
                Button(String(localized: "查看全部", bundle: .riffet)) { filter = .all }
                    .riffetFont(.body)
                    .foregroundStyle(palette.accent)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, RiffetMetrics.hitTarget)
    }

    @ViewBuilder
    private func actionRow(_ item: InboxEntry_) -> some View {
        if let waiting = item as? InboxEntry_WaitingSession {
            let meta = [waiting.entry.sourceLabel.isEmpty ? nil : waiting.entry.sourceLabel,
                        workbench.serverBadge(for: waiting.entry.session.id)?.label].compactMap { $0 }.joined(separator: " · ")
            messageRow(
                primary: waiting.entry.session.shownTitle,
                timestamp: SidebarModelKt.activityAt(session: waiting.entry.session),
                badgeWord: String(localized: "等待你", bundle: .riffet),
                badgeColor: palette.warning,
                secondary: meta,
                preview: nil,
                unread: true,
                showDot: false,
                action: { onOpenSession(waiting.entry.session.id, true) }
            ) {
                sourceMark(member: waiting.entry.member, agent: waiting.entry.session.agent, fallbackSymbol: "bubble.left", fallbackTint: palette.warning)
            }
        } else if let q = item as? InboxEntry_Question {
            let sender = q.sourceLabel.isEmpty ? String(localized: "会话", bundle: .riffet) : q.sourceLabel
            messageRow(
                primary: sender,
                timestamp: q.question.at,
                badgeWord: String(localized: "要你回答", bundle: .riffet),
                badgeColor: palette.accent,
                secondary: q.question.text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\n", with: " "),
                preview: nil,
                unread: true,
                showDot: true,
                action: { activeQuestion = ActiveQuestion(question: q.question) }
            ) {
                sourceMark(member: q.member, agent: q.agent, fallbackSymbol: "questionmark.bubble", fallbackTint: palette.accent)
            }
        } else if let approvalItem = item as? InboxEntry_Approval {
            let approval = approvalItem.entry.approval
            let label = approval.pluginLabel(locale: AppLocalization.shared.language)
            let header = [label.isEmpty ? nil : label, approvalItem.serverName].compactMap { $0 }.joined(separator: " · ")
            let bodySnippet = approval.body.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\n", with: " ")
            messageRow(
                primary: header.isEmpty ? approval.title : header,
                timestamp: approval.createdAt,
                badgeWord: String(localized: "待你确认", bundle: .riffet),
                badgeColor: palette.warning,
                secondary: approval.title,
                preview: bodySnippet.isEmpty ? nil : bodySnippet,
                unread: true,
                showDot: false,
                action: { onOpenApproval(approvalItem.entry) }
            ) {
                sourceMark(member: nil, agent: nil, fallbackSymbol: "checkmark.shield", fallbackTint: palette.warning)
            }
        } else if let review = item as? InboxEntry_ReviewSession {
            let meta = [review.entry.sourceLabel.isEmpty ? nil : review.entry.sourceLabel,
                        workbench.serverBadge(for: review.entry.session.id)?.label].compactMap { $0 }.joined(separator: " · ")
            messageRow(
                primary: review.entry.session.shownTitle,
                timestamp: SidebarModelKt.activityAt(session: review.entry.session),
                badgeWord: String(localized: "待验收", bundle: .riffet),
                badgeColor: palette.accent,
                secondary: meta,
                preview: nil,
                unread: true,
                showDot: false,
                action: { onOpenSession(review.entry.session.id, false) }
            ) {
                sourceMark(member: review.entry.member, agent: review.entry.session.agent, fallbackSymbol: "checkmark.circle", fallbackTint: palette.accent)
            }
        }
    }

    @ViewBuilder
    private func updateRow(_ item: InboxEntry_) -> some View {
        if let noticeItem = item as? InboxEntry_Notice {
            noticeRow(noticeItem)
        } else if let failed = item as? InboxEntry_FailedSession {
            let isInterrupted = failed.entry.session.state == .interrupted
            let meta = [failed.entry.sourceLabel.isEmpty ? nil : failed.entry.sourceLabel,
                        workbench.serverBadge(for: failed.entry.session.id)?.label].compactMap { $0 }.joined(separator: " · ")
            let errLine = failed.entry.session.error?.split(whereSeparator: \.isNewline).first.map { String($0).trimmingCharacters(in: .whitespaces) }
            messageRow(
                primary: failed.entry.session.shownTitle,
                timestamp: SidebarModelKt.activityAt(session: failed.entry.session),
                badgeWord: isInterrupted ? String(localized: "已中断", bundle: .riffet) : String(localized: "失败", bundle: .riffet),
                badgeColor: isInterrupted ? palette.warning : palette.danger,
                secondary: meta,
                preview: errLine?.isEmpty == false ? errLine : nil,
                unread: true,
                showDot: true,
                action: { onOpenSession(failed.entry.session.id, false) }
            ) {
                sourceMark(member: failed.entry.member, agent: failed.entry.session.agent, fallbackSymbol: "exclamationmark.circle", fallbackTint: isInterrupted ? palette.warning : palette.danger)
            }
        } else if let done = item as? InboxEntry_CompletedSession {
            let meta = [done.entry.sourceLabel.isEmpty ? nil : done.entry.sourceLabel,
                        workbench.serverBadge(for: done.entry.session.id)?.label].compactMap { $0 }.joined(separator: " · ")
            messageRow(
                primary: done.entry.session.shownTitle,
                timestamp: SidebarModelKt.activityAt(session: done.entry.session),
                badgeWord: String(localized: "已完成", bundle: .riffet),
                badgeColor: palette.fg3,
                secondary: meta,
                preview: nil,
                unread: true,
                showDot: true,
                action: { onOpenSession(done.entry.session.id, false) }
            ) {
                sourceMark(member: done.entry.member, agent: done.entry.session.agent, fallbackSymbol: "checkmark.circle", fallbackTint: palette.fg2)
            }
        }
    }

    private func noticeRow(_ item: InboxEntry_Notice) -> some View {
        let notice = item.notice
        let unread = notice.readAt == nil
        let who = item.member?.name
            ?? (notice.senderName?.isEmpty == false ? notice.senderName : nil)
            ?? (item.sessionTitle?.isEmpty == false ? item.sessionTitle : nil)
            ?? (notice.source == "wakeup" ? String(localized: "定时提醒", bundle: .riffet) : String(localized: "成员消息", bundle: .riffet))
        let trimmedTitle = notice.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let subject = (!trimmedTitle.isEmpty && trimmedTitle != who) ? trimmedTitle : nil
        let bodySnippet = notice.body.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\n", with: " ")
        let secondary = subject ?? bodySnippet
        let preview = subject != nil && !bodySnippet.isEmpty ? bodySnippet : nil
        let fallbackSymbol: String = if notice.source == "wakeup" {
            "clock"
        } else if notice.source == "terminal" {
            "terminal"
        } else if trimmedTitle.localizedCaseInsensitiveContains("browser") {
            "globe"
        } else {
            "bell"
        }

        return messageRow(
            primary: who,
            timestamp: notice.createdAt,
            badgeWord: nil,
            badgeColor: palette.fg3,
            secondary: secondary,
            preview: preview,
            unread: unread,
            showDot: unread,
            action: {
                if unread {
                    if notice.kind != "waiting" && !notice.sessionId.isEmpty {
                        workbench.inbox.markSessionNoticesRead(sessionID: notice.sessionId)
                    } else {
                        workbench.inbox.markNoticeRead(id: notice.id)
                    }
                }
                if !notice.sessionId.isEmpty {
                    onOpenSession(notice.sessionId, false)
                } else {
                    activeNotice = ActiveNotice(notice: notice)
                }
            }
        ) {
            sourceMark(member: item.member, agent: item.agent, fallbackSymbol: fallbackSymbol, fallbackTint: unread ? palette.accent : palette.fg2)
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if unread {
                Button {
                    workbench.inbox.markNoticeRead(id: notice.id)
                } label: {
                    Label(String(localized: "已读", bundle: .riffet), systemImage: "checkmark")
                }
                .tint(palette.accent)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button(role: .destructive) {
                workbench.inbox.deleteNotice(id: notice.id)
            } label: {
                Label(String(localized: "删除", bundle: .riffet), systemImage: "trash")
            }
        }
    }

    @ViewBuilder
    private func sourceMark(member: AgentMember?, agent: String?, fallbackSymbol: String, fallbackTint: Color) -> some View {
        if let member {
            MemberAvatarView(workbench: workbench, member: member, size: SessionMark.size + 4)
        } else if let agent, !agent.isEmpty {
            AgentGlyph(agent: agent, size: SessionMark.size, color: agentMarkColor(agent, palette) ?? (agent == "droid" ? palette.fg : palette.fg2))
                .frame(width: SessionMark.size + 4, height: SessionMark.size + 4)
                .accessibilityHidden(true)
        } else {
            Image(systemName: fallbackSymbol)
                .riffetFont(.body)
                .foregroundStyle(fallbackTint)
                .frame(width: SessionMark.size + 4, height: SessionMark.size + 4)
                .accessibilityHidden(true)
        }
    }

    private func messageRow<Mark: View>(
        primary: String,
        timestamp: String,
        badgeWord: String?,
        badgeColor: Color,
        secondary: String,
        preview: String?,
        unread: Bool,
        showDot: Bool,
        action: @escaping () -> Void,
        @ViewBuilder mark: () -> Mark
    ) -> some View {
        let threeLines = preview != nil
        return Button(action: action) {
            HStack(alignment: threeLines ? .top : .center, spacing: RiffetMetrics.groupGap) {
                mark()
                    .padding(.top, threeLines ? 2 : 0)
                VStack(alignment: .leading, spacing: RiffetMetrics.terminalInset / 2) {
                    HStack(spacing: RiffetMetrics.floatingGap) {
                        Text(primary)
                            .riffetFont(.body, weight: unread ? .semibold : .regular)
                            .foregroundStyle(unread ? palette.fg : palette.fg2)
                            .lineLimit(1)
                        Spacer(minLength: RiffetMetrics.terminalInset)
                        if let date = ServerTime.date(timestamp) {
                            Text(date, style: .relative)
                                .riffetFont(.caption)
                                .monospacedDigit()
                                .foregroundStyle(unread ? palette.fg2 : palette.fg3)
                                .lineLimit(1)
                        }
                        if showDot {
                            Circle().fill(palette.accent).frame(width: RiffetMetrics.floatingGap, height: RiffetMetrics.floatingGap)
                        }
                    }
                    if badgeWord != nil || !secondary.isEmpty {
                        HStack(spacing: RiffetMetrics.terminalInset) {
                            if let badgeWord {
                                Text(badgeWord).riffetFont(.caption, weight: .medium).foregroundStyle(badgeColor).lineLimit(1)
                            }
                            if badgeWord != nil && !secondary.isEmpty {
                                Text("·").riffetFont(.caption).foregroundStyle(palette.fg4)
                            }
                            if !secondary.isEmpty {
                                Text(secondary)
                                    .riffetFont(.caption, weight: threeLines && unread ? .medium : .regular)
                                    .foregroundStyle(threeLines ? (unread ? palette.fg : palette.fg2) : palette.fg3)
                                    .lineLimit(1)
                            }
                        }
                    }
                    if let preview, !preview.isEmpty {
                        Text(preview)
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg3)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.vertical, RiffetMetrics.terminalInset)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct InboxQuestionSheet: View {
    let question: SessionQuestion
    let busy: Bool
    let onAnswer: (String) -> Void
    let onDismissQuestion: () -> Void
    let onOpenSession: () -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ""

    private var sender: String {
        (question.senderName?.isEmpty == false ? question.senderName : nil) ?? String(localized: "会话", bundle: .riffet)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: RiffetMetrics.groupGap) {
                    Text(sender)
                        .riffetFont(.caption, weight: .medium)
                        .foregroundStyle(palette.fg3)
                    Text(question.text)
                        .riffetFont(.body)
                        .foregroundStyle(palette.fg)

                    if let options = question.options, !options.isEmpty {
                        VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap) {
                            ForEach(options, id: \.self) { option in
                                Button { onAnswer(option) } label: {
                                    Text(option)
                                        .riffetFont(.body)
                                        .foregroundStyle(palette.fg)
                                        .multilineTextAlignment(.leading)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, RiffetMetrics.groupInset)
                                        .padding(.vertical, RiffetMetrics.groupGap)
                                        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .disabled(busy)
                            }
                        }
                    }

                    HStack(spacing: RiffetMetrics.floatingGap) {
                        TextField(String(localized: "输入回复", bundle: .riffet), text: $draft)
                            .textFieldStyle(.roundedBorder)
                            .disabled(busy)
                            .onSubmit { submit() }
                        Button(String(localized: "发送", bundle: .riffet)) { submit() }
                            .buttonStyle(.borderedProminent)
                            .disabled(busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    HStack {
                        Button(String(localized: "查看会话", bundle: .riffet), action: onOpenSession)
                            .riffetFont(.body)
                            .foregroundStyle(palette.accent)
                        Spacer()
                        Button(String(localized: "忽略", bundle: .riffet), action: onDismissQuestion)
                            .riffetFont(.body)
                            .foregroundStyle(palette.fg3)
                            .disabled(busy)
                    }
                    .padding(.top, RiffetMetrics.terminalInset)
                }
                .padding(.horizontal, RiffetMetrics.pageInset)
                .padding(.vertical, RiffetMetrics.groupGap)
            }
            .navigationTitle(String(localized: "要你回答", bundle: .riffet))
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(String(localized: "完成", bundle: .riffet)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func submit() {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        onAnswer(trimmed)
    }
}

private struct InboxNoticeSheet: View {
    let notice: RiffetKit.RiffetNotice
    let onMarkRead: () -> Void
    let onDelete: () -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    private var sender: String {
        (notice.senderName?.isEmpty == false ? notice.senderName : nil)
            ?? (notice.source == "wakeup" ? String(localized: "定时提醒", bundle: .riffet) : String(localized: "成员消息", bundle: .riffet))
    }

    private var heading: String {
        let trimmed = notice.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? sender : trimmed
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: RiffetMetrics.groupGap) {
                    if sender != heading {
                        Text(sender).riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                    Text(notice.body.trimmingCharacters(in: .whitespacesAndNewlines))
                        .riffetFont(.body)
                        .foregroundStyle(palette.fg)
                    HStack {
                        Spacer()
                        if notice.readAt == nil {
                            Button(String(localized: "已读", bundle: .riffet), action: onMarkRead)
                                .riffetFont(.body)
                                .foregroundStyle(palette.accent)
                        }
                        Button(String(localized: "删除", bundle: .riffet), role: .destructive, action: onDelete)
                            .riffetFont(.body)
                    }
                    .padding(.top, RiffetMetrics.floatingGap)
                }
                .padding(.horizontal, RiffetMetrics.pageInset)
                .padding(.vertical, RiffetMetrics.groupGap)
            }
            .navigationTitle(heading)
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(String(localized: "完成", bundle: .riffet)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
