package riffet.ui.composer

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Automation
import riffet.contracts.AutomationTrigger
import riffet.shared.RiffetApi
import riffet.shared.automations
import riffet.shared.deleteAutomation
import riffet.shared.updateAutomation
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetIconButton
import riffet.ui.design.Spinner
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetActionRow
import riffet.ui.pickers.parseIsoMillis
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformTimeZoneId
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.scheduled_messages_attachment_count
import riffet_mobile.shared.generated.resources.scheduled_messages_cancel
import riffet_mobile.shared.generated.resources.scheduled_messages_cancel_failed
import riffet_mobile.shared.generated.resources.scheduled_messages_cancel_message
import riffet_mobile.shared.generated.resources.scheduled_messages_cancel_title
import riffet_mobile.shared.generated.resources.scheduled_messages_empty
import riffet_mobile.shared.generated.resources.scheduled_messages_entry
import riffet_mobile.shared.generated.resources.scheduled_messages_keep
import riffet_mobile.shared.generated.resources.scheduled_messages_load_failed
import riffet_mobile.shared.generated.resources.scheduled_messages_loading
import riffet_mobile.shared.generated.resources.scheduled_messages_refresh
import riffet_mobile.shared.generated.resources.scheduled_messages_reschedule
import riffet_mobile.shared.generated.resources.scheduled_messages_reschedule_failed
import riffet_mobile.shared.generated.resources.scheduled_messages_retry

/** One pending user follow-up of [sessionId], sorted by its next run. */
private data class ScheduledMessageEntry(val automation: Automation, val atMillis: Long)

/**
 * The current session's user-scheduled messages: list, reschedule and cancel, mirroring the web
 * `useSessionFollowUps` / `FollowUpList` and the server's follow-up rules.
 *
 * [api] must already point at the server that owns [sessionId]; the caller routes by object
 * ownership, so this sheet never switches servers. The server lists a follow-up only while it is
 * enabled and pending, and PATCH accepts exactly one `triggers` key for a user follow-up.
 */
@Composable
internal fun ScheduledMessagesSheet(api: RiffetApi, sessionId: String, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics

    var entries by remember { mutableStateOf<List<ScheduledMessageEntry>>(emptyList()) }
    var initialLoading by remember { mutableStateOf(true) }
    var refreshing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var busyId by remember { mutableStateOf<String?>(null) }
    var confirmCancel by remember { mutableStateOf<Automation?>(null) }
    var rescheduleTarget by remember { mutableStateOf<ScheduledMessageEntry?>(null) }

    val loadFailed = stringResource(Res.string.scheduled_messages_load_failed)
    val cancelFailed = stringResource(Res.string.scheduled_messages_cancel_failed)
    val rescheduleFailed = stringResource(Res.string.scheduled_messages_reschedule_failed)

    fun pendingMessages(items: List<Automation>): List<ScheduledMessageEntry> {
        val now = platformNowMillis()
        return items.asSequence()
            .filter { it.followUp?.sessionId == sessionId && it.followUp?.by == "user" }
            .filter { it.enabled }
            .mapNotNull { automation ->
                automation.nextRunAt?.let { parseIsoMillis(it) }?.takeIf { it > now }
                    ?.let { at -> ScheduledMessageEntry(automation, at) }
            }
            .sortedBy { it.atMillis }
            .toList()
    }

    suspend fun fetchEntries() = pendingMessages(api.automations())

    fun reload() {
        if (refreshing || busyId != null) return
        refreshing = true
        error = null
        scope.launch {
            try {
                entries = fetchEntries()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                error = failure.message?.takeIf { it.isNotBlank() } ?: loadFailed
            } finally {
                refreshing = false
            }
        }
    }

    LaunchedEffect(api, sessionId) {
        initialLoading = true
        error = null
        try {
            entries = fetchEntries()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            error = failure.message?.takeIf { it.isNotBlank() } ?: loadFailed
        } finally {
            initialLoading = false
        }
    }

    fun cancel(automation: Automation) {
        if (busyId != null || refreshing) return
        error = null
        busyId = automation.id
        scope.launch {
            try {
                api.deleteAutomation(automation.id)
                entries = entries.filterNot { it.automation.id == automation.id }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                error = failure.message?.takeIf { it.isNotBlank() } ?: cancelFailed
            } finally {
                busyId = null
            }
        }
    }

    fun reschedule(entry: ScheduledMessageEntry, atMillis: Long) {
        if (busyId != null || refreshing) return
        error = null
        rescheduleTarget = null
        busyId = entry.automation.id
        scope.launch {
            try {
                val updated = api.updateAutomation(
                    entry.automation.id,
                    triggers = listOf(
                        AutomationTrigger(
                            kind = "once",
                            at = isoUtc(atMillis),
                            timeZone = platformTimeZoneId(),
                        ),
                    ),
                )
                entries = pendingMessages(entries.map {
                    if (it.automation.id == updated.id) updated else it.automation
                })
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                error = failure.message?.takeIf { it.isNotBlank() } ?: rescheduleFailed
            } finally {
                busyId = null
            }
        }
    }

    PickerOverlay(
        title = stringResource(Res.string.scheduled_messages_entry),
        onDismiss = onDismiss,
        fullHeight = true,
    ) {
        val refreshLabel = stringResource(Res.string.scheduled_messages_refresh)
        SheetActionRow(
            label = refreshLabel,
            icon = RiffetIcons.Refresh,
            onClick = { reload() },
            enabled = !initialLoading && !refreshing && busyId == null,
            trailing = if (refreshing) ({ Spinner(size = 16.dp) }) else null,
        )

        error?.takeIf { entries.isNotEmpty() }?.let { message ->
            Text(
                text = message,
                style = typography.caption,
                color = colors.danger,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = metrics.groupInset, vertical = metrics.controlInset / 2),
            )
        }

        when {
            initialLoading || (refreshing && entries.isEmpty()) -> CenterState(Modifier.weight(1f)) {
                Spinner(size = 22.dp)
                Spacer(Modifier.height(metrics.controlInset))
                Text(
                    stringResource(Res.string.scheduled_messages_loading),
                    style = typography.body,
                    color = colors.fg3,
                )
            }

            error != null && entries.isEmpty() -> CenterState(Modifier.weight(1f)) {
                Text(
                    text = error ?: loadFailed,
                    style = typography.body,
                    color = colors.danger,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(metrics.controlInset))
                RiffetButton(
                    text = stringResource(Res.string.scheduled_messages_retry),
                    onClick = { reload() },
                    primary = true,
                )
            }

            entries.isEmpty() -> CenterState(Modifier.weight(1f)) {
                Icon(
                    RiffetIcons.Clock,
                    contentDescription = null,
                    tint = colors.fg4,
                    modifier = Modifier.size(28.dp),
                )
                Spacer(Modifier.height(metrics.controlInset))
                Text(
                    stringResource(Res.string.scheduled_messages_empty),
                    style = typography.body,
                    color = colors.fg3,
                )
            }

            else -> LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
                items(entries, key = { it.automation.id }) { entry ->
                    ScheduledMessageRow(
                        entry = entry,
                        busy = busyId == entry.automation.id,
                        enabled = busyId == null && !refreshing,
                        onReschedule = { rescheduleTarget = entry },
                        onCancel = { confirmCancel = entry.automation },
                    )
                }
            }
        }
    }

    confirmCancel?.let { automation ->
        ConfirmDialog(
            title = stringResource(Res.string.scheduled_messages_cancel_title),
            message = stringResource(Res.string.scheduled_messages_cancel_message),
            confirmLabel = stringResource(Res.string.scheduled_messages_cancel),
            cancelLabel = stringResource(Res.string.scheduled_messages_keep),
            danger = true,
            onConfirm = {
                confirmCancel = null
                cancel(automation)
            },
            onDismiss = { confirmCancel = null },
        )
    }

    rescheduleTarget?.let { entry ->
        SendLaterTimeSheet(
            initial = entry.atMillis,
            onDismiss = { rescheduleTarget = null },
            onConfirm = { atMillis -> reschedule(entry, atMillis) },
        )
    }
}

@Composable
private fun CenterState(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = metrics.groupInset),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
        content = content,
    )
}

@Composable
private fun ScheduledMessageRow(
    entry: ScheduledMessageEntry,
    busy: Boolean,
    enabled: Boolean,
    onReschedule: () -> Unit,
    onCancel: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val automation = entry.automation
    val prompt = automation.prompt.substringBefore('\n').ifBlank { automation.name }
    val timeLabel = sendLaterLabel(entry.atMillis)
    val attachmentCount = automation.input?.attachmentIds?.size ?: 0
    val subtitle = if (attachmentCount > 0) {
        val attachments = stringResource(Res.string.scheduled_messages_attachment_count, attachmentCount)
        "$timeLabel · $attachments"
    } else {
        timeLabel
    }
    val rescheduleLabel = stringResource(Res.string.scheduled_messages_reschedule)
    val cancelLabel = stringResource(Res.string.scheduled_messages_cancel)

    GroupRow(
        title = prompt,
        subtitle = subtitle,
        leading = {
            Icon(
                RiffetIcons.Clock,
                contentDescription = null,
                tint = colors.fg3,
                modifier = Modifier.size(metrics.iconSize),
            )
        },
        trailing = {
            if (busy) {
                Spinner(size = metrics.smallIconSize)
            } else {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    RiffetIconButton(onClick = onReschedule, enabled = enabled) {
                        Icon(
                            RiffetIcons.Pencil,
                            contentDescription = rescheduleLabel,
                            tint = colors.fg2,
                            modifier = Modifier.size(metrics.iconSize),
                        )
                    }
                    RiffetIconButton(onClick = onCancel, enabled = enabled) {
                        Icon(
                            RiffetIcons.Trash,
                            contentDescription = cancelLabel,
                            tint = colors.fg3,
                            modifier = Modifier.size(metrics.iconSize),
                        )
                    }
                }
            }
        },
    )
}
