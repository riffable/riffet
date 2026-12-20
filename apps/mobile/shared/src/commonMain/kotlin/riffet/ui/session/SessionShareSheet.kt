package riffet.ui.session

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import kotlinx.coroutines.delay
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.ShareCapability
import riffet.contracts.ShareDraft
import riffet.contracts.SessionShare
import riffet.shared.RiffetApi
import riffet.shared.localizedWarnings
import riffet.ui.design.ChipItem
import riffet.ui.design.ChipRow
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetCheckbox
import riffet.ui.design.RiffetMaterialWindow
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.Spinner
import riffet.ui.design.materialContentBackground
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.LocalTabMenu
import riffet.ui.page.PageBarAction
import riffet.ui.page.PageTopBar
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SectionLabel
import riffet.ui.pickers.SheetInset
import riffet.ui.pickers.SheetNotice
import riffet.ui.pickers.ToggleRow
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.formatDateTime
import riffet.ui.timeline.viewerDialogProperties
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.pickers_close
import riffet_mobile.shared.generated.resources.session_share_author
import riffet_mobile.shared.generated.resources.session_share_back
import riffet_mobile.shared.generated.resources.session_share_captured_at
import riffet_mobile.shared.generated.resources.session_share_checking_login
import riffet_mobile.shared.generated.resources.session_share_clear
import riffet_mobile.shared.generated.resources.session_share_copied
import riffet_mobile.shared.generated.resources.session_share_copy
import riffet_mobile.shared.generated.resources.session_share_days
import riffet_mobile.shared.generated.resources.session_share_expires_at
import riffet_mobile.shared.generated.resources.session_share_expiry
import riffet_mobile.shared.generated.resources.session_share_generate
import riffet_mobile.shared.generated.resources.session_share_generic_error
import riffet_mobile.shared.generated.resources.session_share_loading_status
import riffet_mobile.shared.generated.resources.session_share_no_text
import riffet_mobile.shared.generated.resources.session_share_open_link
import riffet_mobile.shared.generated.resources.session_share_operation_publishing
import riffet_mobile.shared.generated.resources.session_share_operation_removing
import riffet_mobile.shared.generated.resources.session_share_operation_uncertain
import riffet_mobile.shared.generated.resources.session_share_preview_failed
import riffet_mobile.shared.generated.resources.session_share_preview_loading
import riffet_mobile.shared.generated.resources.session_share_preview_title
import riffet_mobile.shared.generated.resources.session_share_privacy_note
import riffet_mobile.shared.generated.resources.session_share_progress_assets
import riffet_mobile.shared.generated.resources.session_share_progress_auth
import riffet_mobile.shared.generated.resources.session_share_progress_finalizing
import riffet_mobile.shared.generated.resources.session_share_progress_history
import riffet_mobile.shared.generated.resources.session_share_progress_resources
import riffet_mobile.shared.generated.resources.session_share_publish
import riffet_mobile.shared.generated.resources.session_share_publish_confirm_action
import riffet_mobile.shared.generated.resources.session_share_publish_confirm_message
import riffet_mobile.shared.generated.resources.session_share_publish_confirm_title
import riffet_mobile.shared.generated.resources.session_share_publish_update
import riffet_mobile.shared.generated.resources.session_share_published
import riffet_mobile.shared.generated.resources.session_share_publishing
import riffet_mobile.shared.generated.resources.session_share_reason_missing_cli
import riffet_mobile.shared.generated.resources.session_share_reason_permission_denied
import riffet_mobile.shared.generated.resources.session_share_reason_login_required
import riffet_mobile.shared.generated.resources.session_share_reason_unavailable
import riffet_mobile.shared.generated.resources.session_share_reason_unsupported_cli
import riffet_mobile.shared.generated.resources.session_share_retry
import riffet_mobile.shared.generated.resources.session_share_revoke
import riffet_mobile.shared.generated.resources.session_share_revoke_confirm
import riffet_mobile.shared.generated.resources.session_share_revoke_message
import riffet_mobile.shared.generated.resources.session_share_revoke_title
import riffet_mobile.shared.generated.resources.session_share_revoked
import riffet_mobile.shared.generated.resources.session_share_reconcile
import riffet_mobile.shared.generated.resources.session_share_refresh
import riffet_mobile.shared.generated.resources.session_share_scope
import riffet_mobile.shared.generated.resources.session_share_scope_all
import riffet_mobile.shared.generated.resources.session_share_scope_recent
import riffet_mobile.shared.generated.resources.session_share_scope_selected
import riffet_mobile.shared.generated.resources.session_share_recent_count
import riffet_mobile.shared.generated.resources.session_share_selected_count
import riffet_mobile.shared.generated.resources.session_share_select_all
import riffet_mobile.shared.generated.resources.session_share_title
import riffet_mobile.shared.generated.resources.session_share_turns
import riffet_mobile.shared.generated.resources.session_share_turns_empty
import riffet_mobile.shared.generated.resources.session_share_turns_loading
import riffet_mobile.shared.generated.resources.session_share_update
import riffet_mobile.shared.generated.resources.session_share_updated
import riffet_mobile.shared.generated.resources.session_share_update_confirm_message
import riffet_mobile.shared.generated.resources.session_share_warnings_title

/**
 * Session sharing on Android, port of the web `ShareDialog` flow: choose the scope, build a frozen
 * preview, inspect the rendered reader, confirm explicitly, then publish. A published link can be
 * copied or revoked after confirmation.
 *
 * [api] must be routed to the session's owning server by the caller.
 */
@Composable
internal fun SessionShareSheet(
    api: RiffetApi,
    sessionId: String,
    sessionTitle: String,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val controller = remember(api, sessionId) { SessionShareController(api, scope, sessionId) }
    val state by controller.state.collectAsState()
    val snackbar = LocalRiffetSnackbar.current
    val clipboard = LocalClipboardManager.current
    val uriHandler = LocalUriHandler.current
    val copiedLabel = stringResource(Res.string.session_share_copied)

    var confirmPublish by remember { mutableStateOf(false) }
    var confirmRevoke by remember { mutableStateOf(false) }

    LaunchedEffect(controller) { controller.load() }
    LaunchedEffect(controller) {
        controller.events.collect { event ->
            // The controller already refreshed status; the card carries the new link.
            val message = when (event) {
                SessionShareEvent.Published -> getString(Res.string.session_share_published)
                SessionShareEvent.Updated -> getString(Res.string.session_share_updated)
                SessionShareEvent.Revoked -> getString(Res.string.session_share_revoked)
            }
            snackbar?.show(message)
        }
    }
    // The server finishes publishing/removing asynchronously; follow the operation until it settles.
    val operation = state.share?.operation
    LaunchedEffect(controller, operation) {
        if (operation != null && operation != "uncertain") {
            while (true) {
                delay(2_000)
                controller.refreshStatus().join()
            }
        }
    }

    val copyLink: (String) -> Unit = { url ->
        clipboard.setText(AnnotatedString(url))
        snackbar?.show(copiedLabel)
    }

    if (state.draft != null) {
        // Full-page reader: a WebView inside a draggable bottom sheet fights vertical swipe-to-dismiss
        // and only gets a slice of screen height. Giving the frozen preview its own edge-to-edge page
        // lets scrolling stay native while back returns to the share form.
        SessionSharePreviewScreen(
            sessionTitle = sessionTitle,
            controller = controller,
            state = state,
            onBack = { if (!state.busy) controller.backToForm() },
            onClose = { if (!state.busy) onDismiss() },
            onPublishRequest = { confirmPublish = true },
        )
    } else {
        PickerOverlay(
            title = stringResource(Res.string.session_share_title),
            subtitle = sessionTitle,
            onDismiss = onDismiss,
            fullHeight = false,
        ) {
            if (state.loading && state.status == null) {
                Box(Modifier.fillMaxWidth().heightIn(min = 180.dp), contentAlignment = Alignment.Center) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Spinner(18.dp)
                        Text(stringResource(Res.string.session_share_loading_status), style = LocalRiffetTypography.current.body, color = LocalRiffetColors.current.fg3)
                    }
                }
                return@PickerOverlay
            }

            SessionShareFormPhase(
                controller = controller,
                state = state,
                modifier = Modifier.weight(1f, fill = false),
                onCopyLink = copyLink,
                onOpenLink = { url -> uriHandler.openUri(url) },
                onRevokeRequest = { confirmRevoke = true },
                onGenerate = controller::generateDraft,
            )
        }
    }

    if (confirmPublish && state.draft != null) {
        ConfirmDialog(
            title = stringResource(Res.string.session_share_publish_confirm_title),
            message = if (state.share?.state == "published") {
                stringResource(Res.string.session_share_update_confirm_message)
            } else {
                stringResource(Res.string.session_share_publish_confirm_message)
            },
            confirmLabel = stringResource(Res.string.session_share_publish_confirm_action),
            enabled = !state.busy,
            onDismiss = { confirmPublish = false },
            onConfirm = {
                confirmPublish = false
                controller.publish()
            },
        )
    }
    if (confirmRevoke && state.share != null) {
        ConfirmDialog(
            title = stringResource(Res.string.session_share_revoke_title),
            message = stringResource(Res.string.session_share_revoke_message),
            confirmLabel = stringResource(Res.string.session_share_revoke_confirm),
            danger = true,
            enabled = !state.busy,
            onDismiss = { confirmRevoke = false },
            onConfirm = {
                confirmRevoke = false
                controller.revoke()
            },
        )
    }
}

@Composable
private fun SessionShareFormPhase(
    controller: SessionShareController,
    state: SessionShareState,
    modifier: Modifier = Modifier,
    onCopyLink: (String) -> Unit,
    onOpenLink: (String) -> Unit,
    onRevokeRequest: () -> Unit,
    onGenerate: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val scroll = rememberScrollState()
    val published = state.share?.takeIf { it.state == "published" && !it.url.isNullOrBlank() }
    val operation = state.share?.operation
    val actions = state.actions

    Column(modifier.fillMaxWidth().verticalScroll(scroll)) {
        if (state.draftBusy) {
            Box(Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset / 2)) {
                SessionShareProgressLine(state.draftStage)
            }
        }
        state.error?.takeIf { it.isNotBlank() }?.let { error ->
            SheetNotice(error, SettingsNoticeKind.ERROR)
        } ?: state.error?.let {
            SheetNotice(stringResource(Res.string.session_share_generic_error), SettingsNoticeKind.ERROR)
        }
        state.blockerText?.let { blocker ->
            SheetNotice(blocker, SettingsNoticeKind.INFO)
        }
        state.capability?.takeIf { !it.available }?.let { capability ->
            SheetNotice(capabilityText(capability), SettingsNoticeKind.INFO)
        }

        published?.let { share ->
            PublishedShareCard(share, onCopyLink, onOpenLink)
        }

        if (operation != null) {
            Box(Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset / 2)) {
                OperationLine(operation)
            }
        }

        ScopeGroup(state, controller)

        if (state.selectionMode == "selected") {
            TurnsGroup(state, controller)
        }

        ExpiryGroup(state, controller)

        if (state.ownerName != null || state.ownerAvatarUrl != null) {
            ToggleRow(
                label = stringResource(Res.string.session_share_author),
                on = state.author,
                onToggle = controller::setAuthor,
                enabled = !state.busy,
            )
        }

        Row(
            Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset / 2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(RiffetIcons.Shield, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(15.dp))
            Text(
                stringResource(Res.string.session_share_privacy_note),
                style = typography.caption,
                color = colors.fg3,
            )
        }
    }

    // Pinned footer: the primary action never scrolls away.
    Column(
        Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset),
        verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
    ) {
        if (operation == "uncertain" && actions != null) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                RiffetTextButton(
                    onClick = controller::reconcile,
                    enabled = actions.reconcile && !state.busy,
                    modifier = Modifier.weight(1f),
                ) { Text(stringResource(Res.string.session_share_reconcile)) }
                RiffetButton(
                    text = stringResource(Res.string.session_share_retry),
                    onClick = controller::retry,
                    enabled = actions.retry && !state.busy,
                    modifier = Modifier.weight(1f),
                )
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2), verticalAlignment = Alignment.CenterVertically) {
            if (actions?.remove == true && state.share != null) {
                RiffetTextButton(
                    onClick = onRevokeRequest,
                    danger = true,
                    enabled = !state.busy,
                ) { Text(stringResource(Res.string.session_share_revoke)) }
            }
            Spacer(Modifier.weight(1f))
            RiffetButton(
                text = when {
                    state.draftBusy -> shareProgressLabel(state.draftStage) ?: stringResource(Res.string.session_share_checking_login)
                    published != null -> stringResource(Res.string.session_share_update)
                    else -> stringResource(Res.string.session_share_generate)
                },
                onClick = onGenerate,
                primary = true,
                enabled = canGenerate(state),
            )
        }
    }
}

private fun canGenerate(state: SessionShareState): Boolean {
    if (state.draftBusy || state.busy) return false
    if (state.actions?.preview != true) return false
    return state.selectionMode != "selected" || (state.turnsLoading.not() && state.turnsError == null && state.selectedTurnIds.isNotEmpty())
}

@Composable
private fun capabilityText(capability: ShareCapability): String = when (capability.reason) {
    "missing_cli" -> stringResource(Res.string.session_share_reason_missing_cli)
    "unsupported_cli" -> stringResource(Res.string.session_share_reason_unsupported_cli)
    "login_required" -> stringResource(Res.string.session_share_reason_login_required)
    "permission_denied" -> stringResource(Res.string.session_share_reason_permission_denied)
    else -> capability.message?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.session_share_reason_unavailable)
}

@Composable
private fun OperationLine(operation: String) {
    val colors = LocalRiffetColors.current
    val text = when (operation) {
        "publishing" -> stringResource(Res.string.session_share_operation_publishing)
        "removing" -> stringResource(Res.string.session_share_operation_removing)
        else -> stringResource(Res.string.session_share_operation_uncertain)
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (operation != "uncertain") Spinner(14.dp)
        Text(text, style = LocalRiffetTypography.current.caption, color = colors.fg3)
    }
}

@Composable
private fun PublishedShareCard(
    share: SessionShare,
    onCopy: (String) -> Unit,
    onOpen: (String) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val surfaces = LocalRiffetSurfaces.current
    val metrics = LocalInterfaceStyle.current.metrics
    val url = share.url.orEmpty()
    val cardShape = RoundedCornerShape(metrics.groupRadius)
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = SheetInset, vertical = metrics.controlInset / 2)
            .clip(cardShape)
            .background(materialContentBackground(surfaces.groupedPage))
            .padding(metrics.rowPadding),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        SelectionContainer {
            Text(url, style = typography.bodySmall, color = colors.accent, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
        val meta = listOfNotNull(
            share.expiresAt?.let { formatDateTime(it)?.let { date -> stringResource(Res.string.session_share_expires_at, date) } },
            share.capturedAt?.let { formatDateTime(it)?.let { date -> stringResource(Res.string.session_share_captured_at, date) } },
            share.publisher?.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        if (meta.isNotBlank()) {
            Text(meta, style = typography.caption, color = colors.fg3)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
            RiffetTextButton(onClick = { onCopy(url) }) { Text(stringResource(Res.string.session_share_copy)) }
            RiffetTextButton(onClick = { onOpen(url) }) { Text(stringResource(Res.string.session_share_open_link)) }
        }
    }
}

@Composable
private fun ScopeGroup(state: SessionShareState, controller: SessionShareController) {
    val metrics = LocalInterfaceStyle.current.metrics
    val options = listOf(
        "all" to stringResource(Res.string.session_share_scope_all),
        "recent" to stringResource(Res.string.session_share_scope_recent),
        "selected" to stringResource(Res.string.session_share_scope_selected),
    )
    SectionLabel(stringResource(Res.string.session_share_scope), strong = true)
    Column(Modifier.fillMaxWidth().selectableGroup()) {
        options.forEach { (mode, label) ->
            OptionRow(
                label = label,
                selected = state.selectionMode == mode,
                onClick = { if (!state.busy) controller.setSelectionMode(mode) },
            )
        }
    }
    if (state.selectionMode == "recent") {
        val counts = listOf(5, 10, 20, 50)
        val items = counts.map { count -> ChipItem(count.toString(), stringResource(Res.string.session_share_turns, count)) }
        ChipRow(
            items = items,
            selected = state.recentCount.toString(),
            onSelect = { key -> if (!state.busy) key.toIntOrNull()?.let(controller::setRecentCount) },
            contentPadding = PaddingValues(horizontal = SheetInset, vertical = metrics.controlInset / 2),
        )
    }
}

@Composable
private fun ExpiryGroup(state: SessionShareState, controller: SessionShareController) {
    val metrics = LocalInterfaceStyle.current.metrics
    val days = listOf(7, 30, 90, 365)
    val items = days.map { day -> ChipItem(day.toString(), stringResource(Res.string.session_share_days, day)) }
    SectionLabel(stringResource(Res.string.session_share_expiry), strong = true)
    ChipRow(
        items = items,
        selected = state.expiryDays.toString(),
        onSelect = { key -> if (!state.busy) key.toIntOrNull()?.let(controller::setExpiryDays) },
        contentPadding = PaddingValues(horizontal = SheetInset, vertical = metrics.controlInset / 2),
    )
}

@Composable
private fun TurnsGroup(state: SessionShareState, controller: SessionShareController) {
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val cardShape = RoundedCornerShape(metrics.groupRadius)
    Row(
        Modifier
            .fillMaxWidth()
            .padding(
                start = SheetInset,
                end = (SheetInset - metrics.controlInset / 2).coerceAtLeast(0.dp),
                top = metrics.rowPadding,
                bottom = metrics.controlInset / 3,
            ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = stringResource(Res.string.session_share_selected_count, state.selectedTurnIds.size),
            style = typography.footnote,
            color = colors.fg,
            fontWeight = EmphasisWeight,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        val allSelected = state.turns.isNotEmpty() && state.selectedTurnIds.size == state.turns.size
        RiffetTextButton(
            onClick = { if (allSelected) controller.clearTurns() else controller.selectAllTurns() },
            enabled = !state.turnsLoading && state.turns.isNotEmpty(),
        ) {
            Text(stringResource(if (allSelected) Res.string.session_share_clear else Res.string.session_share_select_all))
        }
    }
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = SheetInset)
            .clip(cardShape)
            .background(materialContentBackground(surfaces.groupedPage)),
    ) {
        when {
            state.turnsLoading -> Row(
                Modifier.fillMaxWidth().padding(metrics.rowPadding),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Spinner(14.dp)
                Text(stringResource(Res.string.session_share_turns_loading), style = typography.bodySmall, color = colors.fg3)
            }
            state.turnsError != null -> Row(
                Modifier.fillMaxWidth().padding(metrics.rowPadding),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val turnsErrorText = state.turnsError?.takeIf { it.isNotBlank() }
                    ?: stringResource(Res.string.session_share_generic_error)
                Text(turnsErrorText, style = typography.bodySmall, color = colors.danger, modifier = Modifier.weight(1f))
                RiffetTextButton(onClick = controller::loadTurns) { Text(stringResource(Res.string.session_share_retry)) }
            }
            state.turns.isEmpty() -> Text(
                stringResource(Res.string.session_share_turns_empty),
                style = typography.bodySmall,
                color = colors.fg3,
                modifier = Modifier.padding(metrics.rowPadding),
            )
            else -> Column(
                Modifier.fillMaxWidth().heightIn(max = 240.dp).verticalScroll(rememberScrollState()),
            ) {
                state.turns.forEach { turn ->
                    val checked = turn.id in state.selectedTurnIds
                    Row(
                        Modifier.fillMaxWidth().clickable(enabled = !state.busy) { controller.toggleTurn(turn.id, !checked) }
                            .padding(horizontal = metrics.rowPadding, vertical = 10.dp),
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        RiffetCheckbox(checked = checked, onCheckedChange = { controller.toggleTurn(turn.id, it) }, enabled = !state.busy)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                turn.text.takeIf { it.isNotBlank() } ?: stringResource(Res.string.session_share_no_text),
                                style = typography.bodySmall,
                                color = colors.fg,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            formatDateTime(turn.createdAt)?.let { time ->
                                Text(time, style = typography.caption, color = colors.fg3)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SessionSharePreviewScreen(
    sessionTitle: String,
    controller: SessionShareController,
    state: SessionShareState,
    onBack: () -> Unit,
    onClose: () -> Unit,
    onPublishRequest: () -> Unit,
) {
    val surfaces = LocalRiffetSurfaces.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val draft = state.draft ?: return
    val warnings = remember(draft.id, draft.warningRefs) { draft.localizedWarnings() }
    val captured = formatDateTime(draft.capturedAt)

    Dialog(
        onDismissRequest = onBack,
        properties = viewerDialogProperties(),
    ) {
        RiffetMaterialWindow {
            CompositionLocalProvider(LocalTabMenu provides null) {
                Column(
                    Modifier
                        .fillMaxSize()
                        .background(surfaces.page),
                ) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .background(surfaces.page)
                            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)),
                    ) {
                        PageTopBar(
                            title = stringResource(Res.string.session_share_preview_title),
                            subtitle = sessionTitle,
                            onBack = onBack,
                            actions = {
                                PageBarAction(
                                    icon = RiffetIcons.Close,
                                    description = stringResource(Res.string.pickers_close),
                                    onClick = onClose,
                                    enabled = !state.busy,
                                )
                            },
                        )
                    }

                    state.error?.let { err ->
                        SheetNotice(
                            err.takeIf { it.isNotBlank() } ?: stringResource(Res.string.session_share_generic_error),
                            SettingsNoticeKind.ERROR,
                        )
                    }

                    if (captured != null || warnings.isNotEmpty()) {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
                                .padding(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            captured?.let {
                                Text(stringResource(Res.string.session_share_captured_at, it), style = typography.caption, color = colors.fg3)
                            }
                            warnings.forEach { warning ->
                                Text(warning, style = typography.caption, color = colors.warning)
                            }
                        }
                    }

                    SessionSharePreviewPane(
                        api = controller.api,
                        draft = draft,
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f)
                            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
                    )

                    Row(
                        Modifier
                            .fillMaxWidth()
                            .background(surfaces.page)
                            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal))
                            .padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
                        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RiffetTextButton(onClick = onBack, enabled = !state.busy) {
                            Text(stringResource(Res.string.session_share_back))
                        }
                        Spacer(Modifier.weight(1f))
                        if (state.actions?.publish == true) {
                            RiffetButton(
                                text = when {
                                    state.busy -> stringResource(Res.string.session_share_publishing)
                                    state.share?.state == "published" -> stringResource(Res.string.session_share_publish_update)
                                    else -> stringResource(Res.string.session_share_publish)
                                },
                                onClick = onPublishRequest,
                                primary = true,
                                enabled = !state.busy,
                            )
                        } else {
                            RiffetTextButton(onClick = { controller.refreshStatus(true) }) {
                                Text(stringResource(Res.string.session_share_refresh))
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Each draft gets its own reader and isolated resource loader. */
@Composable
private fun SessionSharePreviewPane(api: RiffetApi, draft: ShareDraft, modifier: Modifier = Modifier) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    var loaded by remember(draft.id) { mutableStateOf(false) }
    var failed by remember(draft.id) { mutableStateOf(false) }
    var reloadToken by remember(draft.id) { mutableIntStateOf(0) }

    Box(modifier.background(LocalRiffetSurfaces.current.page)) {
        androidx.compose.runtime.key(api, draft.id, reloadToken) {
            SessionSharePreview(
                api = api,
                draftId = draft.id,
                reloadToken = reloadToken,
                modifier = Modifier.fillMaxSize(),
                onLoaded = { loaded = true },
                onError = { failed = true },
            )
        }
        if (!loaded && !failed) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Spinner(18.dp)
                    Text(stringResource(Res.string.session_share_preview_loading), style = typography.bodySmall, color = colors.fg3)
                }
            }
        }
        if (failed) {
            Column(Modifier.fillMaxSize().padding(20.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
                Text(stringResource(Res.string.session_share_preview_failed), style = typography.body, color = colors.fg3)
                Spacer(Modifier.height(8.dp))
                RiffetTextButton(onClick = { loaded = false; failed = false; reloadToken++ }) { Text(stringResource(Res.string.session_share_retry)) }
            }
        }
    }
}

/** Progress stage label for the draft generation line. */
@Composable
internal fun shareProgressLabel(stage: String?): String? = when (stage) {
    "auth" -> stringResource(Res.string.session_share_progress_auth)
    "history" -> stringResource(Res.string.session_share_progress_history)
    "assets" -> stringResource(Res.string.session_share_progress_assets)
    "resources" -> stringResource(Res.string.session_share_progress_resources)
    "finalizing" -> stringResource(Res.string.session_share_progress_finalizing)
    else -> null
}

/** The draft phase's progress line is rendered by the sheet while generation runs from the form. */
@Composable
fun SessionShareProgressLine(stage: String?) {
    val label = shareProgressLabel(stage) ?: stringResource(Res.string.session_share_checking_login)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Spinner(16.dp)
        Text(label, style = LocalRiffetTypography.current.bodySmall, color = LocalRiffetColors.current.fg3)
    }
}

@Composable
internal expect fun SessionSharePreview(
    api: RiffetApi,
    draftId: String,
    reloadToken: Int,
    modifier: Modifier = Modifier,
    onLoaded: () -> Unit,
    onError: (String) -> Unit,
)
