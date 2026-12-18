import SwiftUI
import RiffetKit

enum GitReviewL10n {
    static func t(_ key: String) -> String {
        Bundle.riffet.localizedString(forKey: key, value: key, table: nil)
    }

    static func count(_ n: Int) -> String {
        String(localized: "\(n) 条评论", bundle: .riffet)
    }

    static func sent(_ n: Int) -> String {
        String(localized: "已发送 \(n) 条评论", bundle: .riffet)
    }
}

/// A small comment affordance at the end of a diff line.
struct GitReviewLineButton: View {
    let hasDraft: Bool
    var enabled: Bool = true
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            Image(systemName: hasDraft ? "message.fill" : "message")
                .riffetFont(.caption)
                .foregroundStyle((hasDraft ? palette.accent : palette.fg4).opacity(enabled ? 1 : 0.4))
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
        .disabled(!enabled)
        .accessibilityLabel(GitReviewL10n.t(hasDraft ? "编辑行评论" : "添加行评论"))
    }
}

/// The draft card shown directly under a commented line.
struct GitReviewInlineCard: View {
    let draft: GitReviewDraft
    let onEdit: () -> Void
    let onRemove: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "message.fill")
                .riffetFont(.caption)
                .foregroundStyle(palette.accent)
                .padding(.top, RiffetMetrics.floatingGap / 2)
            Text(draft.body)
                .riffetFont(.caption)
                .foregroundStyle(palette.fg)
                .lineLimit(4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .onTapGesture(perform: onEdit)
            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .riffetFont(.caption, weight: .bold)
                    .foregroundStyle(palette.fg3)
                    .frame(width: 26, height: 26)
                    .contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle())
            .accessibilityLabel(GitReviewL10n.t("删除评论"))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, RiffetMetrics.groupGap)
        .padding(.vertical, RiffetMetrics.floatingGap)
        .background(palette.accentSoft, in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius))
        .padding(.leading, RiffetMetrics.groupGap / 2)
        .padding(.trailing, RiffetMetrics.floatingGap)
    }
}

/// The bottom bar with accumulated drafts and the send action.
struct GitReviewBar: View {
    let store: GitReviewStore
    let sessionAvailable: Bool
    let onOpenList: () -> Void
    let onSend: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        if !store.drafts.isEmpty {
            VStack(spacing: 0) {
                if let error = store.error {
                    HStack(alignment: .top, spacing: 6) {
                        Text(error)
                            .riffetFont(.caption)
                            .foregroundStyle(palette.danger)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button { store.error = nil } label: {
                            Image(systemName: "xmark").riffetFont(.caption, weight: .bold)
                                .foregroundStyle(palette.fg3).frame(width: 24, height: 24)
                        }.buttonStyle(RiffetDimPressStyle())
                    }
                    .padding(.horizontal, RiffetMetrics.groupGap).padding(.top, RiffetMetrics.floatingGap / 2)
                }
                HStack(spacing: 8) {
                    Button(action: onOpenList) {
                        HStack(spacing: 7) {
                            Image(systemName: "bubble.left").riffetFont(.caption)
                            Text(GitReviewL10n.count(store.drafts.count))
                                .riffetFont(.label, weight: .medium)
                        }
                        .foregroundStyle(palette.fg)
                        .padding(.horizontal, RiffetMetrics.groupGap / 2).padding(.vertical, RiffetMetrics.groupGap / 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(RiffetDimPressStyle())
                    .disabled(store.sending)
                    Spacer(minLength: 0)
                    Button(GitReviewL10n.t("清空")) { store.clear() }
                        .riffetFont(.label).foregroundStyle(palette.fg2)
                        .disabled(store.sending)
                    Button(action: onSend) {
                        HStack(spacing: 6) {
                            if store.sending {
                                ProgressView()
                            } else {
                                Image(systemName: "paperplane").riffetFont(.caption)
                            }
                            Text(GitReviewL10n.t("发送给 Agent"))
                        }
                        .riffetFont(.label, weight: .medium)
                        .foregroundStyle(palette.accent)
                        .frame(minHeight: RiffetMetrics.hitTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(RiffetDimPressStyle())
                    .disabled(store.sending || !sessionAvailable)
                }
                .padding(.horizontal, RiffetMetrics.groupGap).padding(.vertical, RiffetMetrics.groupGap / 2)
                if !sessionAvailable {
                    Text(GitReviewL10n.t("从会话打开项目后才能发送"))
                        .riffetFont(.caption)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, RiffetMetrics.chipInset).padding(.bottom, RiffetMetrics.groupGap / 2)
                }
            }
            .background(.bar)
            .overlay(alignment: .top) { Rectangle().fill(palette.line).frame(height: 0.5) }
        }
    }
}

/// Add/edit one line remark.
struct GitReviewEditorSheet: View {
    let target: GitReviewTarget
    let store: GitReviewStore
    @State private var comment: String
    @Environment(\.palette) private var palette

    init(target: GitReviewTarget, store: GitReviewStore) {
        self.target = target
        self.store = store
        _comment = State(initialValue: target.initialBody)
    }

    private var trimmed: String { comment.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        RiffetEditPage(
            title: GitReviewL10n.t(target.draftID == nil ? "添加评论" : "编辑评论"),
            saveTitle: GitReviewL10n.t(target.draftID == nil ? "添加" : "保存"),
            dirty: comment != target.initialBody,
            canSave: !trimmed.isEmpty,
            save: {
                store.upsert(path: target.path, line: target.line, quote: target.quote, draftID: target.draftID, body: comment)
                return true
            }
        ) {
            Section {
                VStack(alignment: .leading, spacing: 4) {
                    Text("L\(target.line)").riffetFont(.caption).foregroundStyle(palette.accent)
                    if !target.quote.isEmpty {
                        Text(target.quote)
                            .riffetFont(.monoSmall)
                            .foregroundStyle(palette.fg3)
                            .lineLimit(3)
                    }
                }
                RiffetField(prompt: GitReviewL10n.t("希望 Agent 怎么改？"), text: $comment, axis: .vertical)
            }
        }
    }
}

/// All accumulated remarks across files, for viewing and editing before sending.
struct GitReviewListSheet: View {
    let store: GitReviewStore
    @State private var editing: GitReviewTarget?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            List {
                ForEach(store.drafts) { draft in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text("\((draft.path as NSString).lastPathComponent) · L\(draft.line)")
                                .riffetFont(.monoSmall)
                                .foregroundStyle(palette.accent)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button { editing = GitReviewTarget(draft: draft) } label: {
                                Image(systemName: "square.and.pencil").riffetFont(.caption)
                                    .foregroundStyle(palette.fg3).frame(width: 28, height: 28)
                            }.buttonStyle(RiffetDimPressStyle())
                            Button(role: .destructive) { store.remove(draft.id) } label: {
                                Image(systemName: "trash").riffetFont(.caption)
                                    .foregroundStyle(palette.danger).frame(width: 28, height: 28)
                            }.buttonStyle(RiffetDimPressStyle())
                            .disabled(store.sending)
                        }
                        Text(draft.body)
                            .riffetFont(.caption)
                            .foregroundStyle(palette.fg)
                            .lineLimit(5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                            .onTapGesture { if !store.sending { editing = GitReviewTarget(draft: draft) } }
                    }
                    .padding(.vertical, RiffetMetrics.floatingGap / 4)
                }
            }
            .navigationTitle(GitReviewL10n.t("待发送评论"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(GitReviewL10n.t("完成")) { dismiss() }
                }
            }
            .sheet(item: $editing) { target in
                GitReviewEditorSheet(target: target, store: store)
            }
        }
        .presentationDetents([.medium, .large])
    }
}
