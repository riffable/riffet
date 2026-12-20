package riffet.ui.mail

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.MailAccount
import riffet.contracts.MailDraft
import riffet.contracts.MailDraftInput
import riffet.contracts.MailFolder
import riffet.contracts.MailMessage
import riffet.contracts.MailMessageSummary
import riffet.contracts.display
import riffet.contracts.shortName
import riffet.shared.PluginDescriptor
import riffet.shared.RiffetApi
import riffet.shared.createAppPreferences
import riffet.ui.design.ChipButton
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.EmptyState
import riffet.ui.design.GroupField
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.Notice
import riffet.ui.design.NoticeKind
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetIconButton
import riffet.ui.design.RiffetSearchField
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.ToggleChip
import riffet.ui.gesture.horizontalSwipeChild
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.PageBarAction
import riffet.ui.page.PageBarProgress
import riffet.ui.page.PageHost
import riffet.ui.page.PageStack
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.plus
import riffet.ui.preview.PlatformHtmlPreview
import riffet.ui.preview.htmlPreviewDocument
import riffet.ui.preview.htmlPreviewSupported
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.extensions.CenteredSpinner
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.timeline.StatusDot
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.mail_archive
import riffet_mobile.shared.generated.resources.mail_attachments
import riffet_mobile.shared.generated.resources.mail_attachments_hint
import riffet_mobile.shared.generated.resources.mail_body
import riffet_mobile.shared.generated.resources.mail_cc
import riffet_mobile.shared.generated.resources.mail_clear_search
import riffet_mobile.shared.generated.resources.mail_compose
import riffet_mobile.shared.generated.resources.mail_compose_forward
import riffet_mobile.shared.generated.resources.mail_compose_reply
import riffet_mobile.shared.generated.resources.mail_compose_reply_all
import riffet_mobile.shared.generated.resources.mail_delete_draft
import riffet_mobile.shared.generated.resources.mail_delete_draft_confirm_title
import riffet_mobile.shared.generated.resources.mail_draft_saved
import riffet_mobile.shared.generated.resources.mail_draft_untitled
import riffet_mobile.shared.generated.resources.mail_empty_drafts
import riffet_mobile.shared.generated.resources.mail_empty_search
import riffet_mobile.shared.generated.resources.mail_empty_title
import riffet_mobile.shared.generated.resources.mail_filter_unread
import riffet_mobile.shared.generated.resources.mail_flag
import riffet_mobile.shared.generated.resources.mail_folder_archive
import riffet_mobile.shared.generated.resources.mail_folder_draft
import riffet_mobile.shared.generated.resources.mail_folder_flagged
import riffet_mobile.shared.generated.resources.mail_folder_inbox
import riffet_mobile.shared.generated.resources.mail_folder_sent
import riffet_mobile.shared.generated.resources.mail_folder_spam
import riffet_mobile.shared.generated.resources.mail_folder_trash
import riffet_mobile.shared.generated.resources.mail_forward
import riffet_mobile.shared.generated.resources.mail_has_attachments
import riffet_mobile.shared.generated.resources.mail_html_view
import riffet_mobile.shared.generated.resources.mail_load_more
import riffet_mobile.shared.generated.resources.mail_login_required
import riffet_mobile.shared.generated.resources.mail_no_account_body
import riffet_mobile.shared.generated.resources.mail_no_account_title
import riffet_mobile.shared.generated.resources.mail_no_subject
import riffet_mobile.shared.generated.resources.mail_open_external
import riffet_mobile.shared.generated.resources.mail_open_settings
import riffet_mobile.shared.generated.resources.mail_receipt_confirm_title
import riffet_mobile.shared.generated.resources.mail_receipt_decline
import riffet_mobile.shared.generated.resources.mail_receipt_requested
import riffet_mobile.shared.generated.resources.mail_receipt_send
import riffet_mobile.shared.generated.resources.mail_recipients_hint
import riffet_mobile.shared.generated.resources.mail_recipients_required
import riffet_mobile.shared.generated.resources.mail_refresh
import riffet_mobile.shared.generated.resources.mail_reply
import riffet_mobile.shared.generated.resources.mail_reply_all
import riffet_mobile.shared.generated.resources.mail_risk_tag
import riffet_mobile.shared.generated.resources.mail_risk_warning
import riffet_mobile.shared.generated.resources.mail_save_draft
import riffet_mobile.shared.generated.resources.mail_search_placeholder
import riffet_mobile.shared.generated.resources.mail_send
import riffet_mobile.shared.generated.resources.mail_send_confirm_message
import riffet_mobile.shared.generated.resources.mail_send_confirm_title
import riffet_mobile.shared.generated.resources.mail_sent
import riffet_mobile.shared.generated.resources.mail_settings
import riffet_mobile.shared.generated.resources.mail_subject
import riffet_mobile.shared.generated.resources.mail_text_view
import riffet_mobile.shared.generated.resources.mail_title
import riffet_mobile.shared.generated.resources.mail_to
import riffet_mobile.shared.generated.resources.mail_trash
import riffet_mobile.shared.generated.resources.mail_trash_confirm_action
import riffet_mobile.shared.generated.resources.mail_trash_confirm_title
import riffet_mobile.shared.generated.resources.mail_unavailable
import riffet_mobile.shared.generated.resources.mail_unflag
import riffet_mobile.shared.generated.resources.settings_retry

private sealed interface MailRoute {
    data object List : MailRoute
    data class Thread(val summary: MailMessageSummary) : MailRoute
    data class Compose(val seed: MailComposeSeed) : MailRoute
}

/**
 * Native mobile Mail workbench backed by `/api/mail` (`contributes.mailProviders`).
 * Defaults to the message list with a top-right settings action opening the plugin's
 * own settings/diagnostics page.
 */
@Composable
internal fun MailScreen(
    api: RiffetApi,
    plugin: PluginDescriptor?,
    pluginId: String?,
    onBack: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val preferences = remember { createAppPreferences() }
    val controller = remember(api, pluginId, scope, preferences) { MailController(api, scope, pluginId, preferences) }
    val state by controller.state.collectAsStateWhileShown()
    val snackbar = LocalRiffetSnackbar.current
    val failed = stringResource(Res.string.app_operation_failed)

    LaunchedEffect(controller) { controller.loadInitial() }
    LaunchedEffect(state.notice) {
        val message = state.notice ?: return@LaunchedEffect
        snackbar?.show(message.ifBlank { failed })
        controller.consumeNotice()
    }

    val genericTitle = stringResource(Res.string.mail_title)
    val pageTitle = remember(plugin, state.providers, state.activeAccount, pluginId, genericTitle) {
        when {
            plugin != null && plugin.hasMailProviders -> plugin.mailProviderTitle
            pluginId != null -> state.providers.firstOrNull { it.pluginId == pluginId }?.shownTitle() ?: genericTitle
            state.providers.size == 1 -> state.providers.first().shownTitle()
            else -> genericTitle
        }
    }

    val stack = remember(api, pluginId) { PageStack<MailRoute>(MailRoute.List) }
    PageHost(stack) { route, back ->
        when (route) {
            MailRoute.List -> MailListView(
                title = pageTitle,
                state = state,
                controller = controller,
                onBack = onBack,
                onOpenSettings = onOpenSettings,
                onOpenMessage = { summary ->
                    controller.openDetail(summary)
                    stack.push(MailRoute.Thread(summary))
                },
                onOpenDraft = { draft ->
                    stack.push(MailRoute.Compose(MailComposeSeed.fromDraft(draft)))
                },
                onCompose = {
                    stack.push(MailRoute.Compose(MailComposeSeed()))
                },
            )
            is MailRoute.Thread -> MailThreadView(
                summary = route.summary,
                state = state,
                controller = controller,
                onBack = back,
                onRetry = { controller.openDetail(route.summary) },
                onReply = { message, replyAll ->
                    stack.push(MailRoute.Compose(MailComposeSeed.reply(message, replyAll, state.activeAccount?.email)))
                },
                onForward = { message ->
                    stack.push(MailRoute.Compose(MailComposeSeed.forward(message)))
                },
                onRemoved = { stack.pop() },
            )
            is MailRoute.Compose -> MailComposeView(
                seed = route.seed,
                controller = controller,
                busy = state.actionBusy,
                onBack = back,
                onFinished = { stack.pop() },
            )
        }
    }
}

@Composable
private fun MailListView(
    title: String,
    state: MailUiState,
    controller: MailController,
    onBack: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenMessage: (MailMessageSummary) -> Unit,
    onOpenDraft: (MailDraft) -> Unit,
    onCompose: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val failed = stringResource(Res.string.app_operation_failed)
    val account = state.activeAccount
    val isReady = account?.status == "ready"
    val now = remember(state.messages, state.drafts) { platformNowMillis() }

    RiffetPageScaffold(
        solidTopBar = true,
        topBar = {
            PageTopBar(
                title = title,
                subtitle = account?.email?.takeIf { it.isNotBlank() },
                onBack = onBack,
                actions = {
                    if (isReady) {
                        PageBarAction(RiffetIcons.FilePenLine, stringResource(Res.string.mail_compose), onCompose)
                    }
                    if (state.loadingState || state.refreshingList || (state.loadingList && state.messages.isEmpty() && state.drafts.isEmpty())) {
                        PageBarProgress()
                    } else {
                        PageBarAction(RiffetIcons.Refresh, stringResource(Res.string.mail_refresh), controller::refresh)
                    }
                    PageBarAction(RiffetIcons.Settings, stringResource(Res.string.mail_settings), onOpenSettings)
                },
            )
        },
    ) { insets ->
        Column(Modifier.fillMaxSize().padding(insets)) {
            when {
                state.loadingState && state.accounts.isEmpty() -> CenteredSpinner()
                state.stateError != null && state.accounts.isEmpty() -> Box(Modifier.fillMaxWidth().padding(metrics.pageInset)) {
                    Notice(
                        message = state.stateError.ifBlank { failed },
                        kind = NoticeKind.ERROR,
                        action = stringResource(Res.string.settings_retry),
                        onAction = controller::loadInitial,
                    )
                }
                state.accounts.isEmpty() -> EmptyState(
                    icon = RiffetIcons.Inbox,
                    title = stringResource(Res.string.mail_no_account_title),
                    message = stringResource(Res.string.mail_no_account_body),
                    actions = {
                        RiffetButton(
                            text = stringResource(Res.string.mail_open_settings),
                            primary = true,
                            onClick = onOpenSettings,
                        )
                    },
                )
                else -> {
                    if (state.accounts.size > 1) {
                        AccountChipStrip(
                            accounts = state.accounts,
                            activeId = state.activeAccountId,
                            onSelect = controller::selectAccount,
                        )
                    }
                    if (account != null && !isReady) {
                        Box(Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset)) {
                            Notice(
                                message = account.statusMessage?.takeIf { it.isNotBlank() }
                                    ?: if (account.status == "login_required") stringResource(Res.string.mail_login_required)
                                    else stringResource(Res.string.mail_unavailable),
                                kind = NoticeKind.WARNING,
                                action = stringResource(Res.string.mail_open_settings),
                                onAction = onOpenSettings,
                            )
                        }
                    } else {
                        val focusManager = LocalFocusManager.current
                        Box(Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2)) {
                            RiffetSearchField(
                                query = state.searchQuery,
                                onQueryChange = controller::updateSearchQuery,
                                placeholder = stringResource(Res.string.mail_search_placeholder),
                                clearDescription = stringResource(Res.string.mail_clear_search),
                            )
                        }
                        if (state.searchQuery.trim() != state.appliedQuery && state.searchQuery.isNotBlank()) {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset),
                                horizontalArrangement = Arrangement.End,
                            ) {
                                RiffetTextButton(onClick = {
                                    focusManager.clearFocus()
                                    controller.submitSearch()
                                }) {
                                    Text(stringResource(Res.string.mail_search_placeholder))
                                }
                            }
                        }
                        FilterChipStrip(state = state, controller = controller)
                        state.listError?.let { error ->
                            Box(Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2)) {
                                Notice(
                                    message = error.ifBlank { failed },
                                    kind = NoticeKind.ERROR,
                                    action = stringResource(Res.string.settings_retry),
                                    onAction = controller::refresh,
                                )
                            }
                        }
                        PullToRefreshBox(
                            isRefreshing = state.refreshingList || (state.loadingList && (state.messages.isNotEmpty() || state.drafts.isNotEmpty())),
                            onRefresh = controller::refresh,
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        ) {
                            when {
                                state.loadingList && state.messages.isEmpty() && state.drafts.isEmpty() -> CenteredSpinner()
                                state.bucket == MailBucket.DRAFTS -> DraftListContent(
                                    drafts = state.drafts,
                                    hasMore = state.hasMore,
                                    loadingMore = state.loadingMore,
                                    now = now,
                                    onOpenDraft = onOpenDraft,
                                    onLoadMore = controller::loadMore,
                                )
                                state.messages.isEmpty() -> EmptyState(
                                    icon = RiffetIcons.Inbox,
                                    title = if (state.appliedQuery.isNotEmpty()) null else stringResource(Res.string.mail_empty_title),
                                    message = if (state.appliedQuery.isNotEmpty()) stringResource(Res.string.mail_empty_search) else null,
                                )
                                else -> LazyColumn(
                                    modifier = Modifier.fillMaxSize(),
                                    contentPadding = PaddingValues(bottom = metrics.sectionGap * 2),
                                ) {
                                    items(state.messages, key = { it.id }) { msg ->
                                        MailMessageRow(
                                            message = msg,
                                            now = now,
                                            onClick = { onOpenMessage(msg) },
                                            onToggleFlag = { controller.toggleFlag(msg.id, msg.flagged) },
                                        )
                                        HorizontalDivider(
                                            color = colors.lineSoft,
                                            thickness = metrics.hairlineWidth,
                                            modifier = Modifier.padding(start = metrics.pageInset + metrics.rowPadding),
                                        )
                                    }
                                    if (state.hasMore) {
                                        item(key = "load-more") {
                                            Box(
                                                Modifier.fillMaxWidth().padding(vertical = metrics.rowPadding),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                RiffetButton(
                                                    text = stringResource(Res.string.mail_load_more),
                                                    enabled = !state.loadingMore,
                                                    onClick = controller::loadMore,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AccountChipStrip(
    accounts: List<MailAccount>,
    activeId: String?,
    onSelect: (String) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    LazyRow(
        modifier = Modifier.fillMaxWidth().horizontalSwipeChild(),
        contentPadding = PaddingValues(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
    ) {
        items(accounts, key = { it.id }) { account ->
            ChipButton(
                label = account.email.ifBlank { account.displayName.orEmpty() },
                active = account.id == activeId,
                trailingIcon = null,
                onClick = { onSelect(account.id) },
            )
        }
    }
}

@Composable
private fun FilterChipStrip(state: MailUiState, controller: MailController) {
    val metrics = LocalInterfaceStyle.current.metrics
    val flaggedLabel = stringResource(Res.string.mail_folder_flagged)
    val draftsLabel = stringResource(Res.string.mail_folder_draft)
    val unreadLabel = stringResource(Res.string.mail_filter_unread)
    val customLabels = remember(state.labels) {
        state.labels.filter { it.system == null }
    }
    val hasDraftFolder = remember(state.folders) {
        state.folders.any { it.system == "draft" }
    }
    val listState = rememberLazyListState()
    var hadFolders by remember(state.activeAccountId) { mutableStateOf(state.folders.isNotEmpty()) }
    LaunchedEffect(state.activeAccountId, state.folders.isNotEmpty()) {
        if (!hadFolders && state.folders.isNotEmpty()) {
            hadFolders = true
            listState.scrollToItem(0)
        }
    }
    if (state.folders.isEmpty() && state.labels.isEmpty() && (state.loadingList || state.refreshingList)) {
        // Reserve chip-strip height while initial folders load so trailing items do not anchor the LazyRow to the end.
        Spacer(Modifier.fillMaxWidth().height(metrics.chipHeight + metrics.controlInset))
        return
    }
    LazyRow(
        state = listState,
        modifier = Modifier.fillMaxWidth().horizontalSwipeChild(),
        contentPadding = PaddingValues(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
    ) {
        items(state.folders, key = { "f:${it.id}" }) { folder ->
            val label = folderDisplayLabel(folder)
            val text = folder.unreadCount?.takeIf { it > 0 }?.let { "$label ($it)" } ?: label
            ChipButton(
                label = text,
                active = state.bucket == MailBucket.FOLDER && folder.matchesId(state.activeFolderId),
                trailingIcon = null,
                onClick = {
                    if (folder.system == "draft") controller.selectDrafts()
                    else controller.selectFolder(folder.id)
                },
            )
        }
        item(key = "flagged") {
            ChipButton(
                label = flaggedLabel,
                active = state.bucket == MailBucket.FLAGGED,
                trailingIcon = null,
                onClick = controller::selectFlagged,
            )
        }
        if (!hasDraftFolder) {
            item(key = "drafts") {
                ChipButton(
                    label = draftsLabel,
                    active = state.bucket == MailBucket.DRAFTS,
                    trailingIcon = null,
                    onClick = controller::selectDrafts,
                )
            }
        }
        items(customLabels, key = { "l:${it.id}" }) { label ->
            val text = label.unreadCount?.takeIf { it > 0 }?.let { "${label.name} ($it)" } ?: label.name
            ChipButton(
                label = text,
                active = state.bucket == MailBucket.LABEL && state.activeLabelId == label.id,
                trailingIcon = null,
                onClick = { controller.selectLabel(label.id) },
            )
        }
        if (state.bucket != MailBucket.DRAFTS) {
            item(key = "unread-toggle") {
                ToggleChip(
                    label = unreadLabel,
                    selected = state.unreadOnly,
                    onToggle = { controller.toggleUnreadOnly() },
                )
            }
        }
    }
}

@Composable
private fun folderDisplayLabel(folder: MailFolder): String {
    if (folder.name.isNotBlank()) return folder.name
    return when (folder.system) {
        "inbox" -> stringResource(Res.string.mail_folder_inbox)
        "sent" -> stringResource(Res.string.mail_folder_sent)
        "draft" -> stringResource(Res.string.mail_folder_draft)
        "archive" -> stringResource(Res.string.mail_folder_archive)
        "trash" -> stringResource(Res.string.mail_folder_trash)
        "spam" -> stringResource(Res.string.mail_folder_spam)
        else -> folder.id
    }
}

@Composable
private fun MailMessageRow(
    message: MailMessageSummary,
    now: Long,
    onClick: () -> Unit,
    onToggleFlag: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val sender = message.from.shortName().ifBlank { message.from.email }
    val subject = message.subject.ifBlank { stringResource(Res.string.mail_no_subject) }
    val timeLabel = relativeTimeLabel(message.date, now).orEmpty()

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(
                start = metrics.pageInset,
                end = metrics.controlInset / 2,
                top = metrics.rowPadding * 3 / 4,
                bottom = metrics.rowPadding * 3 / 4,
            ),
        verticalAlignment = Alignment.Top,
    ) {
        Box(
            Modifier.width(metrics.controlInset).padding(top = metrics.controlInset / 2),
            contentAlignment = Alignment.CenterStart,
        ) {
            if (message.unread) {
                StatusDot(colors.accent, metrics.controlInset / 2)
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(metrics.hairlineWidth * 2)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = sender,
                    style = type.row.copy(fontWeight = if (message.unread) EmphasisWeight else FontWeight.Normal),
                    color = if (message.unread) colors.fg else colors.fg2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (timeLabel.isNotEmpty()) {
                    Text(
                        text = timeLabel,
                        style = type.caption,
                        color = if (message.unread) colors.accent else colors.fg3,
                        maxLines = 1,
                        modifier = Modifier.padding(start = metrics.controlInset / 2),
                    )
                }
            }
            Text(
                text = subject,
                style = type.bodySmall.copy(fontWeight = if (message.unread) EmphasisWeight else FontWeight.Normal),
                color = colors.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (message.snippet.isNotBlank()) {
                Text(
                    text = message.snippet,
                    style = type.bodySmall,
                    color = colors.fg3,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (message.risk != null || message.hasAttachments) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (message.risk != null) {
                        Text(
                            text = stringResource(Res.string.mail_risk_tag),
                            style = type.caption,
                            color = if (message.risk == "danger") colors.danger else colors.warning,
                        )
                    }
                    if (message.hasAttachments) {
                        Text(
                            text = stringResource(Res.string.mail_has_attachments),
                            style = type.caption,
                            color = colors.fg3,
                        )
                    }
                }
            }
        }
        RiffetIconButton(onClick = onToggleFlag) {
            Icon(
                imageVector = if (message.flagged) RiffetIcons.StarFilled else RiffetIcons.Star,
                contentDescription = stringResource(if (message.flagged) Res.string.mail_unflag else Res.string.mail_flag),
                tint = if (message.flagged) colors.warning else colors.fg4,
                modifier = Modifier.size(metrics.smallIconSize),
            )
        }
    }
}

@Composable
private fun DraftListContent(
    drafts: List<MailDraft>,
    hasMore: Boolean,
    loadingMore: Boolean,
    now: Long,
    onOpenDraft: (MailDraft) -> Unit,
    onLoadMore: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    if (drafts.isEmpty()) {
        EmptyState(
            message = null,
            icon = RiffetIcons.FilePenLine,
            title = stringResource(Res.string.mail_empty_drafts),
        )
        return
    }
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(bottom = metrics.sectionGap * 2),
    ) {
        items(drafts, key = { it.id }) { draft ->
            val timeLabel = relativeTimeLabel(draft.updatedAt, now).orEmpty()
            val recipients = draft.to.joinToString(", ") { it.shortName() }.ifBlank { "—" }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { onOpenDraft(draft) }
                    .padding(horizontal = metrics.pageInset, vertical = metrics.rowPadding * 3 / 4),
                verticalArrangement = Arrangement.spacedBy(metrics.hairlineWidth * 2),
            ) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = recipients,
                        style = type.row,
                        color = colors.fg2,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (timeLabel.isNotEmpty()) {
                        Text(text = timeLabel, style = type.caption, color = colors.fg3, maxLines = 1)
                    }
                }
                Text(
                    text = draft.subject.ifBlank { stringResource(Res.string.mail_draft_untitled) },
                    style = type.bodySmall.copy(fontWeight = EmphasisWeight),
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                draft.bodyText?.trim()?.takeIf { it.isNotEmpty() }?.let { snippet ->
                    Text(
                        text = snippet,
                        style = type.bodySmall,
                        color = colors.fg3,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            HorizontalDivider(
                color = colors.lineSoft,
                thickness = metrics.hairlineWidth,
                modifier = Modifier.padding(start = metrics.pageInset),
            )
        }
        if (hasMore) {
            item(key = "drafts-load-more") {
                Box(Modifier.fillMaxWidth().padding(vertical = metrics.rowPadding), contentAlignment = Alignment.Center) {
                    RiffetButton(
                        text = stringResource(Res.string.mail_load_more),
                        enabled = !loadingMore,
                        onClick = onLoadMore,
                    )
                }
            }
        }
    }
}

@Composable
private fun MailThreadView(
    summary: MailMessageSummary,
    state: MailUiState,
    controller: MailController,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onReply: (MailMessage, Boolean) -> Unit,
    onForward: (MailMessage) -> Unit,
    onRemoved: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val type = LocalRiffetTypography.current
    val uriHandler = LocalUriHandler.current
    val failed = stringResource(Res.string.app_operation_failed)

    val messages = state.detailMessages
    val latest = messages.lastOrNull()
    val flagged = latest?.flagged ?: summary.flagged
    val subject = state.detailSubject.ifBlank { summary.subject }.ifBlank { stringResource(Res.string.mail_no_subject) }
    val allIds = remember(messages, summary) {
        messages.map { it.id }.ifEmpty { listOf(summary.id) }
    }

    var showHtml by remember(summary.id) { mutableStateOf(false) }
    var confirmTrash by remember { mutableStateOf(false) }
    var confirmReceiptMessageId by remember { mutableStateOf<String?>(null) }

    RiffetPageScaffold(
        solidTopBar = true,
        topBar = {
            PageTopBar(
                title = subject,
                onBack = onBack,
                actions = {
                    if (state.actionBusy) {
                        PageBarProgress()
                    } else {
                        PageBarAction(
                            icon = if (flagged) RiffetIcons.StarFilled else RiffetIcons.Star,
                            description = stringResource(if (flagged) Res.string.mail_unflag else Res.string.mail_flag),
                            tint = if (flagged) colors.warning else null,
                            onClick = { controller.toggleFlag(latest?.id ?: summary.id, flagged) },
                        )
                        PageBarAction(
                            icon = RiffetIcons.Archive,
                            description = stringResource(Res.string.mail_archive),
                            onClick = { controller.archiveMessages(allIds, onDone = onRemoved) },
                        )
                        PageBarAction(
                            icon = RiffetIcons.Trash,
                            description = stringResource(Res.string.mail_trash),
                            onClick = { confirmTrash = true },
                        )
                    }
                },
            )
        },
        bottomBar = if (latest != null) {
            {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
                    horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RiffetButton(
                        text = stringResource(Res.string.mail_reply),
                        primary = true,
                        modifier = Modifier.weight(1f),
                        onClick = { onReply(latest, false) },
                    )
                    RiffetButton(
                        text = stringResource(Res.string.mail_reply_all),
                        modifier = Modifier.weight(1f),
                        onClick = { onReply(latest, true) },
                    )
                    RiffetButton(
                        text = stringResource(Res.string.mail_forward),
                        modifier = Modifier.weight(1f),
                        onClick = { onForward(latest) },
                    )
                }
            }
        } else null,
    ) { insets ->
        when {
            state.loadingDetail -> Box(Modifier.fillMaxSize().padding(insets)) { CenteredSpinner() }
            state.detailError != null && messages.isEmpty() -> Box(Modifier.fillMaxSize().padding(insets).padding(metrics.pageInset)) {
                Notice(
                    message = state.detailError.ifBlank { failed },
                    kind = NoticeKind.ERROR,
                    action = stringResource(Res.string.settings_retry),
                    onAction = onRetry,
                )
            }
            messages.isEmpty() -> Box(Modifier.fillMaxSize().padding(insets)) {
                EmptyState(message = null, icon = RiffetIcons.Inbox, title = stringResource(Res.string.mail_empty_title))
            }
            else -> {
                val hasHtml = htmlPreviewSupported && messages.any { !it.bodyHtml.isNullOrBlank() }
                Column(
                    Modifier
                        .fillMaxSize()
                        .padding(insets)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
                    verticalArrangement = Arrangement.spacedBy(metrics.rowPadding),
                ) {
                    Text(subject, style = type.title, color = colors.fg)
                    if (hasHtml) {
                        Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                            ToggleChip(
                                label = stringResource(Res.string.mail_text_view),
                                selected = !showHtml,
                                onToggle = { showHtml = false },
                            )
                            ToggleChip(
                                label = stringResource(Res.string.mail_html_view),
                                selected = showHtml,
                                onToggle = { showHtml = true },
                            )
                        }
                    }
                    messages.forEach { message ->
                        MessageCard(
                            message = message,
                            showHtml = showHtml && htmlPreviewSupported && !message.bodyHtml.isNullOrBlank(),
                            cardBackground = surfaces.card,
                            onSendReceipt = { confirmReceiptMessageId = message.id },
                            onDeclineReceipt = { controller.respondReceipt(message.id, "decline") },
                            onOpenExternal = { url -> runCatching { uriHandler.openUri(url) } },
                        )
                    }
                    Spacer(Modifier.height(metrics.sectionGap))
                }
            }
        }
    }

    if (confirmTrash) {
        ConfirmDialog(
            title = stringResource(Res.string.mail_trash_confirm_title),
            confirmLabel = stringResource(Res.string.mail_trash_confirm_action),
            danger = true,
            onConfirm = {
                confirmTrash = false
                controller.trashMessages(allIds, onDone = onRemoved)
            },
            onDismiss = { confirmTrash = false },
        )
    }

    confirmReceiptMessageId?.let { messageId ->
        ConfirmDialog(
            title = stringResource(Res.string.mail_receipt_confirm_title),
            confirmLabel = stringResource(Res.string.mail_receipt_send),
            onConfirm = {
                confirmReceiptMessageId = null
                controller.respondReceipt(messageId, "send")
            },
            onDismiss = { confirmReceiptMessageId = null },
        )
    }
}

@Composable
private fun MessageCard(
    message: MailMessage,
    showHtml: Boolean,
    cardBackground: androidx.compose.ui.graphics.Color,
    onSendReceipt: () -> Unit,
    onDeclineReceipt: () -> Unit,
    onOpenExternal: (String) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val now = remember(message.date) { platformNowMillis() }
    val timeText = relativeTimeLabel(message.date, now).orEmpty()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(metrics.groupRadius))
            .background(cardBackground)
            .padding(metrics.rowPadding),
        verticalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(metrics.hairlineWidth * 2)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = message.from.display().ifBlank { "—" },
                    style = type.label,
                    color = colors.fg,
                    modifier = Modifier.weight(1f),
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (timeText.isNotEmpty()) {
                    Text(
                        text = timeText,
                        style = type.caption,
                        color = colors.fg3,
                        modifier = Modifier.padding(start = metrics.controlInset / 2),
                    )
                }
            }
            if (message.to.isNotEmpty()) {
                Text(
                    text = "${stringResource(Res.string.mail_to)}: ${message.to.joinToString(", ") { it.display() }}",
                    style = type.caption,
                    color = colors.fg3,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            message.cc?.takeIf { it.isNotEmpty() }?.let { cc ->
                Text(
                    text = "${stringResource(Res.string.mail_cc)}: ${cc.joinToString(", ") { it.display() }}",
                    style = type.caption,
                    color = colors.fg3,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (message.risk != null) {
            Notice(
                message = message.riskMessage?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.mail_risk_warning),
                kind = if (message.risk == "danger") NoticeKind.ERROR else NoticeKind.WARNING,
            )
        }

        if (message.readReceiptRequested == true) {
            Notice(
                message = stringResource(Res.string.mail_receipt_requested),
                kind = NoticeKind.INFO,
                actions = {
                    Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                        RiffetTextButton(onClick = onSendReceipt) { Text(stringResource(Res.string.mail_receipt_send)) }
                        RiffetTextButton(onClick = onDeclineReceipt) { Text(stringResource(Res.string.mail_receipt_decline)) }
                    }
                },
            )
        }

        if (showHtml) {
            val html = remember(message.bodyHtml) {
                val cleaned = stripRemoteMailImages(message.bodyHtml.orEmpty())
                htmlPreviewDocument(
                    source = "<div style=\"background:#ffffff;color:#18181b;padding:12px;border-radius:8px;font:15px/1.6 -apple-system,Roboto,sans-serif;word-break:break-word;\">$cleaned</div>",
                    interactive = false,
                )
            }
            PlatformHtmlPreview(
                document = html,
                modifier = Modifier.fillMaxWidth().heightIn(min = 240.dp).height(460.dp),
                onError = {},
            )
        } else {
            val body = message.bodyText?.trim().orEmpty().ifEmpty { message.snippet.trim() }
            SelectionContainer {
                Text(
                    text = body,
                    style = type.body,
                    color = colors.fg,
                )
            }
        }

        if (message.attachments.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(metrics.hairlineWidth * 2)) {
                Text(
                    text = "${stringResource(Res.string.mail_attachments)} (${message.attachments.size})",
                    style = type.label,
                    color = colors.fg2,
                )
                message.attachments.forEach { attachment ->
                    GroupRow(
                        title = attachment.filename,
                        value = formatAttachmentSize(attachment.sizeBytes).takeIf { it.isNotEmpty() },
                    )
                }
                Text(
                    text = stringResource(Res.string.mail_attachments_hint),
                    style = type.caption,
                    color = colors.fg3,
                )
            }
        }

        message.webUrl?.takeIf { it.startsWith("https://") }?.let { url ->
            RiffetTextButton(onClick = { onOpenExternal(url) }) {
                Text(stringResource(Res.string.mail_open_external))
            }
        }
    }
}

@Composable
private fun MailComposeView(
    seed: MailComposeSeed,
    controller: MailController,
    busy: Boolean,
    onBack: () -> Unit,
    onFinished: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val snackbar = LocalRiffetSnackbar.current
    val failed = stringResource(Res.string.app_operation_failed)
    val draftSavedText = stringResource(Res.string.mail_draft_saved)
    val sentText = stringResource(Res.string.mail_sent)
    val recipientsRequiredText = stringResource(Res.string.mail_recipients_required)

    var draftId by remember(seed) { mutableStateOf(seed.draftId) }
    var to by remember(seed) { mutableStateOf(seed.to) }
    var cc by remember(seed) { mutableStateOf(seed.cc) }
    var subject by remember(seed) { mutableStateOf(seed.subject) }
    var body by remember(seed) { mutableStateOf(seed.body) }
    var error by remember { mutableStateOf<String?>(null) }
    var confirmSend by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }

    val title = when (seed.mode) {
        "reply" -> stringResource(Res.string.mail_compose_reply)
        "reply_all" -> stringResource(Res.string.mail_compose_reply_all)
        "forward" -> stringResource(Res.string.mail_compose_forward)
        else -> stringResource(Res.string.mail_compose)
    }

    fun buildInput(): MailDraftInput = MailDraftInput(
        mode = seed.mode,
        replyToMessageId = seed.replyToMessageId,
        to = parseRecipients(to),
        cc = parseRecipients(cc).takeIf { it.isNotEmpty() },
        subject = subject.trim(),
        body = body,
        plainText = true,
    )

    RiffetPageScaffold(
        solidTopBar = true,
        topBar = {
            PageTopBar(
                title = title,
                onBack = onBack,
                actions = {
                    if (busy) {
                        PageBarProgress()
                    } else {
                        if (draftId != null) {
                            PageBarAction(RiffetIcons.Trash, stringResource(Res.string.mail_delete_draft), onClick = {
                                confirmDelete = true
                            })
                        }
                        RiffetTextButton(
                            onClick = {
                                error = null
                                controller.saveDraft(
                                    input = buildInput(),
                                    existingDraftId = draftId,
                                    onSaved = { saved ->
                                        draftId = saved.id
                                        snackbar?.show(draftSavedText)
                                    },
                                    onError = { message -> error = message.ifBlank { failed } },
                                )
                            },
                        ) {
                            Text(stringResource(Res.string.mail_save_draft))
                        }
                        PageBarAction(RiffetIcons.Send, stringResource(Res.string.mail_send), onClick = {
                            if (parseRecipients(to).isEmpty()) {
                                error = recipientsRequiredText
                            } else {
                                error = null
                                confirmSend = true
                            }
                        })
                    }
                },
            )
        },
    ) { insets ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(insets)
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
            verticalArrangement = Arrangement.spacedBy(metrics.rowPadding),
        ) {
            error?.let { Notice(message = it, kind = NoticeKind.ERROR) }
            SettingsGroup("") {
                GroupField(
                    value = to,
                    onValueChange = { to = it },
                    label = stringResource(Res.string.mail_to),
                    placeholder = stringResource(Res.string.mail_recipients_hint),
                    enabled = !busy,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                )
                GroupField(
                    value = cc,
                    onValueChange = { cc = it },
                    label = stringResource(Res.string.mail_cc),
                    placeholder = stringResource(Res.string.mail_recipients_hint),
                    enabled = !busy,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                )
                GroupField(
                    value = subject,
                    onValueChange = { subject = it },
                    label = stringResource(Res.string.mail_subject),
                    enabled = !busy,
                )
            }
            SettingsGroup("") {
                GroupField(
                    value = body,
                    onValueChange = { body = it },
                    label = stringResource(Res.string.mail_body),
                    enabled = !busy,
                    singleLine = false,
                    minLines = 10,
                )
            }
        }
    }

    if (confirmSend) {
        ConfirmDialog(
            title = stringResource(Res.string.mail_send_confirm_title),
            message = stringResource(Res.string.mail_send_confirm_message, parseRecipients(to).joinToString(", ")),
            confirmLabel = stringResource(Res.string.mail_send),
            onConfirm = {
                confirmSend = false
                controller.sendCompose(
                    input = buildInput(),
                    existingDraftId = draftId,
                    onSent = {
                        snackbar?.show(sentText)
                        onFinished()
                    },
                    onError = { message -> error = message.ifBlank { failed } },
                )
            },
            onDismiss = { confirmSend = false },
        )
    }

    if (confirmDelete && draftId != null) {
        val targetId = draftId!!
        ConfirmDialog(
            title = stringResource(Res.string.mail_delete_draft_confirm_title),
            confirmLabel = stringResource(Res.string.mail_delete_draft),
            danger = true,
            onConfirm = {
                confirmDelete = false
                controller.deleteDraft(targetId, onDone = onFinished)
            },
            onDismiss = { confirmDelete = false },
        )
    }
}
