package riffet.ui.git

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import riffet.contracts.ReviewComment
import riffet.shared.RiffetApi
import riffet.shared.sendReview
import riffet.ui.composer.newClientId
import riffet.ui.design.AlertDialog
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.RiffetTextField
import riffet.ui.design.Spinner
import riffet.ui.design.surfaces
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.git_review_add
import riffet_mobile.shared.generated.resources.git_review_add_cd
import riffet_mobile.shared.generated.resources.git_review_add_title
import riffet_mobile.shared.generated.resources.git_review_cancel
import riffet_mobile.shared.generated.resources.git_review_clear
import riffet_mobile.shared.generated.resources.git_review_count_one
import riffet_mobile.shared.generated.resources.git_review_count_other
import riffet_mobile.shared.generated.resources.git_review_delete_cd
import riffet_mobile.shared.generated.resources.git_review_edit
import riffet_mobile.shared.generated.resources.git_review_edit_cd
import riffet_mobile.shared.generated.resources.git_review_edit_title
import riffet_mobile.shared.generated.resources.git_review_list_title
import riffet_mobile.shared.generated.resources.git_review_need_session
import riffet_mobile.shared.generated.resources.git_review_placeholder
import riffet_mobile.shared.generated.resources.git_review_save
import riffet_mobile.shared.generated.resources.git_review_send
import org.jetbrains.compose.resources.stringResource

/** One unsent line remark. Kept per server/project so remarks across files survive navigation. */
@Stable
internal data class GitReviewDraft(
    val id: Long,
    val path: String,
    val line: Int,
    val body: String,
    val quote: String,
)

/** The line the editor is about; [draftId] is set when editing an existing remark. */
internal data class GitReviewTarget(
    val path: String,
    val line: Int,
    val quote: String,
    val draftId: Long? = null,
    val initialBody: String = "",
)

/**
 * The remarks waiting to be sent for one server/project, owned by the Git panel and passed to the
 * diff page. It survives navigation between files but is dropped with the panel, so it never
 * crosses sessions or servers. Sending clears the remarks only after the server accepts them; the
 * command id is reused when an unchanged batch is retried, and rotated after every edit.
 */
@Stable
internal class GitReviewStore {
    var drafts by mutableStateOf<List<GitReviewDraft>>(emptyList())
        private set
    var sending by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set

    private var nextId = 1L
    private var commandId: String? = null

    fun draftAt(path: String, line: Int, quote: String): GitReviewDraft? =
        drafts.firstOrNull { it.path == path && it.line == line && it.quote == quote }

    fun upsert(target: GitReviewTarget, body: String) {
        if (sending) return
        val text = body.trim()
        if (text.isEmpty()) return
        val existing = target.draftId?.let { id -> drafts.firstOrNull { it.id == id } }
            ?: draftAt(target.path, target.line, target.quote)
        drafts = if (existing != null) {
            drafts.map {
                if (it.id == existing.id) it.copy(body = text, quote = target.quote.ifBlank { it.quote }) else it
            }
        } else {
            drafts + GitReviewDraft(nextId++, target.path, target.line, text, target.quote)
        }
        // The batch changed: a retry must not replay the previous command id.
        commandId = null
        error = null
    }

    fun remove(id: Long) {
        if (sending) return
        drafts = drafts.filterNot { it.id == id }
        commandId = null
    }

    fun clear() {
        if (sending) return
        drafts = emptyList()
        commandId = null
        error = null
    }

    fun clearError() {
        error = null
    }

    /** Sends every remark (all files) to the source session; returns true only after acceptance. */
    suspend fun send(api: RiffetApi, sessionId: String, fallbackError: String): Boolean {
        val current = drafts
        if (current.isEmpty() || sending || sessionId.isBlank()) return false
        sending = true
        error = null
        // Reuse the id while the batch is unchanged (a failed attempt is retried verbatim).
        val id = commandId ?: newClientId().also { commandId = it }
        return try {
            api.sendReview(
                sessionId = sessionId,
                commandId = id,
                comments = current.map { it.toComment() },
            )
            drafts = emptyList()
            commandId = null
            true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            error = failure.message?.takeIf { it.isNotBlank() } ?: fallbackError
            false
        } finally {
            sending = false
        }
    }

    private fun GitReviewDraft.toComment(): ReviewComment = ReviewComment(
        path = path,
        line = line.toLong(),
        body = body,
        quote = quote.takeIf { it.isNotBlank() },
    )
}

/** A small comment affordance at the end of a diff line; accent when the line already has a draft. */
@Composable
internal fun GitReviewLineButton(
    hasDraft: Boolean,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val cd = stringResource(if (hasDraft) Res.string.git_review_edit_cd else Res.string.git_review_add_cd)
    val tint = if (hasDraft) colors.accent else colors.fg4
    Box(
        modifier = Modifier
            .size(28.dp)
            .clip(RoundedCornerShape(6.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = if (hasDraft) RiffetIcons.MessageSquarePlusFilled else RiffetIcons.MessageSquarePlus,
            contentDescription = cd,
            tint = tint.copy(alpha = if (enabled) 1f else 0.4f),
            modifier = Modifier.size(15.dp),
        )
    }
}

/** The draft card shown directly under a commented line. */
@Composable
internal fun GitReviewInlineCard(
    draft: GitReviewDraft,
    startIndent: Dp,
    onEdit: () -> Unit,
    onRemove: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = startIndent, end = 8.dp, top = 2.dp, bottom = 4.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(colors.accentSoft)
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(RiffetIcons.MessageSquarePlusFilled, null, tint = colors.accent, modifier = Modifier.size(14.dp))
        Text(
            text = draft.body,
            style = typography.caption,
            color = colors.fg,
            maxLines = 4,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).clickable(role = Role.Button, onClick = onEdit),
        )
        Box(
            modifier = Modifier.size(26.dp).clip(RoundedCornerShape(6.dp)).clickable(role = Role.Button, onClick = onRemove),
            contentAlignment = Alignment.Center,
        ) {
            Icon(RiffetIcons.Close, stringResource(Res.string.git_review_delete_cd), tint = colors.fg3, modifier = Modifier.size(14.dp))
        }
    }
}

/** The bottom bar with the accumulated drafts and the send action; present only once remarks exist. */
@Composable
internal fun GitReviewBar(
    store: GitReviewStore?,
    sessionId: String?,
    onOpenList: () -> Unit,
    onSend: () -> Unit,
) {
    if (store == null) return
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val s = surfaces
    val count = store.drafts.size
    if (count == 0) return
    val busy = store.sending
    val countText = stringResource(
        if (count == 1) Res.string.git_review_count_one else Res.string.git_review_count_other,
        count,
    )
    Column(Modifier.fillMaxWidth().background(s.floating)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(s.hairline))
        store.error?.let { error ->
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = error,
                    style = typography.caption,
                    color = colors.danger,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier.size(24.dp).clip(RoundedCornerShape(6.dp)).clickable(role = Role.Button) { store.clearError() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(RiffetIcons.Close, null, tint = colors.fg3, modifier = Modifier.size(13.dp))
                }
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(enabled = !busy, role = Role.Button, onClick = onOpenList)
                    .padding(horizontal = 6.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Icon(RiffetIcons.MessageCircle, null, tint = colors.accent, modifier = Modifier.size(16.dp))
                Text(
                    text = countText,
                    style = typography.caption.copy(fontWeight = EmphasisWeight),
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            RiffetTextButton(onClick = store::clear, enabled = !busy) {
                Text(stringResource(Res.string.git_review_clear))
            }
            RiffetTextButton(
                onClick = onSend,
                enabled = !busy && sessionId != null,
            ) {
                if (busy) {
                    Spinner(size = 16.dp)
                    Spacer(Modifier.width(6.dp))
                } else {
                    Icon(RiffetIcons.Send, null, tint = colors.accent, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(6.dp))
                }
                Text(stringResource(Res.string.git_review_send))
            }
        }
        if (sessionId == null) {
            Text(
                text = stringResource(Res.string.git_review_need_session),
                style = typography.monoSmall,
                color = colors.fg3,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 14.dp, end = 14.dp, bottom = 6.dp),
            )
        }
    }
}

/** Add/edit one line remark. */
@Composable
internal fun GitReviewEditorDialog(
    target: GitReviewTarget,
    onSave: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var body by remember(target.draftId, target.line) { mutableStateOf(target.initialBody) }
    val title = stringResource(if (target.draftId != null) Res.string.git_review_edit_title else Res.string.git_review_add_title)
    val confirm = stringResource(if (target.draftId != null) Res.string.git_review_save else Res.string.git_review_add)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "L${target.line}",
                    style = LocalRiffetTypography.current.monoSmall,
                    color = LocalRiffetColors.current.accent,
                )
                if (target.quote.isNotBlank()) {
                    Text(
                        text = target.quote,
                        style = LocalRiffetTypography.current.monoSmall,
                        color = LocalRiffetColors.current.fg3,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                RiffetTextField(
                    value = body,
                    onValueChange = { body = it },
                    placeholder = stringResource(Res.string.git_review_placeholder),
                    singleLine = false,
                    minLines = 3,
                    maxLines = 8,
                )
            }
        },
        confirmButton = {
            RiffetTextButton(
                onClick = { onSave(body) },
                enabled = body.isNotBlank(),
            ) { Text(confirm) }
        },
        dismissButton = {
            RiffetTextButton(onClick = onDismiss) { Text(stringResource(Res.string.git_review_cancel)) }
        },
    )
}

/** All accumulated remarks across files, for viewing and editing before sending. */
@Composable
internal fun GitReviewListDialog(
    store: GitReviewStore,
    onEdit: (GitReviewDraft) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val drafts = store.drafts
    val busy = store.sending
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(Res.string.git_review_list_title)) },
        text = {
            Column(
                modifier = Modifier.heightIn(max = 400.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                drafts.forEach { draft ->
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = "${draft.path.substringAfterLast('/')} · L${draft.line}",
                                style = typography.monoSmall,
                                color = colors.accent,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Box(
                                modifier = Modifier.size(28.dp).clip(RoundedCornerShape(6.dp)).clickable(enabled = !busy, role = Role.Button) { onEdit(draft) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(RiffetIcons.Pencil, stringResource(Res.string.git_review_edit), tint = colors.fg3, modifier = Modifier.size(14.dp))
                            }
                            Box(
                                modifier = Modifier.size(28.dp).clip(RoundedCornerShape(6.dp)).clickable(enabled = !busy, role = Role.Button) { store.remove(draft.id) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(RiffetIcons.Trash, stringResource(Res.string.git_review_delete_cd), tint = colors.danger, modifier = Modifier.size(14.dp))
                            }
                        }
                        Text(
                            text = draft.body,
                            style = typography.caption,
                            color = colors.fg,
                            maxLines = 5,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable(enabled = !busy, role = Role.Button) { onEdit(draft) },
                        )
                    }
                }
            }
        },
        confirmButton = {
            RiffetTextButton(onClick = onDismiss) { Text(stringResource(Res.string.git_review_cancel)) }
        },
    )
}
