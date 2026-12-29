package riffet.ui.timeline

import riffet.shared.ClientPerf
import riffet.shared.parsePeerMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.shareIn
import kotlinx.coroutines.flow.stateIn
import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.NativeActivityStatus
import riffet.contracts.NativeJob
import riffet.contracts.NativeJobStatus
import riffet.contracts.NativeRunDiagnostic
import riffet.contracts.OutputRate
import riffet.contracts.Run
import riffet.contracts.RunState
import riffet.contracts.RunMetrics
import riffet.contracts.RunMetricsTokenSource
import riffet.contracts.SessionGoal
import riffet.contracts.SessionOutputsSummary
import riffet.contracts.TurnOutlineV3
import riffet.contracts.TextRef
import riffet.i18n.L10n
import riffet.core.isProblem
import riffet.core.isSteer
import riffet.core.SubagentEntry
import riffet.core.SubagentState
import riffet.core.SessionOutput
import riffet.core.SessionOutputsCache
import riffet.core.StatusTone
import riffet.core.SubagentTranscript
import riffet.core.sessionOutputOf
import riffet.core.sessionOutputs
import riffet.core.TimelineItem
import riffet.core.TaskNotificationResultStatus
import riffet.core.TaskNotificationStatus
import riffet.core.subagentEntries
import riffet.core.outputRateDescription
import riffet.core.outputTokensPerSecond
import riffet.core.formatTokensPerSecond
import riffet.core.runIdFromTurnKey
import riffet.core.nativeEventIds
import riffet.core.speedDescription
import riffet.core.timelineItemTime
import riffet.core.tokensPerSecond
import riffet.core.toolView
import riffet.ui.composer.TodoEntry
import riffet.ui.composer.latestTodoEntries
import riffet.ui.composer.todoEntries
import riffet.ui.composer.visibleTimeline
import riffet.ui.state.Projection
import riffet.ui.state.SessionStore
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.currentStep
import kotlin.coroutines.CoroutineContext

/** Everything a transcript screen derives from the store, computed together off the main thread. */
data class TimelinePresentation(
    val sessionId: String?,
    /** The session's transcript has been drawn from the device or the server; before that it is empty, not "no messages". */
    val loaded: Boolean = true,
    val grouping: TimelineGrouping,
    val todos: List<TodoEntry>,
    /** The session's goal as the server keeps it; the presenter's frame carries it so the docks change together. */
    val goal: SessionGoal? = null,
    /** What the running turn is doing right now, for the "正在处理" line. */
    val step: String?,
    /** The "正在处理" line shows: the turn runs. */
    val showsWorking: Boolean,
    /**
     * The row holding the running turn's footer ([heldFooterRow]): the working line goes in its place
     * there, and only below every row when no row holds it.
     */
    val heldFooter: String? = null,
    /** Per row: it and the row above are both single-line rows, so they pack tightly (`rowGap`). */
    val compactAbove: List<Boolean>,
    /** Output speed of the turn an answer row closes, keyed by row key; only measured turns appear. */
    val speeds: Map<String, SpeedTag> = emptyMap(),
    /** Output token count of the turn an answer row closes, keyed by row key; only measured turns appear. */
    val tokens: Map<String, TokenTag> = emptyMap(),
    /** The prompts, for the turn rail: each prompt row's key and a one-line preview. */
    val turns: List<TurnTick> = emptyList(),
    /** The recent rolling output speed, for the "正在处理" line (`WorkingIndicator`). */
    val sessionSpeed: SpeedTag? = null,
    /** Output tokens accumulated so far for the running turn, for the "正在处理" line (`WorkingIndicator`). */
    val workingTokens: TokenTag? = null,
    /** The store's `working` (BUSY or ATTENTION) the grouping was built with; one rule for every host. */
    val working: Boolean = false,
    /** Background jobs the transcript's tool calls own, in transcript order. */
    val jobs: List<NativeJob> = emptyList(),
    /** The subagents this session spawned, as the details pane lists them ([subagentEntries]). */
    val subagents: List<SubagentEntry> = emptyList(),
    /** Compaction and background tasks above the composer ([activityDock]). */
    val dock: ActivityDock = ActivityDock(),
    /** Activities with a stop request out; a row shows them as stopping ([activityView]). */
    val stoppingActivities: Set<String> = emptySet(),
    /**
     * The files the session's tools wrote, newest first, with paths as the tools wrote them (no project
     * root is known here). Only a presenter made with `withOutputs` fills it ([sessionOutputs]).
     */
    val outputs: List<SessionOutput> = emptyList(),
    /** Changes with prompts, delivery outcomes, turn errors and stops, including late updates to drawn rows. */
    val criticalRefreshRevision: Long = 0,
    /** Changes when a requested history page, jump or return to the latest rows is applied. */
    val requestedRefreshRevision: Long = 0,
    internal val epoch: Int = 0,
) {
    /** How many of [subagents] are still working. */
    val runningSubagents: Int get() = subagents.count { it.state == SubagentState.RUNNING }

    /**
     * Subagents still running while the main agent is idle (status `idle`, so not [working]): the
     * background work the stop button and the "后台 N 个任务运行中" hint stand for. Zero while busy,
     * when the turn's own stop already covers them.
     */
    val backgroundSubagents: Int get() = if (working) 0 else runningSubagents

    /**
     * Delegated work still running after the main agent's turn ended, for the transcript's tail line
     * (`BackgroundWorkIndicator` on the web): its results open the next turn. A background agent is
     * listed both as a subagent and as a task, so the larger count stands. Shells and monitors are
     * not counted: a dev server or a watch may never end.
     */
    val delegatedAgents: Int get() = if (working) 0 else maxOf(runningSubagents, runningTasks("agent"))

    /** Workflows still running after the main agent's turn ended; see [delegatedAgents]. */
    val delegatedWorkflows: Int get() = if (working) 0 else runningTasks("workflow")

    private fun runningTasks(kind: String): Int =
        dock.tasks.count { it.status == riffet.contracts.NativeActivityStatus.RUNNING && it.task?.kind == kind }

    /** How many of [jobs] have not finished yet. */
    val runningJobs: Int get() = jobs.count { it.status == riffet.contracts.NativeJobStatus.RUNNING }
}

/** `tok/s` as the web prints it: an estimated rate keeps its `~` and reads dimmer. */
data class SpeedTag(val label: String, val estimated: Boolean, val description: String)

/** A turn's output token count as the web prints it (`↓ 2.3k tokens` / `↓ ~2.3k tokens`). */
data class TokenTag(val outputTokens: Long, val label: String, val estimated: Boolean)

data class TurnTick(val rowKey: String, val preview: String, val time: String?, val sourceTurn: String? = null)

/**
 * The open transcript's rows, docks and working line, recomputed on [context] whenever the timeline,
 * the queue or the running flag changes. Frames that arrive while one is being computed are
 * conflated: a streaming answer costs one grouping per frame the host can show, not one per chunk.
 * Grouping is incremental (`updateTimelineGrouping`), so unchanged rows keep their instance.
 *
 * [prepare] runs on [context] with each grouping before it is published: a host derives there what
 * its rows would otherwise compute after their first frame (the Compose host parses markdown), so
 * a row is drawn at its final size from the start.
 */
class TimelinePresenter(
    private val store: SessionStore,
    scope: CoroutineScope,
    private val context: CoroutineContext = Dispatchers.Default,
    private val prepare: (TimelineGrouping) -> Unit = {},
    private val withOutputs: Boolean = false,
    whileSubscribed: Boolean = false,
) {
    private class Input(
        val snapshot: riffet.ui.state.PresenterSnapshot,
        val syncOutputs: SessionOutputsSummary?,
    )

    private var previous: TimelineGrouping? = null
    private var previousEpoch: Int? = null
    private val outputsCache = SessionOutputsCache()
    private val refresh = TranscriptRefresh(collectJobs = true)

    private val metrics = combine(store.runs, store.liveMetrics) { runs, live ->
        runs.filter { !it.isSteer() }.mapNotNull { run -> run.native?.metrics?.let { run.id to it } }.toMap() + live
    }.distinctUntilChanged()

    // Android collects while its window is started. The combined Apple model must follow
    // the same policy or it would keep the transcript alive with no visible subscriber.
    private val sharing = if (whileSubscribed) SharingStarted.WhileSubscribed() else SharingStarted.Eagerly

    /**
     * All store-owned fields arrive from a single atomic `PresenterSnapshot` projection so `timeline`,
     * `queued`, `working`, and `status` cannot tear across `combine()`. Metrics update settled footers only.
     */
    private val frames = combine(store.presenterSnapshot, if (withOutputs) store.outputs else flowOf(null), L10n.changes) { snapshot, syncOutputs, _ ->
        Input(snapshot, syncOutputs)
    }
        .conflate()
        .map { riffet.ui.state.traced("client.present") { ClientPerf.measure("client.present") { present(it) } } }
        .combine(metrics) { frame, byRun ->
            if (byRun.isEmpty()) frame
            else frame.copy(
                speeds = rowSpeeds(frame.grouping, byRun),
                tokens = rowTokens(frame.grouping, byRun),
                workingTokens = activeWorkingTokens(frame.grouping, byRun, frame.showsWorking, frame.heldFooter),
            )
        }
        .flowOn(context)
        .stateIn(scope, sharing, null)

    // Keep scroll content through a stop/start. If the store opened another window in
    // between (including A → B → A), the cached frame belongs to the previous opening.
    val content: StateFlow<TimelinePresentation?> = Projection(frames, sameRef = true) { frame ->
        frame?.takeIf { it.epoch == store.openedTimeline.value.epoch }
    }

    /** Apple hosts consume the original combined model, including the current rolling rate. */
    val presentation: StateFlow<TimelinePresentation?> = combine(content, store.outputRate, store.connection) { frame, rate, connection ->
        if (frame == null || rate == null || connection !is RiffetConnectionState.Live || store.openedTimeline.value.sessionId != frame.sessionId) frame
        else frame.copy(sessionSpeed = outputRateTag(rate))
    }.flowOn(context).stateIn(scope, sharing, null)

    private fun present(input: Input): TimelinePresentation {
        val snapshot = input.snapshot
        val opened = snapshot.opened
        if (opened.epoch != previousEpoch) {
            // Another conversation is grouped from scratch: its rows are none of these.
            previous = null
            previousEpoch = opened.epoch
            outputsCache.clear()
            refresh.clearRows()
        }
        val frame = presentTimeline(
            previous = previous,
            sessionId = opened.sessionId,
            timeline = opened.timeline,
            queuedRunIds = snapshot.queuedRunIds,
            working = snapshot.working,
            activeTurnId = snapshot.activeTurnId,
            queuedKeys = snapshot.queuedKeys,
        )
        refresh.update(frame.grouping.items, opened.transcriptRevision, opened.hasNewerHistory, snapshot.stopping)
        return frame
            .copy(
                epoch = opened.epoch,
                loaded = opened.loaded,
                goal = snapshot.goal,
                working = snapshot.working,
                jobs = refresh.jobs,
                subagents = subagentEntries(opened.timeline, snapshot.subagents),
                dock = activityDock(snapshot.activity, timelineActivities(opened.timeline)),
                stoppingActivities = snapshot.stopping,
                criticalRefreshRevision = refresh.criticalRevision,
                requestedRefreshRevision = refresh.requestedRevision,
                outputs = if (withOutputs) {
                    input.syncOutputs?.items?.map(::sessionOutputOf)
                        ?: sessionOutputs(opened.timeline, null, outputsCache)
                } else emptyList(),
            )
            .also { previous = it.grouping; prepare(it.grouping) }
    }

    /**
     * One subagent's page, computed on this presenter's context; see [subagentPresentation]. A nested
     * child names the transcript that spawned it as [parent]; null reads the open session's.
     */
    fun subagent(toolCallId: String, parent: List<TimelineItem>?): Flow<SubagentPresentation> =
        subagentPresentation(store, toolCallId, context, parent, prepare)
}

/** Revisions survive conflation so both hosts can recognize a priority update after ordinary frames. */
internal class TranscriptRefresh(private val collectJobs: Boolean = false) {
    var criticalRevision = 0L
        private set
    var requestedRevision = 0L
        private set
    var jobs = emptyList<NativeJob>()
        private set
    private var previousItems = emptyList<TimelineItem>()
    private var previousByKey = emptyMap<String, TimelineItem>()
    private var previousCriticalRows = emptyMap<String, Any>()
    private var previousTranscriptRevision = 0L
    private var previouslyAwayFromLatest = false
    private var previousStopping = emptySet<String>()

    fun clearRows() {
        previousItems = emptyList()
        previousByKey = emptyMap()
        previousCriticalRows = emptyMap()
        previousStopping = emptySet()
        jobs = emptyList()
    }

    fun update(
        items: List<TimelineItem>,
        transcriptRevision: Long,
        hasNewerHistory: Boolean = false,
        stopping: Set<String> = emptySet(),
        criticalStateChanged: Boolean = false,
    ) {
        val requested = transcriptRevision != previousTranscriptRevision || hasNewerHistory != previouslyAwayFromLatest
        var critical = criticalStateChanged || stopping != previousStopping
        if (items !== previousItems) {
            // Sync rows expose their transcript position as event.sequence. A request can expose
            // past decisions outside the previous window; changes to retained rows still count.
            val historyStart = if (requested) previousItems.firstOrNull()?.event?.sequence ?: Long.MIN_VALUE else Long.MIN_VALUE
            val historyEnd = if (requested && previouslyAwayFromLatest) {
                previousItems.lastOrNull()?.event?.sequence ?: Long.MAX_VALUE
            } else Long.MAX_VALUE
            val criticalRows = HashMap<String, Any>()
            val nextByKey = HashMap<String, TimelineItem>(items.size * 2)
            val jobsByCall = if (collectJobs) LinkedHashMap<String, NativeJob>() else null
            items.forEachIndexed { index, item ->
                nextByKey[item.key] = item
                val job = (item as? TimelineItem.Tool)?.job
                if (jobsByCall != null && job != null) jobsByCall.getOrPut(job.toolCallId) { job }
                val old = previousCriticalRows[item.key]
                val sameInstance = item === previousItems.getOrNull(index) || item === previousByKey[item.key]
                val value = if (sameInstance) old else criticalRowValue(item)
                if (value != old && (old != null || item.event.sequence in historyStart..historyEnd)) critical = true
                if (value != null) criticalRows[item.key] = value
            }
            if (!critical && !requested && previousCriticalRows.keys.any { it !in criticalRows }) critical = true
            jobs = jobsByCall?.values?.toList().orEmpty()
            previousItems = items
            previousByKey = nextByKey
            previousCriticalRows = criticalRows
        }
        if (critical) criticalRevision++
        if (requested) requestedRevision++
        previousStopping = stopping
        previousTranscriptRevision = transcriptRevision
        previouslyAwayFromLatest = hasNewerHistory
    }
}

private val problemStatuses = setOf("failed", "error", "stopping", "stopped", "interrupted", "cancelled", "outcome_unknown")
private val problemEvents = setOf("run_failed", "run_interrupted", "run_cancelled")
private val decisionTools = setOf("question", "plan", "approval", "permission")
private val problemChildTurns = setOf(
    TurnOutlineV3.Status.FAILED, TurnOutlineV3.Status.INTERRUPTED, TurnOutlineV3.Status.CANCELLED, TurnOutlineV3.Status.OUTCOME_UNKNOWN,
)

private data class PromptRefresh(
    /** A native run's standing; the state of one that is not. */
    val standing: Any,
    val error: String?,
    val errorRef: TextRef?,
    val diagnostic: NativeRunDiagnostic?,
    val failureShown: Boolean,
)

private data class StatusRefresh(val type: String, val tone: StatusTone, val text: String, val detail: String?, val failedRun: Run?)

/** The part of a row whose arrival or change is worth updating the list during a scroll. */
private fun criticalRowValue(item: TimelineItem): Any? = when (item) {
    is TimelineItem.User -> {
        val run = item.run
        val native = run?.native
        if (run == null) Unit else {
            val problem = run.isProblem()
            // A receipt can gain details after its failure has already been drawn.
            PromptRefresh(
                native?.standing ?: run.state, run.error.takeIf { problem }, run.errorRef.takeIf { problem },
                native?.diagnostic?.takeIf { problem }, item.failureShown,
            )
        }
    }
    is TimelineItem.Status -> if (item.tone == StatusTone.DANGER || item.event.type in problemEvents) {
        StatusRefresh(item.event.type, item.tone, item.text, item.detail, item.failedRun)
    } else null
    is TimelineItem.Tool -> item.takeIf { it.isCritical() }
    is TimelineItem.Activity -> item.takeIf { activityFailed(it.activity) || it.activity.status.wire in problemStatuses }
    is TimelineItem.TaskNotification -> item.takeIf {
        it.status == TaskNotificationStatus.FAILED || it.status == TaskNotificationStatus.CANCELLED ||
            it.jobResult?.status == TaskNotificationResultStatus.FAILED
    }
    else -> null
}

private fun TimelineItem.Tool.isCritical(): Boolean {
    val data = event.data
    val kind = (data["kind"] as? JsonPrimitive)?.content
    if (kind in decisionTools || job?.status == NativeJobStatus.FAILED) return true
    val activity = currentToolActivity(this)
    if (activity != null && activityFailed(activity)) return true
    // Use the same live states as toolPresentation, falling back to the wire status. A search
    // exiting 1 has no matches and is shown as completed by toolView.
    val status = subagent?.status?.wire?.takeIf { it.isNotEmpty() }
        ?: subagent?.takeIf { it.running }?.let { "running" }
        ?: activity?.status?.wire?.takeUnless { it == "unknown" }
    if (status != null) return status in problemStatuses
    val raw = ((data["status"] ?: data["state"]) as? JsonPrimitive)?.content
    return raw in problemStatuses && (raw != "failed" || toolView(event.base).status == "failed")
}

/** A subagent's own page: the child transcript projected and grouped off the main thread. */
data class SubagentPresentation(
    val toolCallId: String,
    /** Null until the stream has pushed this child's transcript. */
    val transcript: SubagentTranscript?,
    /** Title, prompt, type and model, read from the spawning call with the child filling gaps. */
    val info: SubagentTaskInfo?,
    val items: List<TimelineItem>,
    val grouping: TimelineGrouping,
    val running: Boolean,
    /** The lane's first snapshot (or delta) has arrived; an empty lane can be real. */
    val loaded: Boolean = false,
    /** The lane has rows before the oldest one held (`SessionStore.loadOlderSubagent`). */
    val hasBefore: Boolean = false,
    /** Why the lane's stream failed, until it is opened again. */
    val error: String? = null,
    val criticalRefreshRevision: Long = 0,
    val requestedRefreshRevision: Long = 0,
    /** Newer rows exist beyond the child's resident window (`SessionStore.loadNewerSubagent`). */
    val hasAfter: Boolean = false,
    val loadingOlder: Boolean = false,
    val loadingNewer: Boolean = false,
    val olderError: String? = null,
    val newerError: String? = null,
)

/**
 * [toolCallId]'s page uses its own server-folded lane. The parent transcript streams far more often
 * than a child, so a parent frame only costs a lookup unless it changed what the page shows. Frames
 * that arrive during a projection are conflated, and grouping keeps unchanged row instances.
 */
fun subagentPresentation(
    store: SessionStore,
    toolCallId: String,
    context: CoroutineContext = Dispatchers.Default,
    parent: List<TimelineItem>? = null,
    prepare: (TimelineGrouping) -> Unit = {},
    visitScope: CoroutineScope? = null,
): Flow<SubagentPresentation> {
    val parents = if (parent != null) flowOf(parent) else store.timeline
    // Android stops projection at ON_STOP. Keep only the lane's latest view until this page leaves.
    val source = store.lane(toolCallId)
    val views = if (visitScope == null) source else source.conflate().shareIn(visitScope, SharingStarted.Lazily, replay = 1)
    val updates = combine(views, store.subagents, parents, store.subagentLanes, store.liveActivities) { lane, stored, spawning, traceLanes, live ->
        val transcript = stored.firstOrNull { it.toolCallId == toolCallId }?.transcript
        val traceMeta = traceLanes
            ?.takeIf { it.sessionId == store.openSession.value.sessionId }
            ?.lanes
            ?.firstOrNull { it.lane == "sub:$toolCallId" || it.toolCallId == toolCallId }
        val info = subagentTaskInfoWithTranscript(spawning, toolCallId, transcript) ?: traceMeta?.let { meta ->
            val type = meta.subagentType?.trim()?.takeIf { it.isNotEmpty() }
            val title = meta.title?.trim()?.takeIf { it.isNotEmpty() } ?: type ?: L10n.uiText("subagent.title")
            SubagentTaskInfo(title = title, prompt = null, type = type, model = null)
        }
        val activeFromLive = transcript == null && live.any { activity ->
            activity.status == NativeActivityStatus.RUNNING && (
                activity.toolCallId == toolCallId ||
                    activity.id == toolCallId ||
                    (traceMeta?.toolCallId != null && activity.toolCallId == traceMeta.toolCallId)
                )
        }
        Pair(Triple(lane, transcript, info), activeFromLive)
    }
        .distinctUntilChanged { old, new ->
            old.first.first === new.first.first && old.first.second == new.first.second &&
                old.first.third == new.first.third && old.second == new.second
        }
        .combine(store.stoppingActivities) { lane, stopping -> lane to stopping }
        .conflate()
    return flow {
        var previous: TimelineGrouping? = null
        var previousProblem: Pair<TurnOutlineV3.Status?, String?> = null to null
        val refresh = TranscriptRefresh()
        updates.collect { (input, stopping) ->
            val (core, activeFromLive) = input
            val (lane, transcript, info) = core
            val running = transcript?.running == true || activeFromLive
            val grouping = updateTimelineGrouping(previous, lane.items, running)
            val problem = transcript?.status?.takeIf { it in problemChildTurns } to lane.error
            refresh.update(grouping.items, lane.transcriptRevision, hasNewerHistory = lane.hasAfter, stopping = stopping, criticalStateChanged = problem != previousProblem)
            previous = grouping
            previousProblem = problem
            prepare(grouping)
            emit(SubagentPresentation(
                toolCallId, transcript, info, lane.items, grouping, running, lane.loaded, lane.hasBefore, lane.error,
                criticalRefreshRevision = refresh.criticalRevision,
                requestedRefreshRevision = refresh.requestedRevision,
                hasAfter = lane.hasAfter,
                loadingOlder = lane.loadingOlder,
                loadingNewer = lane.loadingNewer,
                olderError = lane.olderError,
                newerError = lane.newerError,
            ))
        }
    }.flowOn(context)
}

/**
 * One transcript frame: what [TimelinePresenter] computes off the main thread, as a pure function.
 * [previous] is the last frame's grouping of the same session, so unchanged rows keep their instance.
 */
fun presentTimeline(
    previous: TimelineGrouping?,
    sessionId: String?,
    timeline: List<TimelineItem>,
    queuedRunIds: Set<String>,
    working: Boolean,
    metricsByRun: Map<String, RunMetrics> = emptyMap(),
    outputRate: OutputRate? = null,
    activeTurnId: String? = null,
): TimelinePresentation = presentTimeline(
    previous = previous,
    sessionId = sessionId,
    timeline = timeline,
    queuedRunIds = queuedRunIds,
    working = working,
    metricsByRun = metricsByRun,
    outputRate = outputRate,
    activeTurnId = activeTurnId,
    queuedKeys = emptySet(),
)

internal fun presentTimeline(
    previous: TimelineGrouping?,
    sessionId: String?,
    timeline: List<TimelineItem>,
    queuedRunIds: Set<String>,
    working: Boolean,
    metricsByRun: Map<String, RunMetrics> = emptyMap(),
    outputRate: OutputRate? = null,
    activeTurnId: String? = null,
    queuedKeys: Set<String>,
): TimelinePresentation {
    val plan = latestTodoEntries(timeline)
    val visible = visibleTimeline(timeline, queuedRunIds, dockOwnsPlan = plan != null, queuedKeys = queuedKeys)
    val grouping = updateTimelineGrouping(previous, visible, working, activeTurnId)
    return TimelinePresentation(
        sessionId = sessionId,
        grouping = grouping,
        todos = plan?.let(::todoEntries).orEmpty(),
        step = if (working) currentStep(timeline) else null,
        // The web's gate (`useSessionTranscript.ts`): the whole running turn, thinking included.
        showsWorking = working,
        heldFooter = heldFooterRow(grouping.rows),
        compactAbove = grouping.rows.mapIndexed { index, row ->
            val above = grouping.rows.getOrNull(index - 1)?.lastItem()
            val item = row.lastItem()
            above != null && item != null && isCompactItem(above) && isCompactItem(item)
        },
        speeds = rowSpeeds(grouping, metricsByRun),
        tokens = rowTokens(grouping, metricsByRun),
        sessionSpeed = outputRate?.let(::outputRateTag),
        workingTokens = activeWorkingTokens(grouping, metricsByRun, working, heldFooterRow(grouping.rows)),
        turns = grouping.rows.filter { it is TimelineRow.Single && it.item is TimelineItem.User }.distinctBy { when (it) {
            is TimelineRow.Single -> it.turnKey
            is TimelineRow.Process -> it.turnKey
            is TimelineRow.Trigger -> it.key
        } }.mapNotNull { row ->
            val user = (row as? TimelineRow.Single)?.item as? TimelineItem.User ?: return@mapNotNull null
            val peer = parsePeerMessage(user.text)
            val firstLine = (peer?.body ?: user.text).lineSequence().firstOrNull { it.isNotBlank() }?.trim()
            val preview = if (peer == null) firstLine ?: L10n.uiText("timeline.attachmentTick")
                else listOfNotNull(peer.title.ifEmpty { peer.backendId }, firstLine).joinToString(" · ")
            TurnTick(row.key, preview.take(120), timelineItemTime(user), sourceTurn = user.event.turn)
        },
    )
}

private fun nativeMetricsByTurn(grouping: TimelineGrouping, metricsByRun: Map<String, RunMetrics>): Map<String, RunMetrics> =
    buildMap {
        for (row in grouping.rows) {
            val trigger = (row as? TimelineRow.Single)?.item ?: continue
            if (trigger !is TimelineItem.User && trigger !is TimelineItem.TaskNotification) continue
            val identities = (listOf(trigger.event.base) + trigger.event.sourceEvents).flatMap(::nativeEventIds)
            identities.firstNotNullOfOrNull { metricsByRun["native:$it"] }?.let { put(row.turnKey, it) }
        }
    }

private fun rowMetrics(grouping: TimelineGrouping, metricsByRun: Map<String, RunMetrics>): Map<String, RunMetrics> {
    if (metricsByRun.isEmpty()) return emptyMap()
    val byNativeTurn = nativeMetricsByTurn(grouping, metricsByRun)
    return buildMap {
        for (row in grouping.rows) {
            // An answer row, or a process block that closes its turn with an answer.
            val turnKey = when {
                row is TimelineRow.Single && row.settled && (row.item is TimelineItem.Assistant || row.answerText != null) -> row.turnKey
                row is TimelineRow.Process && row.settled && row.answerText != null -> row.turnKey
                else -> continue
            }
            val runMetrics = runIdFromTurnKey(turnKey)?.let { metricsByRun[it] } ?: byNativeTurn[turnKey] ?: continue
            put(row.key, runMetrics)
        }
    }
}

private fun rowSpeeds(grouping: TimelineGrouping, metricsByRun: Map<String, RunMetrics>): Map<String, SpeedTag> =
    rowMetrics(grouping, metricsByRun).mapNotNull { (key, metrics) -> speedTag(metrics)?.let { key to it } }.toMap()

private fun rowTokens(grouping: TimelineGrouping, metricsByRun: Map<String, RunMetrics>): Map<String, TokenTag> =
    rowMetrics(grouping, metricsByRun).mapNotNull { (key, metrics) -> tokenTag(metrics)?.let { key to it } }.toMap()

private fun activeWorkingTokens(
    grouping: TimelineGrouping,
    metricsByRun: Map<String, RunMetrics>,
    showsWorking: Boolean,
    heldFooter: String?,
): TokenTag? {
    if (!showsWorking || metricsByRun.isEmpty()) return null
    val activeRow = heldFooter?.let { key -> grouping.rows.lastOrNull { it.key == key } }
        ?: grouping.rows.lastOrNull { row ->
            (row is TimelineRow.Single && !row.settled) || (row is TimelineRow.Process && !row.settled)
        }
        ?: return null
    val turnKey = when (activeRow) {
        is TimelineRow.Single -> activeRow.turnKey
        is TimelineRow.Process -> activeRow.turnKey
        is TimelineRow.Trigger -> return null
    }
    val byNativeTurn = nativeMetricsByTurn(grouping, metricsByRun)
    val metrics = runIdFromTurnKey(turnKey)?.let { metricsByRun[it] } ?: byNativeTurn[turnKey] ?: return null
    return tokenTag(metrics)
}

private fun TimelineRow.lastItem(): TimelineItem? = when (this) {
    is TimelineRow.Process -> items.lastOrNull()
    is TimelineRow.Single -> item
    is TimelineRow.Trigger -> notices.lastOrNull()
}

private fun speedTag(metrics: RunMetrics): SpeedTag? {
    val rate = tokensPerSecond(metrics) ?: return null
    val estimated = metrics.tokens != RunMetricsTokenSource.PROVIDER
    return SpeedTag((if (estimated) "~" else "") + formatTokensPerSecond(rate) + " tok/s", estimated, speedDescription(metrics))
}

fun compactOutputTokens(value: Long): String = when {
    value >= 1_000_000L -> oneDecimal(value.toDouble() / 1_000_000.0) + "M"
    value >= 10_000L -> kotlin.math.round(value.toDouble() / 1_000.0).toLong().toString() + "k"
    value >= 1_000L -> oneDecimal(value.toDouble() / 1_000.0) + "k"
    else -> value.toString()
}

private fun oneDecimal(value: Double): String {
    val scaled = kotlin.math.round(value * 10.0).toLong()
    return "${scaled / 10}.${kotlin.math.abs(scaled % 10)}"
}

fun tokenTag(metrics: RunMetrics): TokenTag? {
    if (metrics.outputTokens <= 0L) return null
    val estimated = metrics.tokens != RunMetricsTokenSource.PROVIDER
    val label = "↓ " + (if (estimated) "~" else "") + compactOutputTokens(metrics.outputTokens) + " tokens"
    return TokenTag(metrics.outputTokens, label, estimated)
}

fun outputRateTag(sample: OutputRate): SpeedTag? {
    val rate = outputTokensPerSecond(sample) ?: return null
    val estimated = sample.tokens == RunMetricsTokenSource.ESTIMATED || sample.tokens == RunMetricsTokenSource.MIXED
    return SpeedTag((if (estimated) "~" else "") + formatTokensPerSecond(rate) + " tok/s", estimated, outputRateDescription(sample))
}
