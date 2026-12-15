package riffet.ui.downloads

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.shared.APK_MIME_TYPE
import riffet.shared.DownloadCenter
import riffet.shared.DownloadItem
import riffet.shared.DownloadState
import riffet.shared.INTERRUPTED_DOWNLOAD_ERROR
import riffet.shared.RiffetApi
import riffet.shared.downloadMimeType
import riffet.shared.downloadPercent
import riffet.shared.openDownload
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.GroupInset
import riffet.ui.design.GroupRow
import riffet.ui.design.GroupTitle
import riffet.ui.design.GroupedSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetIconButton
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.cardEdge
import riffet.ui.design.materialContentBackground
import riffet.ui.design.rememberSteppedTurn
import riffet.ui.design.surfaces
import riffet.ui.files.formatBytes
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.PageTopBar
import riffet.ui.page.SnackbarNotice
import riffet.ui.page.plus
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.settings.SettingsMessageBanner
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetPageMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility
import riffet.ui.timeline.formatDateTime
import riffet.ui.timeline.platformUtcOffsetMillis
import riffet_mobile.shared.generated.resources.*

/**
 * Every download of this app: the running ones with their progress and a cancel, the finished ones
 * to open, retry, delete or clear. Opened from the sidebar's footer and from the notice a download
 * shows when it starts or ends.
 */
@Composable
fun DownloadsScreen(
    api: RiffetApi?,
    projectName: (String) -> String?,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    center: DownloadCenter = DownloadCenter.shared,
) {
    GroupedSurfaces {
        DownloadsScreenBody(api, projectName, onBack, modifier, center)
    }
}

@Composable
private fun DownloadsScreenBody(
    api: RiffetApi?,
    projectName: (String) -> String?,
    onBack: () -> Unit,
    modifier: Modifier,
    center: DownloadCenter,
) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val drawDividers = style.components.lists.dividers
    val motion = LocalRiffetMotion.current
    val pageMotion = LocalRiffetPageMotion.current
    val colors = LocalRiffetColors.current
    val surface = surfaces
    val typography = LocalRiffetTypography.current
    val pageActive = LocalPageActive.current
    val items by center.items.collectAsState()
    var message by remember { mutableStateOf<String?>(null) }
    var clearingHistory by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf<DownloadItem?>(null) }
    val openFailedMessage = stringResource(Res.string.downloads_open_failed)

    SnackbarNotice(message) { shown -> if (message == shown) message = null }

    riffet.ui.page.RiffetPageScaffold(modifier = modifier, topBar = {
        PageTopBar(title = stringResource(Res.string.downloads_title), onBack = onBack) {
            if (items.any { it.state != DownloadState.RUNNING }) {
                RiffetTextButton(onClick = { clearingHistory = true }) {
                    Text(stringResource(Res.string.downloads_clear_history), style = typography.label, color = colors.accent)
                }
            }
        }

        if (LocalRiffetSnackbar.current == null) {
            message?.let { text ->
                Box(Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset * 2 / 3)) {
                    SettingsMessageBanner(text, SettingsNoticeKind.ERROR)
                }
            }
        }

        if (items.isNotEmpty()) DownloadsSummary(items)
    }) { chromeInsets ->
        // Empty and list are two kinds of page; the list keeps its last rows while it fades out.
        val shown = remember { Held(items) }
        if (items.isNotEmpty()) shown.value = items
        AnimatedContent(
            targetState = items.isEmpty(),
            modifier = Modifier.fillMaxSize(),
            transitionSpec = { pageMotion.revealTransition() },
            label = "downloads-surface",
        ) { empty ->
            if (empty) {
                EmptyDownloads(Modifier.fillMaxSize().padding(chromeInsets))
            } else {
                val entries = shown.value
                val runningLabel = stringResource(Res.string.downloads_group_running)
                val historyLabel = stringResource(Res.string.downloads_group_history)
                val groups = remember(entries, runningLabel, historyLabel) {
                    listOf(
                        runningLabel to entries.filter { it.state == DownloadState.RUNNING },
                        historyLabel to entries.filter { it.state != DownloadState.RUNNING },
                    ).filter { it.second.isNotEmpty() }
                }
                val dividerInset = metrics.rowPadding + metrics.iconSlot + metrics.controlInset
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = chromeInsets.plus(bottom = metrics.sectionGap),
                ) {
                    groups.forEach { (label, rows) ->
                        item(key = "group:$label", contentType = "group") {
                            GroupTitle(
                                text = label,
                                value = rows.size.toString(),
                                modifier = Modifier.animateItem(
                                    fadeInSpec = motion.effects(),
                                    placementSpec = motion.spatial(),
                                    fadeOutSpec = motion.effects(),
                                ),
                            )
                        }
                        itemsIndexed(rows, key = { _, item -> item.id }, contentType = { _, _ -> "download" }) { index, item ->
                            // A row that moves between groups changes its corners; they glide rather than snap.
                            val top by animateDpAsState(if (index == 0) style.groupRadius else 0.dp, motion.spatial(), label = "download-top-corner")
                            val bottom by animateDpAsState(if (index == rows.lastIndex) style.groupRadius else 0.dp, motion.spatial(), label = "download-bottom-corner")
                            val rowShape = RoundedCornerShape(
                                topStart = top.coerceAtLeast(0.dp),
                                topEnd = top.coerceAtLeast(0.dp),
                                bottomStart = bottom.coerceAtLeast(0.dp),
                                bottomEnd = bottom.coerceAtLeast(0.dp),
                            )
                            Column(
                                Modifier
                                    .animateItem(
                                        fadeInSpec = motion.effects(),
                                        placementSpec = motion.spatial(),
                                        fadeOutSpec = motion.effects(),
                                    )
                                    .fillMaxWidth()
                                    .padding(horizontal = GroupInset)
                                    .cardEdge(rowShape)
                                    .clip(rowShape)
                                    .background(materialContentBackground(surface.card)),
                            ) {
                                DownloadRow(
                                    item = item,
                                    projectName = projectName(item.projectId),
                                    canRetry = item.canRetryOn(api),
                                    onOpen = {
                                        if (!openDownload(item)) message = openFailedMessage
                                    },
                                    onCancel = { center.cancel(item.id) },
                                    onRetry = { api?.let { center.retry(it, item) } },
                                    onRemove = { center.remove(item.id) },
                                    onDelete = { deleting = item },
                                )
                                if (drawDividers && index < rows.lastIndex) {
                                    Box(
                                        Modifier
                                            .padding(start = dividerInset)
                                            .fillMaxWidth()
                                            .height(metrics.hairlineWidth)
                                            .background(surface.hairline),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    val pendingDelete = deleting
    if (pendingDelete != null && pageActive) {
        ConfirmDialog(
            title = stringResource(
                Res.string.confirm_delete_file_title,
                if (pendingDelete.name.isBlank()) stringResource(Res.string.downloads_unnamed_file) else pendingDelete.name,
            ),
            message = stringResource(Res.string.confirm_delete_file_message),
            confirmLabel = stringResource(Res.string.downloads_delete),
            danger = true,
            onConfirm = {
                center.deleteFile(pendingDelete)
                deleting = null
            },
            onDismiss = { deleting = null },
        )
    }
    if (clearingHistory) {
        ConfirmDialog(
            title = stringResource(Res.string.confirm_clear_history_title),
            message = stringResource(Res.string.confirm_clear_history_message),
            confirmLabel = stringResource(Res.string.downloads_clear_history),
            danger = true,
            onConfirm = { center.clearFinished(); clearingHistory = false },
            onDismiss = { clearingHistory = false },
        )
    }
}

@Composable
private fun EmptyDownloads(modifier: Modifier) {
    riffet.ui.design.EmptyState(stringResource(Res.string.downloads_empty), modifier, icon = RiffetIcons.Download)
}

/**
 * The line above the list: how many rows there are, how many are running, and where the files land.
 * It is a page subheader rather than an item, so the list below scrolls under a fixed tally.
 */
@Composable
private fun DownloadsSummary(items: List<DownloadItem>) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val running = items.count { it.state == DownloadState.RUNNING }
    val summary = stringResource(Res.string.downloads_summary, items.size) +
        if (running > 0) " · " + stringResource(Res.string.downloads_summary_running, running) else ""
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset * 2 / 3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            summary,
            style = typography.bodySmall,
            color = colors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Spacer(Modifier.width(metrics.controlInset))
        Icon(RiffetIcons.Folder, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(metrics.smallIconSize))
        Spacer(Modifier.width(metrics.controlInset / 3))
        // A filesystem location under the user's home; the persisted prefix is the system
        // Downloads folder's name, shown in the current language.
        Text(
            stringResource(Res.string.downloads_location_riffet),
            style = typography.caption,
            color = colors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun DownloadRow(
    item: DownloadItem,
    projectName: String?,
    canRetry: Boolean,
    onOpen: () -> Unit,
    onCancel: () -> Unit,
    onRetry: () -> Unit,
    onRemove: () -> Unit,
    onDelete: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val saved = item.state == DownloadState.SAVED
    val openLabel = if (downloadMimeType(item.name, item.mimeType) == APK_MIME_TYPE) stringResource(Res.string.downloads_install) else stringResource(Res.string.downloads_open)
    val retryLabel = stringResource(Res.string.downloads_retry)
    val icon = when (item.state) {
        DownloadState.RUNNING -> RiffetIcons.Download
        DownloadState.SAVED -> RiffetIcons.FileText
        DownloadState.FAILED -> RiffetIcons.CircleAlert
        DownloadState.CANCELLED -> RiffetIcons.Close
    }
    val statusColor = if (item.state == DownloadState.FAILED) colors.danger else colors.fg3
    val rowAction = when {
        saved -> onOpen
        // A failed download's one remedy is the ⋯ menu's 重新下载, so the row is that action.
        item.state == DownloadState.FAILED && canRetry -> onRetry
        else -> null
    }
    val title = if (item.name.isBlank()) stringResource(Res.string.downloads_unnamed_file) else item.name
    val meta = listOfNotNull(projectName, item.path).joinToString(" · ")
    val status = statusLine(item)
    val subtitle = if (meta.isEmpty()) status else "$status\n$meta"
    val progressStart = metrics.rowPadding + metrics.iconSlot + metrics.controlInset
    Column(Modifier.fillMaxWidth()) {
        GroupRow(
            title = title,
            titleLines = 2,
            subtitle = subtitle,
            subtitleLines = 3,
            subtitleColor = statusColor,
            leading = {
                Icon(
                    icon,
                    contentDescription = null,
                    tint = if (item.state == DownloadState.RUNNING) colors.accent else statusColor,
                    modifier = Modifier.size(metrics.iconSize),
                )
            },
            trailing = {
                if (item.state == DownloadState.RUNNING) {
                    RiffetIconButton(onClick = onCancel) {
                        Icon(
                            RiffetIcons.Close,
                            contentDescription = stringResource(Res.string.downloads_cancel_download),
                            modifier = Modifier.size(metrics.smallIconSize),
                            tint = colors.fg3,
                        )
                    }
                } else {
                    DownloadMenu(saved, openLabel, canRetry, onOpen, onRetry, onRemove, onDelete)
                }
            },
            onClickLabel = when {
                saved -> openLabel
                rowAction != null -> retryLabel
                else -> null
            },
            onClick = rowAction,
        )
        AnimatedVisibility(
            visible = item.state == DownloadState.RUNNING,
            enter = motion.expandIn(),
            exit = motion.collapseOut(),
        ) {
            Box(Modifier.fillMaxWidth().padding(start = progressStart, end = metrics.rowPadding, bottom = metrics.controlInset)) {
                DownloadProgress(item)
            }
        }
    }
}

/** Progress and percentage share a line aligned with the download's text. */
@Composable
private fun DownloadProgress(item: DownloadItem) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val surface = surfaces
    val typography = LocalRiffetTypography.current
    val percent = downloadPercent(item.received, item.total)
    val trackHeight = metrics.hairlineWidth * 4
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (percent == null) {
            val visibility = rememberVisualWorkVisibility()
            val animated = visualWorkActive(visibility.visible, decorative = true) && motion.LONG > 0
            // motion-loop: stepped indeterminate download bar; visualWorkActive stops it under reduced motion and off screen
            val turn = rememberSteppedTurn(animated)
            Box(
                Modifier
                    .weight(1f)
                    .height(trackHeight)
                    .visualWorkVisibility(visibility)
                    .clip(CircleShape)
                    .background(surface.press),
            ) {
                Canvas(Modifier.fillMaxSize()) {
                    val t = turn?.floatValue ?: 0.32f
                    val segW = size.width * 0.35f
                    val x = -segW + (size.width + segW) * t
                    val radius = CornerRadius(size.height / 2f, size.height / 2f)
                    drawRoundRect(
                        color = colors.fg3,
                        topLeft = Offset(x, 0f),
                        size = Size(segW, size.height),
                        cornerRadius = radius,
                    )
                }
            }
        } else {
            // Throttled server updates arrive as whole percent steps; gliding between them keeps the
            // bar from jumping while the reader watches it.
            val progress by animateFloatAsState(
                targetValue = (percent / 100f).coerceIn(0f, 1f),
                animationSpec = motion.spatial(),
                label = "download-progress",
            )
            Box(
                Modifier
                    .weight(1f)
                    .height(trackHeight)
                    .clip(CircleShape)
                    .background(surface.press),
            ) {
                Box(
                    Modifier
                        .fillMaxWidth(progress.coerceIn(0f, 1f))
                        .fillMaxHeight()
                        .clip(CircleShape)
                        .background(colors.accent),
                )
            }
            Spacer(Modifier.width(metrics.controlInset))
            Text(
                text = "$percent%",
                style = typography.caption.copy(fontFeatureSettings = "tnum"),
                color = colors.fg3,
                textAlign = TextAlign.End,
                maxLines = 1,
                modifier = Modifier.widthIn(min = 36.dp),
            )
        }
    }
}

@Composable
private fun DownloadMenu(
    saved: Boolean,
    openLabel: String,
    canRetry: Boolean,
    onOpen: () -> Unit,
    onRetry: () -> Unit,
    onRemove: () -> Unit,
    onDelete: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    var open by remember { mutableStateOf(false) }
    Box {
        RiffetIconButton(onClick = { open = true }) {
            Icon(
                RiffetIcons.Ellipsis,
                contentDescription = stringResource(Res.string.downloads_more),
                modifier = Modifier.size(metrics.smallIconSize),
                tint = colors.fg3,
            )
        }
        RiffetDropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            offset = DpOffset(0.dp, (-4).dp),
            modifier = Modifier.width(176.dp),
        ) {
            if (saved) RiffetMenuItem(openLabel, { open = false; onOpen() }, icon = RiffetIcons.ExternalLink)
            if (!saved && canRetry) RiffetMenuItem(stringResource(Res.string.downloads_retry), { open = false; onRetry() }, icon = RiffetIcons.Refresh)
            RiffetMenuItem(stringResource(Res.string.downloads_remove), { open = false; onRemove() }, icon = RiffetIcons.Close)
            if (saved) {
                RiffetMenuSeparator()
                RiffetMenuItem(stringResource(Res.string.downloads_delete_file), { open = false; onDelete() }, icon = RiffetIcons.Trash, danger = true)
            }
        }
    }
}

@Composable
private fun statusLine(item: DownloadItem): String = when (item.state) {
    DownloadState.RUNNING -> {
        // The percentage is drawn beside the bar; this line carries the bytes.
        val size = item.total?.let { "${formatBytes(item.received)} / ${formatBytes(it)}" }
        size ?: listOfNotNull(stringResource(Res.string.downloads_downloading), formatBytes(item.received).takeIf { item.received > 0 }).joinToString(" · ")
    }
    DownloadState.SAVED -> listOfNotNull(
        stringResource(Res.string.downloads_saved),
        localizedDownloadError(item.error),
        item.total?.let(::formatBytes),
        item.finishedAt?.let { formatDateTime(it, platformUtcOffsetMillis(it)) },
        item.location?.let { displayDownloadLocation(it) },
    ).joinToString(" · ")
    DownloadState.FAILED -> stringResource(
        Res.string.downloads_failed,
        localizedDownloadError(item.error) ?: stringResource(Res.string.downloads_unknown_error),
    )
    DownloadState.CANCELLED -> stringResource(Res.string.downloads_cancelled)
}

/** The persisted location uses the device's Downloads folder name; show that prefix in the UI language. */
@Composable
private fun displayDownloadLocation(location: String): String {
    val root = stringResource(Res.string.downloads_location_root)
    return if (location == SOURCE_DOWNLOAD_ROOT || location.startsWith("$SOURCE_DOWNLOAD_ROOT/")) {
        root + location.removePrefix(SOURCE_DOWNLOAD_ROOT)
    } else {
        location
    }
}

/**
 * Errors are shown as they were recorded, except the stable interrupted marker (and the Chinese
 * text older builds stored before the marker existed), which reads in the current language.
 */
@Composable
private fun localizedDownloadError(error: String?): String? = when (error) {
    null -> null
    INTERRUPTED_DOWNLOAD_ERROR, LEGACY_INTERRUPTED_DOWNLOAD_ERROR -> stringResource(Res.string.downloads_interrupted)
    else -> error
}

/** The Chinese Downloads folder name in locales whose filesystem keeps it. */
private const val SOURCE_DOWNLOAD_ROOT = "下载"
private const val LEGACY_INTERRUPTED_DOWNLOAD_ERROR = "下载被中断"

/** A value kept by plain reference, so a fading page can hold what it last showed. */
private class Held<T>(var value: T)
