package riffet.ui.session

import riffet.ui.design.JumpToLatest
import riffet.ui.design.TranscriptLoading
import riffet.ui.design.rememberScrollSnapshot
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.PageBarAction

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.rememberLazyListState
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Project
import riffet.contracts.TurnOutlineV3
import riffet.shared.DownloadCenter
import riffet.shared.RiffetApi
import riffet.shared.downloadsSupported
import riffet.shared.resolveFiles
import riffet.ui.icons.RiffetIcons
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.prepareTranscriptMarkdown
import riffet.ui.timeline.ProcessFolds
import riffet.ui.timeline.rememberPreparedTimeline
import riffet.ui.timeline.ConversationFilesResolver
import riffet.ui.timeline.FileAccess
import riffet.ui.timeline.LocalFileAccess
import riffet.ui.focus.blurOnTap
import riffet.ui.timeline.Timeline
import riffet.ui.timeline.TimelineFollow
import riffet.ui.timeline.TimelineRhythm
import riffet.ui.timeline.layoutTimeline
import riffet.ui.timeline.TimelineLayout
import riffet.ui.timeline.subagentPresentation
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_connection_failed
import riffet_mobile.shared.generated.resources.session_failed
import riffet_mobile.shared.generated.resources.session_retry
import riffet_mobile.shared.generated.resources.session_subagent_empty
import riffet_mobile.shared.generated.resources.session_subagent_finished
import riffet_mobile.shared.generated.resources.session_subagent_pending
import riffet_mobile.shared.generated.resources.session_subagent_running

/**
 * 子 Agent 的会话页: the phone's `SubagentSession.tsx`.
 *
 * A subagent is a conversation of its own, so this is the ordinary transcript again — the same
 * `Timeline`, the same folds, the same paging — over the child's events instead of the parent's, with
 * a header that says which child it is and how to get back. The web opens this as one level of an
 * overlay stack; on a phone it is a full screen, and the system's back gesture leaves it
 * ([BackHandler]).
 *
 * The child's transcript arrives live on the session stream (`SessionStore.subagents`) and starts —
 * for DSH children, which never carried their prompt as a message — with the prompt the spawning call
 * was given, injected only once the whole history is present so an older page cannot land above it.
 * That is the web's own rule; without it a DSH child page opens on an answer to nothing.
 */
@Composable
internal fun SubagentScreen(
    store: SessionStore,
    target: SubagentTarget,
    project: Project?,
    onBack: () -> Unit,
    onReturnToSession: () -> Unit,
    modifier: Modifier = Modifier,
    onOpenFile: ((path: String, line: Int?) -> Unit)? = null,
    onOpenVisualization: ((path: String) -> Unit)? = null,
    api: RiffetApi? = null,
) {
    val colors = LocalRiffetColors.current
    val interaction by store.interaction.collectAsState()
    val openSession by store.openSession.collectAsState()
    var retryNonce by remember(target.toolCallId) { mutableIntStateOf(0) }
    // Keep the child window through a stopped Activity. Navigation and retry release the old lane.
    val stream = key(store, target.toolCallId, openSession.sessionId, openSession.epoch, retryNonce) {
        val visit = rememberCoroutineScope()
        remember(visit) {
            subagentPresentation(store, target.toolCallId, prepare = ::prepareTranscriptMarkdown, visitScope = visit)
        }
    }
    val feed = rememberPreparedTimeline(stream, target.toolCallId, project?.cwd) { it.grouping }
    val listState = key(target.toolCallId) { rememberLazyListState() }
    val prepared by rememberScrollSnapshot(
        listState = listState,
        scopeKey = stream,
        latest = { feed.value },
        publishWhileScrolling = { old, new ->
            val shown = old?.content
            val next = new?.content
            shown?.loaded != next?.loaded || shown?.criticalRefreshRevision != next?.criticalRefreshRevision ||
                shown?.requestedRefreshRevision != next?.requestedRefreshRevision ||
                shown?.loadingOlder != next?.loadingOlder || shown?.loadingNewer != next?.loadingNewer ||
                shown?.olderError != next?.olderError || shown?.newerError != next?.newerError ||
                (shown?.items.isNullOrEmpty() && !next?.items.isNullOrEmpty())
        },
    )
    val page = prepared?.content
    val transcript = page?.transcript
    val loaded = page?.loaded == true
    val streamError = page?.error
    val loadingLane by store.loadingSubagent.collectAsState()
    val anotherLaneLoading = loadingLane != null && loadingLane != target.toolCallId
    val error by store.subagentError.collectAsState()
    val folds = remember(target.toolCallId) { ProcessFolds() }
    val follow = remember(target.toolCallId) { TimelineFollow() }
    // Keyed by the child: opening another subagent must not inherit this one's folds or scroll.
    val previous = remember(target.toolCallId) { PreviousTimeline() }
    val items = page?.items.orEmpty()
    val entering = !riffet.ui.page.LocalPageContentReady.current
    val running = page?.running == true
    val failed = !running && transcript?.status == TurnOutlineV3.Status.FAILED
    val title = page?.info?.title ?: target.name
    val type = page?.info?.type?.takeIf { it != title }
    val stateLabel = when {
        transcript == null && !loaded -> null
        running -> stringResource(Res.string.session_subagent_running)
        failed -> stringResource(Res.string.session_failed)
        else -> stringResource(Res.string.session_subagent_finished)
    }
    val subtitle = listOfNotNull(type, stateLabel).joinToString(" · ").ifEmpty { null }
    val hasOlderHistory = page?.hasBefore == true
    val hasNewerHistory = page?.hasAfter == true
    val loadingOlderHistory = page?.loadingOlder == true
    val loadingNewerHistory = page?.loadingNewer == true
    val grouping = page?.grouping.takeUnless { entering }
    // The gaps are baked into the entries, so a new 会话间距 lays the transcript out again.
    val spacing = TimelineRhythm.scale
    val layout = remember(grouping, prepared?.plan, prepared?.plan?.pageRevision, entering, folds, folds.version, spacing, hasOlderHistory, follow.following) {
        if (entering) previous.layout ?: TimelineLayout(emptyList(), IntArray(0))
        else {
            val rows = grouping?.rows.orEmpty()
            layoutTimeline(rows, previous.layout, folds, prepared?.plan, hasOlderHistory = hasOlderHistory, allowAutoFold = follow.following).also { previous.layout = it }
        }
    }

    // The instance stays put while the lane streams (`LocalFileAccess` is static); a tap or
    // inline mention check reads the cached per-snapshot file list without rescanning tool rows.
    val latestRows = rememberUpdatedState(items)
    val latestRoot = rememberUpdatedState(project?.cwd)
    val mentionResolver = remember { ConversationFilesResolver() }
    val fileAccess = remember(api, project?.id, onOpenFile, onOpenVisualization) {
        if (api != null && project != null) FileAccess(
            projectId = project.id,
            open = { path, line -> onOpenFile?.invoke(path, line) },
            openVisualization = { path ->
                if (onOpenVisualization != null) onOpenVisualization(path) else onOpenFile?.invoke(path, null)
            },
            canDownload = downloadsSupported,
            download = { path -> DownloadCenter.shared.start(api, project.id, path) },
            downloadAttachment = { id, name -> DownloadCenter.shared.startAttachment(api, id, name) },
            resolve = { path -> mentionResolver.resolve(path, latestRows.value, latestRoot.value) },
            resolvePreviewable = { paths -> api.resolveFiles(project.id, paths) },
        ) else null
    }

    // No composer here, but a tap still ends a text selection the way it does on the session page.
    CompositionLocalProvider(LocalFileAccess provides fileAccess) {
        RiffetPageScaffold(
            modifier = modifier.fillMaxSize().blurOnTap(),
            deferBody = false, // Like the main transcript, defer only the rows.
            topBar = {
                PageTopBar(
                    title = title,
                    onBack = onBack,
                    subtitle = subtitle,
                    subtitleColor = when {
                        running -> colors.accent
                        failed -> colors.danger
                        else -> colors.fg3
                    },
                    actions = {
                        if (interaction != null) PageBarAction(
                            icon = RiffetIcons.CircleAlert,
                            description = stringResource(Res.string.session_subagent_pending),
                            onClick = onReturnToSession,
                            tint = colors.accent,
                        )
                    },
                )
            },
        ) { chromePadding ->
            Box(modifier = Modifier.fillMaxSize()) {
                // Sync v3 streams the child lane (`sub:<id>`) directly even when its spawning call has
                // scrolled out of the main lane window (`transcript == null`). Drive visibility from
                // the child lane's own `items`, `loaded`, and `error` instead of gating on `transcript`.
                when {
                    entering || (items.isEmpty() && !loaded && streamError == null) ->
                        TranscriptLoading(Modifier.fillMaxSize().padding(chromePadding))
                    items.isNotEmpty() -> Timeline(
                        contentPadding = chromePadding,
                        layout = layout,
                        tail = items.lastOrNull(),
                        folds = folds,
                        modifier = Modifier.fillMaxSize(),
                        root = project?.cwd,
                        onOpenFile = { path, line -> onOpenFile?.invoke(path, line) },
                        listState = listState,
                        // The child pages its own lane bidirectionally the way the parent pages the main one.
                        onReachTop = { if (hasOlderHistory && !anotherLaneLoading) store.loadOlderSubagent(target.toolCallId) },
                        reachTopKey = listOf(anotherLaneLoading, loadingOlderHistory, hasOlderHistory, items.firstOrNull()?.key, page?.requestedRefreshRevision),
                        follow = follow,
                        hasOlderHistory = hasOlderHistory,
                        hasNewerHistory = hasNewerHistory,
                        loadingNewerHistory = loadingNewerHistory,
                        onReachBottom = { if (hasNewerHistory && !loadingNewerHistory) store.loadNewerSubagent(target.toolCallId) },
                        reachBottomKey = listOf(loadingNewerHistory, hasNewerHistory, items.lastOrNull()?.key, page?.requestedRefreshRevision),
                        onReaderAtEndChanged = { atEnd -> store.setSubagentReaderAtEnd(target.toolCallId, atEnd) },
                    )
                    streamError != null -> TranscriptMessage(
                        modifier = Modifier.fillMaxSize().padding(chromePadding),
                        title = stringResource(Res.string.session_connection_failed),
                        body = streamError,
                        action = stringResource(Res.string.session_retry) to { retryNonce++ },
                    )
                    else -> Box(Modifier.fillMaxSize().padding(chromePadding)) { EmptySubagent() }
                }
                val olderError = page?.olderError ?: error
                val newerError = page?.newerError
                val pillError = olderError ?: newerError ?: streamError.takeIf { items.isNotEmpty() }
                if (!entering) {
                    HistoryPill(
                        error = pillError,
                        onRetry = {
                            when {
                                olderError != null -> {
                                    store.clearSubagentError(target.toolCallId)
                                    store.loadOlderSubagent(target.toolCallId)
                                }
                                newerError != null -> {
                                    store.clearSubagentError(target.toolCallId)
                                    store.loadNewerSubagent(target.toolCallId)
                                }
                                else -> retryNonce++
                            }
                        },
                        modifier = Modifier.align(Alignment.TopCenter).padding(top = chromePadding.calculateTopPadding() + 8.dp),
                        loading = loadingOlderHistory || loadingNewerHistory,
                    )
                    val awayFromTail by remember(follow, listState, hasNewerHistory) {
                        derivedStateOf { (!follow.following && listState.canScrollForward) || hasNewerHistory }
                    }
                    if (items.isNotEmpty()) {
                        JumpToLatest(
                            visible = awayFromTail,
                            unread = follow.unread,
                            onClick = {
                                store.jumpToLatestSubagent(target.toolCallId)
                                follow.resume()
                            },
                            modifier = Modifier.align(Alignment.BottomEnd).padding(chromePadding).padding(end = 8.dp, bottom = 8.dp),
                        )
                    }
                }
            }
        }
    }
}

/** Nothing to show yet: the child is connected, but has not said anything. */
@Composable
private fun EmptySubagent() {
    riffet.ui.design.EmptyState(stringResource(Res.string.session_subagent_empty), icon = RiffetIcons.Bot)
}

/** The subagent a page is open on: which call spawned it, and what to call it in the header. */
data class SubagentTarget(
    val toolCallId: String,
    val name: String,
)
