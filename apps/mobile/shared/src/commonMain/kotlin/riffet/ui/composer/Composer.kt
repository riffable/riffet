package riffet.ui.composer

import riffet.ui.page.LocalAdaptiveWorkbenchLayout
import riffet.ui.page.LocalTightTabletopDock
import riffet.ui.app.AndroidShortcut
import riffet.ui.app.AndroidShortcutAction
import riffet.ui.page.dockHangRoom
import riffet.ui.page.dockHangSurface
import riffet.ui.gesture.riffetHorizontalScroll
import riffet.contracts.SessionGoal
import riffet.ui.design.riffetMaterial
import riffet.ui.design.materialContentBackground
import riffet.ui.design.MaterialRole
import riffet.ui.design.composerBottomGap
import riffet.ui.page.besideTabDock
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.offset
import riffet.ui.design.RiffetMaterialContent

import riffet.ui.design.cardEdge
import riffet.ui.design.floatingShadow
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.ComponentBackend
import androidx.compose.foundation.LocalIndication
import riffet.ui.timeline.Chevron
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.EmphasisWeight
import androidx.compose.ui.graphics.Color
import androidx.compose.animation.togetherWith
import riffet.ui.theme.animatePremultipliedColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.Crossfade
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.AnimatedContent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import riffet.i18n.L10n
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import riffet.ui.design.RiffetProgressIndicator as CircularProgressIndicator
import riffet.ui.icons.Icon
import riffet.ui.design.RiffetIconButton as IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import riffet.shared.createAppPreferences
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import riffet.ui.haptics.rememberAppHaptics
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import org.jetbrains.compose.resources.rememberResourceEnvironment
import riffet_mobile.shared.generated.resources.*
import riffet.ui.design.agentMarkTint
import androidx.compose.ui.graphics.isSpecified
import riffet.contracts.Attachment
import riffet.core.canRetry
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeSlashCatalog
import riffet.contracts.Run
import riffet.contracts.Session
import riffet.contracts.SessionControlSnapshot
import riffet.shared.PromptContextReference
import riffet.contracts.NativeContext
import riffet.ui.pickers.ContextGlyph
import riffet.shared.find
import riffet.shared.rankedSessionReferences
import riffet.shared.sessionReference
import riffet.ui.focus.LocalFocusCoordinator
import riffet.ui.focus.keepsFocusOnTap
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.state.SessionStore
import riffet.ui.state.canSend
import riffet.ui.state.inQueue
import riffet.ui.state.queuedActions
import riffet.ui.state.RiffetConnectionState
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.rememberUpdatedState

/*
 * The message composer, ported from `apps/web/src/app/session/Composer.tsx` and `ComposerDock.tsx`.
 *
 * ## Layout (the web's mobile composer)
 *
 * One rounded card: the input on top, then a footer row with the attach button, a single "发送设置"
 * chip (the context ring + the model's name; it opens the sheet with mode, permission and model), and the
 * send button — which turns into a stop button while a turn runs and the
 * draft is empty. The agent's todo list (`TodoDock`) and queued runs sit above
 * the card, like `ComposerDock`.
 *
 * An empty, unfocused session dock keeps its compact input height. The edit surface retains
 * its fill and shadow; model and action controls expand when the editor is focused.
 *
 * ## What is reproduced
 *
 *  - a queued message is a real `Run` in `queued` delivery state, listed in a card above the input
 *    with a primary steer/send action and a menu for the remaining actions: "停止并发送" interrupts
 *    the current turn and promotes that run, "编辑" restores its draft, and "移出队列" removes it;
 *  - while a turn is in flight, the send button means "加入队列"; interrupting is the queue's
 *    "停止并发送", so the input row keeps its width for the model chip (the web's phone layout);
 *  - an unknown HTTP result stays in the durable outbox; exact retries reuse its command identity.
 *    Recovery actions belong to the corresponding message and never silently release the queue.
 *
 * ## The phone decisions
 *
 *  - **The input is never disabled.** A disabled `BasicTextField` drops focus, and the stream flips
 *    through `Reconnecting` on every SSE redial — which used to close the keyboard mid-sentence.
 *    Only the send button reflects the connection.
 *  - **Enter.** A hardware Enter sends; Shift/Ctrl/Alt+Enter and the soft keyboard's return key
 *    insert a newline. On a phone the return key must stay a newline, so the send button is always
 *    visible.
 *  - **Slash commands.** The `/` menu (`SlashMenu.kt`) opens inside the card above the input: the
 *    backend's built-in commands for the leading token, its skills anywhere it loads them. A pick
 *    inserts the literal `/name `; there is no keyboard navigation, a row is tapped.
 */

/** The "发送设置" chip's content; null hides the chip. */
class ComposerSettings(
    val label: String,
    val icon: ImageVector?,
    val enabled: Boolean,
    val onOpen: () -> Unit,
    /** The model catalog is being read: the chevron spins. */
    val loading: Boolean = false,
    /** A model, mode or approval write is in flight: the chevron spins too, announced as switching. */
    val switching: Boolean = false,
    /** The catalog could not be read: the chevron becomes a warning; the chip still opens the sheet. */
    val error: Boolean = false,
    /** `Color.Unspecified` keeps an agent mark's own colours (the Codex gradient). */
    val iconTint: Color? = null,
    /** How full the agent's context window is; the ring leads the model name. Null, or not yet reported, draws none. */
    val context: NativeContext? = null,
    /**
     * The Agent's name ahead of [label] (the new-session page, mobile.md §9.13): the name in ink, the model in the
     * third ink, then a chevron. Null keeps the model alone.
     */
    val agent: String? = null,
    val anchorModifier: Modifier = Modifier,
)

/** A message to quote into the draft; [token] lets the same text be quoted twice. */
data class ComposerQuote(val text: String, val token: Long)

private val commandSpace = Regex("\\s+")
// The full-width ＠ too: a Chinese keyboard types it in place of @.
private val mentionPattern = Regex("(?:^|\\s)[@＠]([^\\s@＠]*)$")

/** A bare `/` or `@` is still opening the picker, not a message ready to send. */
private fun isBareComposerTrigger(text: String): Boolean {
    val trimmed = text.trim()
    return trimmed == "/" || trimmed == "@" || trimmed == "＠"
}

@Composable
fun Composer(
    store: SessionStore,
    session: Session,
    modifier: Modifier = Modifier,
    settings: ComposerSettings? = null,
    /** The newest plan, projected by the caller; it becomes the todo dock above the input card. */
    todos: List<TodoEntry> = emptyList(),
    /** The session's goal, projected by the caller; it sits above the todo dock. */
    goal: SessionGoal? = null,
    quote: ComposerQuote? = null,
    restoreRun: Run? = null,
    onRestoreHandled: (Run) -> Unit = {},
    capabilities: NativeBackendCapabilities? = null,
    /** False while the conversation cannot take a message (e.g. linked server offline). */
    acceptsMessages: Boolean = true,
    /** The conversation's linked server is offline; with this device's own connection down, the prompt says offline. */
    serverOffline: Boolean = false,
    /** True when the session is archived: locks input and send with an archived prompt. */
    archived: Boolean = false,
    /** True while a model/mode/config switch or startup is settling: keeps drafting open, holds Send. */
    configSwitching: Boolean = false,
    /** Background subagents running while the main agent is idle ([riffet.ui.timeline.TimelinePresentation.backgroundSubagents]). */
    background: Int = 0,
    /** A message is on its way: the transcript resumes following its tail. */
    onSubmit: () -> Unit = {},
    writeScope: CoroutineScope? = null,
    /** The assistant's capability packs; an installed one with an entry shows as a chip above the card. */
    packs: List<riffet.contracts.AssistantPack> = emptyList(),
    /** The members and Agents `@` can call; null where it calls no one. */
    mentions: MentionTargets? = null,
    /** API client for `@` project file search. */
    api: riffet.shared.RiffetApi? = null,
    /** Intercepts workbench-local `/` commands (e.g. /model, /plan, /diff, /terminal, /context, /rename). Returns true if handled. */
    onWorkbenchCommand: ((command: String, arg: String) -> Boolean)? = null,
    /** Extra workbench `/` commands offered in the slash popup. */
    workbenchCommands: List<riffet.contracts.NativeSlashItem> = emptyList(),
    /** Auto-opens the session terminal when a terminal-output slash command is submitted. */
    onOpenTerminal: (() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val scope = rememberCoroutineScope()
    val haptics = rememberAppHaptics()

    val working by store.working.collectAsState()
    val status by store.status.collectAsState()
    val control by store.control.collectAsState()
    val sessionList by store.list.collectAsState() // compose-pitfalls: allow active session composer
    val queued by store.queued.collectAsState()
    val uncertain by store.uncertain.collectAsState()
    val sendState by store.sendState.collectAsState()
    val canStopStartingRun by store.canStopStartingRun.collectAsState()
    val connection by store.connection.collectAsState()
    val connectionView by store.connectionView.collectAsState()
    // Catching up still sends (an uncertain result is the outbox's); only archived or a server known to be gone does not.
    val connected = !archived && acceptsMessages && connectionView.canSend
    val offline = serverOffline || !connectionView.canSend

    val drafts = LocalComposerDrafts.current
    val draft = remember(drafts, session.id) { drafts?.draftFor(session.id) ?: ComposerDraft() }
    var text by draft.text
    var attachments by draft.attachments
    var references by draft.references
    SideEffect { drafts?.save(session.id, draft) }
    DisposableEffect(drafts, session.id) {
        onDispose { drafts?.save(session.id, draft) }
    }
    var thumbnails by remember(session.id) { mutableStateOf<Map<String, ImageBitmap>>(emptyMap()) }
    val inputFocus = remember { FocusRequester() }
    // Keep renderable copy rather than freezing the language when a validation or upload fails.
    var localError by remember(session.id) { mutableStateOf<(@Composable () -> String)?>(null) }
    val serverId = sessionList.objectServers[session.id]
    var slash by remember(store, serverId, session.id, session.agent, session.backendProfileId) { mutableStateOf<NativeSlashCatalog?>(null) }
    // The `@` picks of this draft; the ones whose `@name` is still in the text go with the message.

    // Discovery can spawn the backend's CLI; the menu simply stays closed until it answers.
    LaunchedEffect(store, serverId, session.id, session.agent, session.backendProfileId) {
        slash = try {
            store.slashCatalog(session)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            null
        }
    }

    // A tab asked for this composer's focus (the 团队 panel's talk action): taken once.
    val focusRequest = LocalComposerFocusRequest.current
    val focusAsked = focusRequest?.pending == true
    LaunchedEffect(focusAsked) {
        if (!focusAsked) return@LaunchedEffect
        focusRequest?.pending = false
        androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame focus yield
        inputFocus.requestFocus()
    }

    LaunchedEffect(quote) {
        val quoted = quote ?: return@LaunchedEffect
        val block = quoted.text.lines().joinToString("\n") { "> $it" }
        text = if (text.isBlank()) "$block\n\n" else "${text.trimEnd()}\n\n$block\n\n"
        drafts?.save(session.id, draft)
        inputFocus.requestFocus()
    }

    suspend fun restore(run: Run, prepend: Boolean) {
        try {
            val accepted = store.restoreQueued(run) { restored ->
                text = when {
                    text.isBlank() || text == restored.text -> restored.text
                    prepend -> "${restored.text}\n$text"
                    else -> "$text\n\n${restored.text}"
                }
                val files = restored.attachments.filter { saved -> attachments.none { it.id == saved.id } }
                attachments = if (prepend) files + attachments else attachments + files
                references = riffet.shared.mergeRestoredReferences(references, restored.context)
                drafts?.save(session.id, draft)
                if (drafts?.flush() == false) error(getString(Res.string.composer_restore_failed))
            }
            if (accepted) inputFocus.requestFocus()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            localError = { error.message ?: stringResource(Res.string.composer_restore_failed) }
        }
    }

    LaunchedEffect(restoreRun?.id) {
        val run = restoreRun ?: return@LaunchedEffect
        try {
            restore(run, prepend = false)
        } finally {
            onRestoreHandled(run)
        }
    }

    val (picker, upload) = rememberComposerUploads(
        store, draft, session.projectId, serverId.orEmpty(), enabled = !archived, inlineOnly = session.agent == "chat",
        onError = { message -> localError = message?.let { { it } } },
    ) {
        thumbnails = thumbnails + it
        drafts?.save(session.id, draft)
    }
    val uploading = upload != null

    val awaitingSubmission = uncertain.any { it.canRetry() }

    val dictation = rememberComposerDictation(store)
    val noDictation = remember { MutableStateFlow(DictationState()) }
    val dictationState by (dictation?.state ?: noDictation).collectAsState()

    val canSteerNow = canSteerTurn(control, status, capabilities, configSwitching, uncertain.isNotEmpty())
    val draftSteerable = canSteerDraft(
        text = text,
        attachments = attachments,
        pendingAttachmentMimes = if (uploading) listOf("") else emptyList(),
        references = references,
        capabilities = capabilities,
        slash = slash,
    )
    val steer = store.prefersSteerWhileRunning() && canSteerNow && draftSteerable
    fun submit(enqueue: Boolean = false) {
        val prompt = text.trim()
        if (prompt.isEmpty() || isBareComposerTrigger(prompt) || uploading || !connected || configSwitching || awaitingSubmission) return
        if (!enqueue && prompt.startsWith("/") && onWorkbenchCommand != null) {
            val parts = prompt.substring(1).trim().split(commandSpace, limit = 2)
            val cmd = parts.firstOrNull().orEmpty().lowercase()
            val arg = parts.getOrNull(1).orEmpty().trim()
            if (cmd.isNotEmpty() && onWorkbenchCommand(cmd, arg)) {
                localError = null
                text = ""
                drafts?.save(session.id, draft)
                haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                return
            }
        }
        val submission = slashSubmission(prompt, slash, capabilities)
        if (submission == SlashSubmission.REJECT) {
            localError = { L10n.errorText("COMMAND_UNAVAILABLE").orEmpty() }
            return
        }
        if (session.agent == "chat" && attachments.any { it.size > MAX_ATTACHMENT_BYTES }) {
            localError = { stringResource(Res.string.composer_chat_attachment_limit) }
            return
        }
        val queue = enqueue || !steer || submission != SlashSubmission.MESSAGE
        localError = null
        store.clearComposerMessages()
        onSubmit()
        val completion = draft.submit(writeScope ?: scope, { drafts?.save(session.id, draft) }) { submitted, sent, sentContext, onStored ->
            val called = mentions?.named(submitted).orEmpty()
            // A queued message calls who it mentions as well, as on the web.
            if (called.isNotEmpty()) store.sendMentioning(submitted, sent, sentContext, called, enqueue = queue, onStored = onStored)
            else if (queue) store.enqueue(submitted, sent, sentContext, onStored)
            else store.send(submitted, sent, sentContext, false, onStored)
        }
        scope.launch {
            if (completion.await()) {
                val retained = attachments.mapTo(mutableSetOf()) { it.id }
                thumbnails = thumbnails.filterKeys { it in retained }
                haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                if (submission == SlashSubmission.TERMINAL) onOpenTerminal?.invoke()
            }
        }
    }

    val supportsSteer = capabilities?.supportsSteer == true
    val supportsSessionReferences = capabilities?.supportsSessionReferences == true
    val supportsTargetedStop = capabilities?.supportsTargetedStop == true
    val supportsInterrupt = capabilities?.supportsInterrupt != false
    val busy = sendState.sending || sendState.interrupting
    val governed = control != null
    val turnCanStop = control?.activeTurn?.canStop == true
    val turnCanSteer = control?.activeTurn?.canSteer == true
    val stopAvailable = canStopStartingRun || turnCanStop ||
        (supportsInterrupt && (background > 0 || !governed && working))
    val stopEnabled = !serverOffline && connection is RiffetConnectionState.Live &&
        stopAvailable && !sendState.interrupting && (!sendState.sending || control?.stops != null)
    Column(
        modifier = modifier
            .fillMaxWidth()
            // The docks above the card too: expanding the todo list or editing a queued message
            // mid-sentence must not close the keyboard.
            .keepsFocusOnTap()
            // In the 团队 tab's dock the card stands right on the bar it runs on into, and later on the keyboard.
            .padding(start = metrics.pageInset, end = metrics.pageInset,
                top = metrics.controlInset / 2, bottom = if (riffet.ui.page.LocalTabDockMerge.current != null) 0.dp else metrics.composerBottomGap),
        verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 3),
    ) {
        // Dock order matches the web's `ComposerDock`: the goal, then the todos, then the queue. A
        // goal is what the session is *for*, so it reads above the checklist that serves it.
        goal?.let { GoalDock(goal = it) }
        TodoDock(todos = todos)

        if (queued.isNotEmpty()) {
            QueueSection(
                queued = queued,
                running = working && supportsTargetedStop,
                control = control,
                canSendNow = supportsTargetedStop && (!governed || control?.capabilities?.canSendNow == true),
                unconfirmed = (control?.held ?: status?.queue?.held)?.reason == riffet.contracts.NativeQueueHoldReason.UNCONFIRMED,
                pendingRunIds = sendState.pendingRunIds,
                enabled = connected && !busy,
                onSendNow = { run ->
                    if (supportsTargetedStop && (governed && turnCanStop && control?.capabilities?.canSendNow == true || !governed)) scope.launch { store.sendQueuedNow(run) }
                },
                onSteer = if (governed && turnCanSteer || !governed && supportsSteer && status?.activeTurn != null) ({ run ->
                    val target = status?.activeTurn?.target() ?: control?.activeTurn?.let { turn ->
                        val sessionId = turn.nativeSessionId
                        val turnId = turn.nativeTurnId ?: turn.turnId
                        if (sessionId != null && turnId != null) riffet.contracts.NativeTurnTarget(sessionId, turnId) else null
                    }
                    if (target != null) { scope.launch { store.steerQueued(run, target) } }
                }) else null,
                steerEnabled = if (governed) turnCanSteer && connection is RiffetConnectionState.Live && uncertain.isEmpty()
                    else connection is RiffetConnectionState.Live && status?.phase == riffet.contracts.NativeStatusPhase.BUSY && status?.interaction == null && uncertain.isEmpty(),
                canSteerRun = { run -> canSteerQueuedRun(run, capabilities, slash) },
                onEdit = { run -> scope.launch { restore(run, prepend = true) } },
                onCancel = { run -> scope.launch { store.cancelRun(run) } },
            )
        }

        // A terminal holding the conversation is its only writer: the bar takes the card's place.
        if (session.terminalHold != null) TerminalHoldBar(store = store, sessionId = session.id, modifier = Modifier.besideTabDock()) else ComposerCard(
            modifier = Modifier.besideTabDock(),
            text = text,
            onTextChange = { text = it },
            placeholder = stringResource(
                when {
                    archived -> Res.string.composer_placeholder_archived
                    offline -> Res.string.composer_placeholder_offline
                    steer -> Res.string.composer_placeholder_steer
                    working -> Res.string.composer_placeholder_queued
                    else -> Res.string.composer_placeholder_online
                },
            ),
            inputEnabled = !archived,
            attachments = attachments,
            thumbnails = thumbnails,
            upload = upload,
            onRemoveAttachment = { id ->
                attachments = attachments.filterNot { it.id == id }
                thumbnails = thumbnails - id
            },
            onAttach = if (!archived && picker.available) ({ picker.launch() }) else null,
            settings = settings,
            running = working || turnCanStop || canStopStartingRun,
            background = background,
            onStop = if (sendState.interrupting || stopAvailable) ({ scope.launch { store.interrupt(session.id) } }) else null,
            stopping = sendState.interrupting,
            stopEnabled = stopEnabled,
            sendEnabled = connected && !configSwitching && text.isNotBlank() && !isBareComposerTrigger(text) && !uploading && !busy && !awaitingSubmission && !dictationState.active,
            sendBusy = sendState.sending,
            onSend = { submit() },
            onQueue = if (steer) ({ submit(enqueue = true) }) else null,
            sendDescription = if (sessionList.settings?.composerRunningBehavior == "steer" && steer) stringResource(Res.string.composer_steer_action) else if (working) stringResource(Res.string.composer_send_queued) else stringResource(Res.string.composer_send),
            allowCompact = riffet.ui.page.LocalTabletPanes.current == null,
            focusRequester = inputFocus,
            slash = slash,
            extraCommands = workbenchCommands,
            sessionCandidates = if (supportsSessionReferences) sessionList.sessions else emptyList(),
            sessionProjects = sessionList.projects,
            referenceSessionId = session.id,
            referenceProjectId = session.projectId,
            sessionReferences = references.filter { it.kind == "session" },
            onReferenceSession = { selected: Session ->
                if (references.count { it.kind == "session" } >= 5) localError = { stringResource(Res.string.session_reference_limit) }
                else if (references.none { it.sessionId == selected.id }) references = references + sessionReference(selected)
            }.takeIf { supportsSessionReferences },
            onOpenSessionReference = riffet.ui.timeline.LocalSessionReferenceOpen.current?.let { open -> { reference ->
                drafts?.save(session.id, draft)
                reference.sessionId?.let(open)
            } },
            onRemoveSessionReference = { reference -> references = references - reference },
            onSearchFiles = remember(api, session.id, session.projectId, archived) {
                val projectId = session.projectId
                if (api != null && projectId != null && !archived) ({ query: String ->
                    api.forServer(api.serverOf(session.id)).find(projectId, query)
                }) else null
            },
            onReferenceFile = { path ->
                if (references.none { it.kind != "session" && it.path == path }) {
                    references = references + PromptContextReference(path = path, title = path.substringAfterLast('/'))
                }
            },
            dictation = dictation,
            mentions = mentions,
            mentionTokens = mentions?.tokens.orEmpty(),
        )

        // One block, so the column's gap below the card is paid once, and only while it is open.
        Reveal(ComposerNotices(references, localError?.invoke(), sendState.error).takeIf { it.any }) { notices ->
            Column(verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 3)) {
                notices.references.filter { it.kind != "session" }.forEach { reference ->
                    riffet.ui.design.RiffetTextButton(onClick = { references = references - reference }) {
                        Text(stringResource(Res.string.composer_quote_reference, reference.path + reference.line?.let { ":$it" }.orEmpty()))
                    }
                }
                notices.local?.let { message ->
                    Text(text = message, style = typography.caption, color = colors.danger)
                }
                notices.send?.let { message ->
                    Text(text = message, style = typography.caption, color = colors.danger)
                }
            }
        }
        // Submission recovery is attached to its timeline message. Composer notices must not
        // repeat it or survive after an incoming receipt has corrected that message.
    }
}

/** What sits under the input card: quoted references and the two error lines; [any] is whether there is something to show. */
private data class ComposerNotices(val references: List<PromptContextReference>, val local: String?, val send: String?) {
    val any: Boolean get() = references.isNotEmpty() || local != null || send != null
}

/**
 * A composer's voice input: one controller per composer, offered once voice input is on in settings (docs/VOICE.md §6), and
 * kept while a dictation is under way even if voice input is turned off meanwhile. Null where this host cannot record.
 */
@Composable
internal fun rememberComposerDictation(store: SessionStore): DictationController? {
    val scope = rememberCoroutineScope()
    val microphone = rememberDictationMicrophone()
    val dictation = remember(store, microphone) { microphone?.let { store.dictation(scope, it) } }
    DisposableEffect(dictation) { onDispose { dictation?.close() } }
    val idle = remember { MutableStateFlow(DictationState()) }
    val state by (dictation?.state ?: idle).collectAsState()
    val list by store.list.collectAsState() // compose-pitfalls: allow active composer dictation config
    return dictation?.takeIf { list.settings?.voiceInput?.recognizer != null || state.active }
}

/** Where the composer card sits in its window, written as it is placed and read when a hold begins; not state. */
private class CardBounds {
    var coordinates: LayoutCoordinates? = null
    /** Read once, when a hold begins; layout only keeps the handle. */
    val rect: Rect get() = coordinates?.takeIf { it.isAttached }?.boundsInWindow() ?: Rect.Zero
}

/**
 * A shared light outline for the goal and todo docks above the filled composer.
 */
internal val ComposerOutline = 0.75.dp

/**
 * The composer card itself, shared by the session dock and the project home's hero composer.
 *
 * @param running a turn is in flight: the send button queues, and with an empty draft it is a stop.
 * @param background background work alone (no turn) also offers the stop; the send button stays a send.
 * @param allowCompact collapse to the input alone while unfocused and empty (the dock only).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ComposerCard(
    text: String,
    onTextChange: (String) -> Unit,
    placeholder: String,
    attachments: List<Attachment>,
    thumbnails: Map<String, ImageBitmap>,
    upload: UploadBatch?,
    onRemoveAttachment: (String) -> Unit,
    onAttach: (() -> Unit)?,
    settings: ComposerSettings?,
    sendEnabled: Boolean,
    sendBusy: Boolean,
    onSend: () -> Unit,
    sendDescription: String? = null,
    modifier: Modifier = Modifier,
    hero: Boolean = false,
    /** Minimum visible editor lines on the new-session page; session composers keep their own size. */
    heroMinLines: Int = 1,
    running: Boolean = false,
    /** Background subagents running while idle: the stop button shows for them too, as "停止后台任务". */
    background: Int = 0,
    onStop: (() -> Unit)? = null,
    onQueue: (() -> Unit)? = null,
    stopping: Boolean = false,
    stopEnabled: Boolean = false,
    allowCompact: Boolean = false,
    inputEnabled: Boolean = true,
    focusRequester: FocusRequester = remember { FocusRequester() },
    /** The `/` menu's catalog; null offers no menu. */
    slash: NativeSlashCatalog? = null,
    /** Workbench-local `/` commands merged into the slash menu. */
    extraCommands: List<riffet.contracts.NativeSlashItem> = emptyList(),
    sessionCandidates: List<Session> = emptyList(),
    sessionProjects: List<riffet.contracts.Project> = emptyList(),
    referenceSessionId: String? = null,
    referenceProjectId: String? = null,
    sessionReferences: List<PromptContextReference> = emptyList(),
    onReferenceSession: ((Session) -> Unit)? = null,
    onOpenSessionReference: ((PromptContextReference) -> Unit)? = null,
    onRemoveSessionReference: ((PromptContextReference) -> Unit)? = null,
    /** Searches project files for `@` mentions. */
    onSearchFiles: (suspend (query: String) -> List<riffet.contracts.FileEntry>)? = null,
    /** Attaches a picked project file path as a prompt context reference. */
    onReferenceFile: ((path: String) -> Unit)? = null,
    /** Voice input; null leaves the mic out (voice input is off, or this host cannot record). */
    dictation: DictationController? = null,
    /** The members and Agents `@` offers above the sessions; null offers none. */
    mentions: MentionTargets? = null,
    /** The `@name` texts already inserted: a backspace into one takes it whole. */
    mentionTokens: List<String> = emptyList(),
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val adaptive = LocalAdaptiveWorkbenchLayout.current
    val smallWindow = adaptive?.small == true && !hero
    val singleLineDock = smallWindow || LocalTightTabletopDock.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    rememberResourceEnvironment()
    val stoppable = stopping || running || background > 0
    val stopDescription = if (stopping) L10n.uiText("activity.state.stopping") else if (running) stringResource(Res.string.composer_stop) else stringResource(Res.string.composer_stop_background)
    // In a merged dock the lower corners follow the tab bar's face (`TabDockMerge.shape`).
    val shape = riffet.ui.page.LocalTabDockMerge.current?.shape(LocalInterfaceStyle.current.composerRadius)
        ?: RoundedCornerShape(LocalInterfaceStyle.current.composerRadius)
    val interactionSource = remember { MutableInteractionSource() }
    val scrollState = rememberScrollState()
    var focused by remember { mutableStateOf(false) }
    var smallTyping by remember { mutableStateOf(false) }
    val noDictation = remember { MutableStateFlow(DictationState()) }
    val dictationState by (dictation?.state ?: noDictation).collectAsState()
    val dictating = dictationState.active
    if (focused || dictating) LocalFocusCoordinator.current.EditingEffect()
    // Voice mode (docs/design/system/surfaces.md「语音输入（触屏）」): hold to talk in place of the keyboard, kept on this device.
    val preferences = remember { createAppPreferences() }
    var voiceMode by remember { mutableStateOf(ComposerVoiceMode.isOn(preferences)) }
    val voice = dictation != null && voiceMode && !smallWindow
    var hold by remember { mutableStateOf<HoldSession?>(null) }
    val smallVoiceBar = smallWindow && !smallTyping && !focused && (!dictating || hold != null)
    val cardBounds = remember { CardBounds() }
    val haptics = rememberAppHaptics()
    // The draft as the press found it: sentences landing mid-hold must not move the bar from under the finger.
    val draftEmpty = hold?.emptyDraft ?: text.isEmpty()
    val windowHeight = LocalWindowInfo.current.containerSize.height.toFloat()
    val holdPresence = remember { MutableTransitionState(false) }
    val uploading = upload != null
    val foldable = allowCompact && text.isEmpty() && attachments.isEmpty() && sessionReferences.isEmpty() && !uploading && !dictating && !voice
    val compact = foldable && !focused
    val unfold = rememberDockUnfold(foldable, focused)
    // The tonal composer's size describes the whole capsule, including its action row.
    // Applying composerMinHeight to the text field alone made an empty hero unnecessarily tall.
    val tonalHero = hero && LocalInterfaceStyle.current.components.composer.tonal
    val footerHeight = metrics.controlHeight + metrics.controlInset
    val inputMinHeight = (if (tonalHero) metrics.composerMinHeight - footerHeight else metrics.inputMinHeight)
        .coerceAtLeast(metrics.inputMinHeight)
    val inputMaxHeight = (metrics.composerMaxHeight - footerHeight)
        .coerceAtLeast(inputMinHeight)
    // The tools are one tight group; the send button's visible disc sits inside its touch target by `sendRing`.
    val toolWidth = metrics.buttonHeight
    val sendRing = (metrics.controlHeight - metrics.sendButtonSize) / 2
    val footerTop = metrics.controlInset / 6
    val holdBarGap = metrics.controlInset * 2 / 3
    // The caller owns the text; the selection lives here, because the `/` menu reads the caret.
    // A text set from outside (a quote, a cleared draft) puts the caret at its end.
    var field by remember { mutableStateOf(TextFieldValue(text, TextRange(text.length))) }
    val value = if (field.text == text) field else TextFieldValue(text, TextRange(text.length))
    val changeText by rememberUpdatedState(onTextChange)
    // What is said goes where the caret was; the caret follows it.
    val dictationTarget = remember {
        object : DictationTarget {
            override fun replaceDraft(text: String, caret: Int) {
                field = TextFieldValue(text, TextRange(caret.coerceIn(0, text.length)))
                changeText(text)
            }
        }
    }
    val keyboard = LocalSoftwareKeyboardController.current
    val focusManager = LocalFocusManager.current
    val ime = WindowInsets.ime
    val imeDensity = LocalDensity.current
    val windowInfo = LocalWindowInfo.current
    var restoringIme by remember { mutableStateOf(false) }
    var wantsIme by remember { mutableStateOf(false) }
    LaunchedEffect(smallTyping) {
        if (smallTyping) {
            androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame IME focus yield
            focusRequester.requestFocus()
            keyboard?.show()
        }
    }
    val previousWindow = remember { arrayOf(adaptive) }
    val latestWindow by rememberUpdatedState(adaptive)
    val holdWindow = remember { arrayOf(adaptive) }
    val holdSize = remember { arrayOf(windowInfo.containerSize) }
    val holdScope = rememberCoroutineScope()
    if (riffet.ui.state.lifecycleTraceEnabled() && dictation != null) LaunchedEffect(adaptive, dictationState.phase) {
        riffet.ui.state.lifecycleTrace("dictation ${dictation.hashCode()} ${dictationState.phase} ${adaptive?.width} x ${adaptive?.height}")
    }
    LaunchedEffect(adaptive) {
        if (previousWindow[0] != adaptive) {
            previousWindow[0] = adaptive
            if ((focused || wantsIme || restoringIme) && !voice && !dictating) {
                restoringIme = wantsIme || restoringIme || ime.getBottom(imeDensity) > 0
                if (smallWindow) smallTyping = true
                androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame display-switch focus yield
                focusRequester.requestFocus()
                if (restoringIme) {
                    // On an inner/outer display switch Android can finish hiding the old IME
                    // after laying out the new window. Let that handoff finish before opening it.
                    withTimeoutOrNull(riffet.ui.focus.KEYBOARD_HANDOFF_MS * 2) {
                        snapshotFlow { ime.getBottom(imeDensity) }.first { it == 0 }
                    }
                    withTimeoutOrNull(riffet.ui.focus.KEYBOARD_HANDOFF_MS) {
                        snapshotFlow { windowInfo.isWindowFocused }.first { it }
                    }
                    androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame IME handoff yield
                    focusRequester.requestFocus()
                    keyboard?.show()
                    withTimeoutOrNull(riffet.ui.focus.KEYBOARD_HANDOFF_MS) {
                        snapshotFlow { ime.getBottom(imeDensity) }.first { it > 0 }
                    }
                }
            }
            restoringIme = false
        }
    }
    val readyToSend = sendEnabled && !isBareComposerTrigger(text)
    val sendText = {
        onSend()
        if (smallWindow) {
            smallTyping = false
            wantsIme = false
            keyboard?.hide()
            focusManager.clearFocus()
        }
    }
    AndroidShortcutAction(AndroidShortcut.send, sendDescription ?: stringResource(Res.string.composer_send)) {
        if (!readyToSend || dictating) false else { sendText(); true }
    }
    AndroidShortcutAction(AndroidShortcut.interrupt, stopDescription) {
        if (!stoppable || !stopEnabled || stopping || dictating || onStop == null) false else { onStop(); true }
    }
    fun setVoice(on: Boolean) {
        voiceMode = on
        ComposerVoiceMode.set(preferences, on)
        if (on) { keyboard?.hide(); focusManager.clearFocus() } else { focusRequester.requestFocus(); keyboard?.show() }
    }
    // After a release the overlay is gone and the bar waits for the last sentence; it takes no new hold until the text lands.
    val holdFinishing = hold?.released == true && dictationState.phase == DictationPhase.Finishing
    val holdEnabled = !dictating || hold?.released == false
    val holdPress: () -> Unit = {
        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        holdWindow[0] = adaptive
        holdSize[0] = windowInfo.containerSize
        hold = cardBounds.rect.let { HoldSession(it, emptyDraft = text.isEmpty(), docked = holdDocked(it, windowHeight)) }
        dictation?.start(value.text, value.selection.min, value.selection.max, dictationTarget)
    }
    val holdZone: (Boolean) -> Unit = { cancelling ->
        haptics.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
        hold = hold?.copy(cancelling = cancelling)
    }
    val holdEnd: (HoldEnd) -> Unit = { end ->
        when (end) {
            // A tap records hands-free: the recording bar takes over the footer.
            HoldEnd.Tap -> hold = null
            HoldEnd.Cancel -> { dictation?.cancel(); hold = null }
            HoldEnd.Finish -> { hold = hold?.copy(cancelling = false, released = true); dictation?.finish() }
            HoldEnd.Interrupted -> holdScope.launch {
                val interrupted = hold
                androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame hold-cancel settle yield
                if (hold !== interrupted) return@launch
                when {
                    holdWindow[0] != latestWindow || holdSize[0] != windowInfo.containerSize -> hold = null
                    interrupted?.cancelling == true -> { dictation?.cancel(); hold = null }
                    else -> {
                        hold = interrupted?.copy(released = true)
                        dictation?.finish()
                    }
                }
            }
        }
        Unit
    }
    // The hold is over once the text has landed; a failure keeps it until retry or discard.
    LaunchedEffect(dictationState.phase) {
        when (dictationState.phase) {
            DictationPhase.Idle -> hold = null
            DictationPhase.Failed -> hold = hold?.copy(cancelling = false, released = true)
            else -> {}
        }
    }
    val trigger = if ((slash != null || extraCommands.isNotEmpty()) && focused && value.selection.collapsed) detectSlashTrigger(value.text, value.selection.start) else null
    val slashGroups = remember(slash, extraCommands, trigger) {
        if (trigger == null) emptyList() else buildList {
            val base = slash?.groupsFor(trigger).orEmpty()
            val providerCmdNames = base.filter { !it.first }.flatMap { it.second }.mapTo(mutableSetOf()) { it.name.lowercase() }
            val matchedExtra = if (trigger.start == 0) {
                extraCommands.filter { item ->
                    item.name.lowercase() !in providerCmdNames &&
                        (trigger.query.isEmpty() || item.name.contains(trigger.query, ignoreCase = true) ||
                            item.description.orEmpty().contains(trigger.query, ignoreCase = true))
                }
            } else emptyList()
            if (matchedExtra.isNotEmpty()) {
                val existingCmds = base.firstOrNull { !it.first }?.second.orEmpty()
                add(false to (matchedExtra + existingCmds))
                base.filter { it.first }.forEach(::add)
            } else {
                addAll(base)
            }
        }
    }
    var referenceHighlight by remember { mutableStateOf(0) }
    var dismissedMention by remember { mutableStateOf<Pair<String, Int>?>(null) }
    val mention = if ((onReferenceSession != null || mentions != null || onSearchFiles != null) && focused && value.selection.collapsed && dismissedMention != (value.text to value.selection.start))
        mentionPattern.find(value.text.take(value.selection.start)) else null
    val mentionQuery = mention?.groupValues?.get(1)
    val mentionStart = mentionQuery?.let { value.selection.start - it.length - 1 }
    // Ranks every session: only while an @ mention is open, and once per query, not per keystroke.
    val referenceItems = remember(sessionCandidates, sessionProjects, mentionQuery, referenceSessionId, referenceProjectId) {
        if (mentionQuery == null) emptyList() else rankedSessionReferences(sessionCandidates, sessionProjects, mentionQuery, referenceSessionId, referenceProjectId)
    }
    var fileItems by remember { mutableStateOf<List<riffet.contracts.FileEntry>>(emptyList()) }
    val latestSearchFiles by rememberUpdatedState(onSearchFiles)
    val canSearchFiles = onSearchFiles != null
    LaunchedEffect(mentionQuery, canSearchFiles) {
        val search = latestSearchFiles
        val q = mentionQuery
        if (search == null || q == null) {
            fileItems = emptyList()
            return@LaunchedEffect
        }
        kotlinx.coroutines.delay(180)
        fileItems = try {
            search(q).filter { it.kind == riffet.contracts.FileEntryKind.FILE }.take(8)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            emptyList()
        }
    }

    val mentionNeedle = mentionQuery.orEmpty()
    val mentionMembers = remember(mentions, mentionNeedle) { mentions?.members.orEmpty().filter { it.member.name.contains(mentionNeedle, ignoreCase = true) } }
    val mentionAgents = remember(mentions, mentionNeedle) { mentions?.agents.orEmpty().filter { it.label.contains(mentionNeedle, ignoreCase = true) } }
    // Writes `@name ` where the `@` was typed.
    val insertMention: (String) -> Unit = { label ->
        val start = mentionStart ?: value.selection.start
        val inserted = "@$label "
        val next = value.text.replaceRange(start, value.selection.start, inserted)
        field = TextFieldValue(next, TextRange(start + inserted.length))
        onTextChange(next)
    }

    LaunchedEffect(text) {
        if (scrollState.maxValue > 0) scrollState.scrollTo(scrollState.maxValue)
    }

    // Android keeps focus in the field when the keyboard is put away (back, the keyboard's own hide
    // key), so the dock stayed open around an empty draft. Putting the keyboard away is leaving the
    // composer: focus goes, and so does a draft of nothing but blank lines (a return the keyboard
    // commits around a send), so the dock folds back to its resting state. A hardware keyboard never
    // shows the soft one and is left alone.
    if (allowCompact || smallWindow) {
        val currentText by rememberUpdatedState(text)
        val textChange by rememberUpdatedState(onTextChange)
        val hasFocus by rememberUpdatedState(focused)
        LaunchedEffect(ime, imeDensity) {
            var shown = false
            snapshotFlow { ime.getBottom(imeDensity) > 0 }.collect { open ->
                if (open && hasFocus) wantsIme = true
                if (shown && !open && !restoringIme && windowInfo.isWindowFocused) {
                    // A display switch can clear editor focus before its new viewport is laid out.
                    // Ordinary keyboard dismissals settle without changing the window.
                    val beforeHide = previousWindow[0]
                    androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame IME dismissal yield
                    if (!restoringIme && previousWindow[0] == beforeHide) {
                        wantsIme = false
                        if (hasFocus && !smallWindow) {
                            focusManager.clearFocus()
                            if (currentText.isNotEmpty() && currentText.isBlank()) textChange("")
                        }
                    }
                }
                shown = open
            }
        }
    }

    val raisedHero = hero && LocalInterfaceStyle.current.components.surfaces.card == riffet.ui.design.CardPresentation.STEPPED
    // The 团队 tab's dock: the card's surface hangs down behind the tab bar, which keeps the page's room as it was.
    val dockMerge = riffet.ui.page.LocalTabDockMerge.current
    // On the session page, the body yields space to the footer and scrolls when the keyboard shrinks
    // the viewport. The home composer keeps its intrinsic input height inside its scrolling page.
    Column(
        modifier = modifier
            .fillMaxWidth()
            .dockHangRoom(dockMerge)
            .keepsFocusOnTap()
            // The home's composer is the page itself, not a layer over it: nothing scrolls behind it
            // to blur, so it is solid, the strongest surface on the page, and the tools under it stay
            // quieter. Where cards are a quiet fill on a white page ([CardPresentation.STEPPED]) the
            // strongest surface is the raised paper with its shadow; elsewhere it is the card. In a
            // session it floats over the transcript as glass.
            .onGloballyPositioned { cardBounds.coordinates = it }
            .then(if (hero && !raisedHero) Modifier else Modifier.floatingShadow(shape, lifted = focused, outlined = dockMerge == null))
            .clip(shape)
            .then(if (hero) Modifier.background(materialContentBackground(
                    if (raisedHero) LocalRiffetSurfaces.current.floating else LocalRiffetSurfaces.current.card), shape)
                else Modifier.riffetMaterial(MaterialRole.COMPOSER, shape, LocalRiffetSurfaces.current.floating))
            .dockHangSurface(dockMerge),
    ) {
        // The overlay leaves as the finger lifts, in one motion, while the last sentence finishes in the bar; a failure brings it
        // back. Its popup leaves a zero-size node where it is called: here, inside the card, where nothing spaces it. Called next
        // to the card, the caller's spaced column gave it a gap, and the page above moved by that gap as the overlay came and went.
        HoldToTalkOverlay(hold?.takeIf { !it.released || dictationState.phase == DictationPhase.Failed }, dictationState, holdPresence,
            onRetry = { dictation?.retry() },
            onDiscard = { dictation?.cancel(); hold = null })
        RiffetMaterialContent {
        if (singleLineDock && dictating && dictation != null && hold == null) {
            DictationBar(
                state = dictationState,
                onFinish = dictation::finish,
                onCancel = dictation::cancel,
                onRetry = dictation::retry,
                modifier = Modifier.fillMaxWidth().padding(horizontal = metrics.controlInset),
            )
        } else if (smallVoiceBar) {
            Row(
                Modifier.fillMaxWidth().height(metrics.buttonHeight),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
            ) {
                IconButton(onClick = { smallTyping = true }, modifier = Modifier.size(metrics.buttonHeight)) {
                    Icon(RiffetIcons.Keyboard, stringResource(Res.string.composer_keyboard), tint = colors.fg,
                        modifier = Modifier.size(metrics.iconSize))
                }
                HoldToTalkBar(
                    pressed = hold?.released == false, finishing = holdFinishing, enabled = dictation != null && holdEnabled,
                    tall = true, onPress = holdPress, onZone = holdZone, onEnd = holdEnd,
                    modifier = Modifier.weight(1f).fillMaxHeight(), prominent = true,
                )
            }
        } else {
        // A draft growing or shrinking by a line (dictated text landing, a sent message clearing it) eases the card's
        // edge rather than jumping it; the surface and its shadow follow. Only the draft: the tools below keep the
        // keyboard's pace (`rememberDockUnfold`), which a spring of the card's own would trail. The width is the
        // card's, fixed, so the spring never runs across.
        Column(Modifier.fillMaxWidth().then(if (hero) Modifier else Modifier.weight(1f, fill = false)).animateContentSize(motion.spatial())
            .then(if (hero) Modifier else Modifier.verticalScroll(rememberScrollState()))) {
        if (sessionReferences.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().riffetHorizontalScroll(rememberScrollState())
                    .padding(start = metrics.controlInset, end = metrics.controlInset, top = metrics.controlInset * 2 / 3, bottom = metrics.controlInset / 4),
                horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                sessionReferences.forEach { reference ->
                    if (LocalInterfaceStyle.current.components.controls.chips != ComponentBackend.MATERIAL) {
                        val chipShape = RoundedCornerShape(metrics.controlRadius)
                        val removeLabel = stringResource(Res.string.session_reference_remove)
                        Row(
                            modifier = Modifier
                                .heightIn(min = metrics.chipHeight)
                                .clip(chipShape)
                                .background(LocalRiffetSurfaces.current.press)
                                .padding(start = metrics.controlInset * 2 / 3, end = if (onRemoveSessionReference != null) 2.dp else metrics.controlInset * 2 / 3),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                modifier = Modifier
                                    .clip(chipShape)
                                    .then(if (onOpenSessionReference != null) Modifier.clickable(role = Role.Button) { onOpenSessionReference(reference) } else Modifier)
                                    .padding(vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(RiffetIcons.Message, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(14.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    text = reference.title ?: reference.sessionId.orEmpty(),
                                    style = typography.buttonSmall,
                                    color = colors.fg2,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.widthIn(max = 180.dp),
                                )
                            }
                            if (onRemoveSessionReference != null) {
                                Spacer(Modifier.width(2.dp))
                                Box(
                                    modifier = Modifier
                                        .size(26.dp)
                                        .clip(CircleShape)
                                        .clickable(role = Role.Button, onClickLabel = removeLabel) {
                                            onRemoveSessionReference(reference)
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(RiffetIcons.Close, contentDescription = removeLabel, tint = colors.fg3, modifier = Modifier.size(12.dp))
                                }
                            }
                        }
                    } else androidx.compose.material3.InputChip(
                        selected = false,
                        onClick = { onOpenSessionReference?.invoke(reference) },
                        label = { Text(reference.title ?: reference.sessionId.orEmpty(), maxLines = 1) },
                        trailingIcon = { IconButton(onClick = { onRemoveSessionReference?.invoke(reference) }, modifier = Modifier.size(28.dp)) {
                            Icon(RiffetIcons.Close, contentDescription = stringResource(Res.string.session_reference_remove), Modifier.size(14.dp))
                        } },
                    )
                }
            }
        }
        if (mention != null) {
            val rowShape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
            val sectionModifier = Modifier.padding(start = metrics.rowPadding, end = metrics.rowPadding, top = 6.dp, bottom = 2.dp)
            Column(Modifier.fillMaxWidth().heightIn(max = 220.dp).verticalScroll(rememberScrollState()).padding(vertical = 4.dp)) {
                if (mentionMembers.isNotEmpty()) {
                    Text(stringResource(Res.string.team_mention_members), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
                    mentionMembers.forEach { target ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 42.dp)
                                .clip(rowShape)
                                .clickable(role = Role.Button) { insertMention(target.member.name) }
                                .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                        ) {
                            riffet.ui.team.MemberAvatar(target.member, 22.dp)
                            Text(target.member.name, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                            target.projectName?.let { Text(it, style = typography.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                        }
                    }
                }
                if (mentionAgents.isNotEmpty()) {
                    Text(stringResource(Res.string.team_mention_agents), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
                    mentionAgents.forEach { target ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 42.dp)
                                .clip(rowShape)
                                .clickable(role = Role.Button) { insertMention(target.label) }
                                .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                        ) {
                            Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                                riffet.ui.agents.AgentGlyph(target.agent, size = 18.dp)
                            }
                            Text(target.label, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                if (fileItems.isNotEmpty() && onReferenceFile != null) {
                    Text(stringResource(Res.string.composer_mention_files), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
                    fileItems.forEach { entry ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 42.dp)
                                .clip(rowShape)
                                .clickable(role = Role.Button) {
                                    onReferenceFile(entry.path)
                                    if (mentionStart != null) {
                                        val next = value.text.removeRange(mentionStart, value.selection.start)
                                        field = TextFieldValue(next, TextRange(mentionStart)); onTextChange(next)
                                    }
                                }
                                .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                        ) {
                            Icon(RiffetIcons.FileText, null, tint = colors.fg3, modifier = Modifier.size(16.dp))
                            Column(Modifier.weight(1f)) {
                                Text(entry.name, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                val parent = entry.path.substringBeforeLast('/', "")
                                if (parent.isNotEmpty()) {
                                    Text(parent, style = typography.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                }
                if (referenceItems.isNotEmpty() || (mentions == null && fileItems.isEmpty())) Text(stringResource(Res.string.session_reference_group), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
                referenceItems.forEach { candidate ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 42.dp)
                            .clip(rowShape)
                            .clickable(role = Role.Button) {
                                onReferenceSession?.invoke(candidate)
                                if (mentionStart != null) {
                                    val next = value.text.removeRange(mentionStart, value.selection.start)
                                    field = TextFieldValue(next, TextRange(mentionStart)); onTextChange(next)
                                }
                            }
                            .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Text(candidate.title, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            listOfNotNull(sessionProjects.firstOrNull { it.id == candidate.projectId }?.name, candidate.agent).joinToString(" · "),
                            style = typography.caption,
                            color = colors.fg3,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (referenceItems.isEmpty() && mentionMembers.isEmpty() && mentionAgents.isEmpty() && fileItems.isEmpty()) {
                    Text(
                        stringResource(Res.string.session_reference_no_match),
                        style = typography.caption,
                        color = colors.fg3,
                        modifier = Modifier.padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                    )
                }
            }
            SlashMenuDivider()
        }

        if (upload != null) UploadRow(upload)
        Reveal(attachments.takeIf { it.isNotEmpty() }) { shown ->
            AttachmentChips(
                attachments = shown,
                thumbnails = thumbnails,
                onRemove = onRemoveAttachment,
                modifier = Modifier.padding(start = metrics.controlInset, end = metrics.controlInset, top = metrics.controlInset * 5 / 6),
            )
        }

        Reveal(if (trigger != null && slashGroups.isNotEmpty()) trigger to slashGroups else null) { (open, groups) ->
            Column {
                SlashMenu(
                    groups = groups,
                    onPick = pick@{ item ->
                        // The menu may still be on its way out with the trigger it opened for: ignore a
                        // pick the draft no longer matches.
                        val caret0 = value.selection.start
                        if (!value.selection.collapsed || open.start !in 0..caret0 || caret0 > value.text.length) return@pick
                        val (next, caret) = applySlashPick(value.text, caret0, open, item)
                        field = TextFieldValue(next, TextRange(caret))
                        onTextChange(next)
                    },
                )
                SlashMenuDivider()
            }
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) {
            BasicTextField(
                value = value,
                enabled = inputEnabled,
                // In voice mode the text is read; touching it goes back to the keyboard.
                readOnly = !inputEnabled || dictating || voice,
                minLines = if (hero) heroMinLines else 1,
                onValueChange = { incoming ->
                    val next = withMentionDeleted(value, incoming, mentionTokens)
                    field = next
                    if (next.text != text) onTextChange(next.text)
                },
                textStyle = typography.input.copy(color = colors.fg),
                cursorBrush = SolidColor(LocalRiffetSurfaces.current.focus),
                interactionSource = interactionSource,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = inputMinHeight, max = if (singleLineDock) inputMinHeight else inputMaxHeight)
                    .focusRequester(focusRequester)
                    // `hasFocus`: the scroll container below is its own focus group, so the text field
                    // inside it is never the node this observer reports as `isFocused`.
                    .onFocusChanged {
                        focused = it.hasFocus
                        if (it.hasFocus && ime.getBottom(imeDensity) > 0) wantsIme = true
                        if (it.hasFocus && voice && !dictating) setVoice(false)
                    }
                    .verticalScroll(scrollState)
                    .onPreviewKeyEvent { event ->
                        // Hardware Enter sends; the soft keyboard's return key is not a key event and
                        // keeps inserting a newline.
                        val plainEnter = event.type == KeyEventType.KeyDown && event.key == Key.Enter &&
                            !event.isShiftPressed && !event.isCtrlPressed && !event.isMetaPressed && !event.isAltPressed
                        if (dictating && event.type == KeyEventType.KeyDown && (event.key == Key.Escape || plainEnter)) {
                            // While dictating, Enter is done and Esc puts the draft back, as on the web.
                            if (event.key == Key.Escape) dictation?.cancel() else if (dictationState.phase == DictationPhase.Failed) dictation?.retry() else dictation?.finish()
                            true
                        } else if (event.type == KeyEventType.KeyDown && mention != null && referenceItems.isNotEmpty() && event.key in listOf(Key.DirectionDown, Key.DirectionUp)) {
                            referenceHighlight = (referenceHighlight + (if (event.key == Key.DirectionDown) 1 else -1) + referenceItems.size) % referenceItems.size
                            true
                        } else if (event.type == KeyEventType.KeyDown && event.key == Key.Escape && mention != null) {
                            dismissedMention = value.text to value.selection.start
                            true
                        } else if (plainEnter && mention != null && referenceItems.isNotEmpty()) {
                            onReferenceSession?.invoke(referenceItems[referenceHighlight.coerceIn(referenceItems.indices)])
                            val start = mentionStart ?: value.selection.start
                            val next = value.text.removeRange(start, value.selection.start)
                            field = TextFieldValue(next, TextRange(start)); onTextChange(next)
                            true
                        } else if (plainEnter && readyToSend && !dictating) {
                            sendText()
                            true
                        } else {
                            false
                        }
                    },
                decorationBox = { inner ->
                    // The card owns the container and the editor's height. A native filled-field
                    // decoration adds another minimum height and unnecessary space above the text.
                    // The single-line dock centres its text, and with it the placeholder, in the field's
                    // minimum height; the multi-line hero keeps its text at the top.
                    Box(Modifier.heightIn(min = if (hero) 0.dp else inputMinHeight)
                        .padding(horizontal = metrics.inputInset, vertical = metrics.controlInset * 2 / 3),
                        contentAlignment = if (hero) Alignment.TopStart else Alignment.CenterStart) {
                        if (value.text.isEmpty() && !voice) {
                            Text(text = placeholder, style = typography.input, color = colors.fg3.copy(alpha = 0.78f),
                                maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        inner()
                    }
                },
            )
            // An empty draft in voice mode: the bar covers the field, which stays so focus requests still find it. Its edges
            // are the text's on the left and the send button's on the right, and it sits as far below the card's top as above
            // the send button, so the card keeps its keyboard-mode height.
            if (voice && draftEmpty) HoldToTalkBar(
                pressed = hold?.released == false, finishing = holdFinishing, enabled = holdEnabled, tall = true,
                onPress = holdPress, onZone = holdZone, onEnd = holdEnd,
                modifier = Modifier.matchParentSize().padding(start = metrics.inputInset, end = metrics.inputInset,
                    top = holdBarGap, bottom = (holdBarGap - footerTop - sendRing).coerceAtLeast(0.dp)),
            )
            }
            if (singleLineDock) {
                RoundAction(
                    icon = RiffetIcons.Send, description = stringResource(Res.string.composer_send),
                    enabled = readyToSend, busy = sendBusy,
                    background = LocalRiffetSurfaces.current.primaryAction,
                    tint = LocalRiffetSurfaces.current.primaryActionContent,
                    onClick = sendText,
                )
            }
            AnimatedVisibility(visible = !singleLineDock && compact && stoppable && onStop != null, enter = motion.popIn(), exit = motion.popOut()) {
                Box(Modifier.padding(end = 4.dp)) {
                    RoundAction(
                        icon = RiffetIcons.Stop,
                        description = stopDescription,
                        enabled = stopEnabled && !stopping,
                        busy = stopping,
                        background = LocalRiffetSurfaces.current.primaryAction,
                        tint = LocalRiffetSurfaces.current.primaryActionContent,
                        onClick = { onStop?.invoke() },
                    )
                }
            }
        }
        }

        // The footer opens with the keyboard's own motion instead of appearing in the middle of it.
        if (!singleLineDock) Box(Modifier.unfolded(unfold)) {
            // The first tool's glyph starts where the text does, and the send button ends as far from the edge.
            val footer = Modifier.fillMaxWidth().padding(start = (metrics.inputInset - (toolWidth - metrics.iconSize) / 2).coerceAtLeast(0.dp),
                end = (metrics.inputInset - sendRing).coerceAtLeast(0.dp), bottom = (metrics.inputInset - sendRing).coerceAtLeast(0.dp), top = footerTop)
            // Dictating, the bar takes the tools' place (docs/VOICE.md §7).
            if (dictating && dictation != null && hold == null) DictationBar(
                state = dictationState,
                onFinish = dictation::finish,
                onCancel = dictation::cancel,
                onRetry = dictation::retry,
                modifier = footer,
            ) else Row(
                modifier = footer,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (onAttach != null) {
                    IconButton(onClick = onAttach, enabled = !uploading, modifier = Modifier.width(toolWidth)) {
                        if (upload != null && !upload.failed) {
                            val uploadingLabel = stringResource(Res.string.composer_uploading)
                            CircularProgressIndicator(Modifier.size(metrics.buttonIconSize).semantics { stateDescription = uploadingLabel },
                                strokeWidth = metrics.focusWidth, color = colors.fg3)
                        } else Icon(RiffetIcons.Plus, stringResource(Res.string.composer_add_attachment),
                            tint = colors.fg, modifier = Modifier.size(metrics.iconSize))
                    }
                    // The voice toggle sits right against the plus: one group of tools.
                    if (dictation == null) Spacer(Modifier.width(metrics.controlInset * 2 / 3))
                }
                if (dictation != null) {
                    IconButton(onClick = { setVoice(!voice) }, modifier = Modifier.width(toolWidth)) {
                        Icon(if (voice) RiffetIcons.Keyboard else RiffetIcons.Mic,
                            stringResource(if (voice) Res.string.composer_keyboard else Res.string.composer_dictation),
                            tint = colors.fg, modifier = Modifier.size(metrics.iconSize))
                    }
                    Spacer(Modifier.width(metrics.controlInset * 2 / 3))
                }
                // The settings chip takes whatever the send button leaves and truncates only then; with a draft in voice
                // mode, the hold bar takes its place.
                Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                    if (voice && !draftEmpty) HoldToTalkBar(
                        pressed = hold?.released == false, finishing = holdFinishing, enabled = holdEnabled, tall = false,
                        onPress = holdPress, onZone = holdZone, onEnd = holdEnd,
                    ) else if (settings != null) SettingsChip(settings)
                }
                Spacer(Modifier.width(metrics.controlInset * 2 / 3))
                // Send and stop trade places with a quick scale and fade, not a cut.
                AnimatedContent(
                    targetState = stoppable && (stopping || text.isBlank() || sendBusy && stopEnabled) && onStop != null,
                    transitionSpec = { motion.popIn() togetherWith motion.popOut() using null },
                    label = "sendOrStop",
                ) { showStop ->
                    if (showStop) {
                        RoundAction(
                            icon = RiffetIcons.Stop,
                            description = stopDescription,
                            enabled = stopEnabled && !stopping,
                            busy = stopping,
                            background = LocalRiffetSurfaces.current.primaryAction,
                            tint = LocalRiffetSurfaces.current.primaryActionContent,
                            onClick = { onStop?.invoke() },
                        )
                    } else {
                        var menuOpen by remember { mutableStateOf(false) }
                        Box {
                            RoundAction(
                                icon = RiffetIcons.Send,
                                description = sendDescription ?: if (running) stringResource(Res.string.composer_send_queued) else stringResource(Res.string.composer_send),
                                enabled = readyToSend && !dictating,
                                busy = sendBusy,
                                background = LocalRiffetSurfaces.current.primaryAction,
                                tint = LocalRiffetSurfaces.current.primaryActionContent,
                                onClick = onSend,
                                onLongClick = if (onQueue != null || running && onStop != null) ({ menuOpen = true }) else null,
                            )
                            RiffetDropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                if (onQueue != null) RiffetMenuItem(text = stringResource(Res.string.composer_send_queued), icon = RiffetIcons.Send, enabled = readyToSend, onClick = { menuOpen = false; onQueue() })
                                if (running && onStop != null) RiffetMenuItem(text = stopDescription, icon = RiffetIcons.Stop, enabled = stopEnabled && !stopping, onClick = { menuOpen = false; onStop() })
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

/**
 * The model as plain text with its mark: no fill and no chevron, because the footer is narrow and
 * the label already reads as the thing to tap. While the catalog loads or fails, the mark's slot
 * holds the spinner or the warning, so the label never shifts.
 */
@Composable
private fun SettingsChip(settings: ComposerSettings, modifier: Modifier = Modifier) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val style = LocalInterfaceStyle.current
    val ink = if (!settings.enabled) LocalRiffetSurfaces.current.disabledContent else colors.fg2
    Row(
        modifier = modifier.then(settings.anchorModifier)
            .heightIn(min = metrics.controlHeight)
            .clip(RoundedCornerShape(style.controlRadius))
            .clickable(enabled = settings.enabled, onClickLabel = stringResource(Res.string.composer_send_settings), role = Role.Button, onClick = settings.onOpen)
            .padding(horizontal = metrics.controlInset / 2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // A chip with an icon shows the catalog's state in the icon's place; one without (the
        // conversation's, led by the permission's name) shows it after the model, so the name
        // never moves while the catalog loads.
        val leading = settings.icon != null
        val status = settings.loading || settings.switching || settings.error
        val indicator: @Composable () -> Unit = {
            Box(modifier = Modifier.size(metrics.smallIconSize), contentAlignment = Alignment.Center) {
                when {
                    settings.loading || settings.switching -> {
                        val loadingLabel = if (settings.loading) stringResource(Res.string.pickers_catalog_loading) else stringResource(Res.string.pickers_switching)
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp).semantics { stateDescription = loadingLabel },
                            strokeWidth = 1.5.dp,
                            color = colors.fg3,
                        )
                    }
                    settings.error -> {
                        val failedLabel = stringResource(Res.string.session_catalog_read_failed)
                        Icon(RiffetIcons.Warning, contentDescription = null, tint = colors.danger,
                            modifier = Modifier.size(metrics.smallIconSize).semantics { stateDescription = failedLabel })
                    }
                    else -> settings.icon?.let { Icon(it, contentDescription = null, tint = settings.iconTint ?: ink, modifier = Modifier.size(metrics.smallIconSize)) }
                }
            }
        }
        if (leading) {
            indicator()
            Spacer(Modifier.width(metrics.controlInset / 2))
        }
        settings.context?.takeIf { it.size > 0L }?.let { usage ->
            ContextGlyph(usage, size = metrics.smallIconSize)
            Spacer(Modifier.width(metrics.controlInset / 2))
        }
        val agent = settings.agent
        if (agent != null) {
            // The Agent keeps its name; a long model name gives way first.
            Text(text = agent, style = typography.buttonSmall, fontWeight = EmphasisWeight, maxLines = 1,
                color = if (settings.enabled) colors.fg else LocalRiffetSurfaces.current.disabledContent)
            Spacer(Modifier.width(metrics.controlInset / 3))
        }
        Text(text = settings.label, style = typography.buttonSmall, color = if (agent != null && settings.enabled) colors.fg3 else ink,
            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        if (agent != null) {
            Spacer(Modifier.width(metrics.controlInset / 3))
            Icon(RiffetIcons.ChevronDown, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(metrics.smallIconSize))
        }
        if (!leading && status) {
            Spacer(Modifier.width(metrics.controlInset / 2))
            indicator()
        }
    }
}

@Composable
internal fun RoundAction(
    icon: ImageVector,
    description: String,
    enabled: Boolean,
    background: androidx.compose.ui.graphics.Color,
    tint: androidx.compose.ui.graphics.Color,
    onClick: () -> Unit,
    busy: Boolean = false,
    onLongClick: (() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val style = LocalInterfaceStyle.current
    val recipe = style.components.composer
    val actionShape = if (recipe.rectangularAction) RoundedCornerShape(style.controlRadius) else CircleShape
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val plainStop = !recipe.tonal && icon == RiffetIcons.Stop
    // Enabled and disabled controls share the active style state layers; stop gets a soft danger circle
    // matching `metrics.sendButtonSize` instead of a bare un-surfaced square.
    val fill = animatePremultipliedColorAsState(
        when {
            plainStop && enabled -> colors.danger.copy(alpha = 0.12f)
            enabled -> background
            else -> LocalRiffetSurfaces.current.press
        },
        motion.effects(),
        label = "actionFill",
    )
    val iconTint by animatePremultipliedColorAsState(if (!enabled) LocalRiffetSurfaces.current.disabledContent else if (plainStop) colors.danger else tint, motion.effects(), label = "actionTint")
    Box(
        modifier = Modifier
            .size(metrics.controlHeight)
            .clip(actionShape)
            .drawBehind {
                val visual = minOf(metrics.sendButtonSize.toPx(), size.minDimension)
                if (recipe.rectangularAction) drawRoundRect(fill.value,
                    topLeft = Offset((size.width - visual) / 2, (size.height - visual) / 2),
                    size = Size(visual, visual), cornerRadius = CornerRadius(style.controlRadius.toPx()))
                else drawCircle(fill.value, radius = visual / 2)
            }
            .then(if (focused) Modifier.border(metrics.focusWidth, LocalRiffetSurfaces.current.focus, actionShape) else Modifier)
            .semantics { if (busy) stateDescription = description }
            .combinedClickable(interactionSource = source, indication = LocalIndication.current,
                role = Role.Button, enabled = enabled, onClick = onClick, onLongClick = onLongClick,
                onLongClickLabel = stringResource(Res.string.timeline_more_actions)),
        contentAlignment = Alignment.Center,
    ) {
        Crossfade(targetState = busy, animationSpec = motion.short(), label = "actionBusy") { working ->
            if (working) {
                CircularProgressIndicator(
                    modifier = Modifier.size(metrics.buttonIconSize),
                    strokeWidth = metrics.focusWidth,
                    color = if (enabled && !plainStop) tint else colors.fg3,
                )
            } else {
                Icon(icon, contentDescription = description, tint = iconTint, modifier = Modifier.size(metrics.buttonIconSize))
            }
        }
    }
}

@Composable
private fun QueueSection(
    queued: List<Run>,
    running: Boolean,
    /** Authoritative inbox actions. Null keeps the local stop/steer rules. */
    control: SessionControlSnapshot? = null,
    canSendNow: Boolean = true,
    /** An earlier message whose delivery is unconfirmed holds the queue; it is settled on that message. */
    unconfirmed: Boolean = false,
    pendingRunIds: Set<String>,
    enabled: Boolean,
    onSendNow: (Run) -> Unit,
    onSteer: ((Run) -> Unit)? = null,
    steerEnabled: Boolean = false,
    canSteerRun: (Run) -> Boolean = { true },
    onEdit: (Run) -> Unit,
    onCancel: (Run) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (queued.isNotEmpty()) {
            QueueDock(
                runs = queued,
                running = running,
                control = control,
                canSendNow = canSendNow,
                unconfirmed = unconfirmed,
                pendingRunIds = pendingRunIds,
                enabled = enabled,
                onSendNow = onSendNow,
                onSteer = onSteer,
                steerEnabled = steerEnabled,
                canSteerRun = canSteerRun,
                onEdit = onEdit,
                onRemove = onCancel,
            )
        }


    }
}

@Composable
private fun UploadRow(batch: UploadBatch) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val item = batch.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = metrics.controlInset),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(item.name, color = colors.fg2, style = type.caption, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (batch.failed) Text(stringResource(Res.string.composer_attachment_upload_failed), style = type.caption, color = colors.danger)
        }
        if (batch.failed) {
            IconAction(RiffetIcons.Refresh, stringResource(Res.string.session_retry), true, { batch.failed = false })
        } else if (item is ChatPick.File && item.size > 0) {
            Text("${batch.sent * 100 / item.size}%", style = type.caption, color = colors.fg2)
        }
        IconAction(RiffetIcons.Close, stringResource(Res.string.session_cancel), true, batch.cancel)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AttachmentChips(
    attachments: List<Attachment>,
    thumbnails: Map<String, ImageBitmap>,
    onRemove: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    FlowRow(
        modifier = modifier.fillMaxWidth().animateContentSize(motion.spatial()),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3),
        verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 3),
    ) {
        attachments.forEach { attachment ->
            val thumbnail = thumbnails[attachment.id]
            Row(
                modifier = Modifier
                    .background(if (LocalInterfaceStyle.current.components.composer.tonal) LocalRiffetSurfaces.current.card else LocalRiffetSurfaces.current.press, RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                    .padding(start = 6.dp, end = 2.dp, top = 2.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (thumbnail != null) {
                    Image(
                        bitmap = thumbnail,
                        contentDescription = null,
                        modifier = Modifier.size(metrics.iconSize).background(colors.bg, RoundedCornerShape(metrics.controlRadius / 2)),
                    )
                } else {
                    Icon(
                        if (attachment.mimeType.startsWith("image/")) RiffetIcons.Image else RiffetIcons.Message,
                        contentDescription = null,
                        tint = colors.fg3,
                        modifier = Modifier.size(14.dp),
                    )
                }
                Spacer(Modifier.width(6.dp))
                Text(
                    text = attachment.name,
                    style = typography.caption,
                    color = colors.fg2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.width(120.dp),
                )
                IconAction(
                    icon = RiffetIcons.Close,
                    description = stringResource(Res.string.composer_remove_attachment),
                    enabled = true,
                    onClick = { onRemove(attachment.id) },
                    size = 28.dp,
                )
            }
        }
    }
}

/**
 * The web's `QueueDock`: one card above the input. A single message is one row; several fold
 * under a "N 条排队消息" header. Each row keeps its actions as always-visible icons — 停止并发送
 * (only while a turn runs, since it interrupts it), 编辑 (back into the input) and 移出队列.
 */
@Composable
private fun QueueDock(
    runs: List<Run>,
    running: Boolean,
    /** When set, each row's buttons are that entry's `actions`. `send_now` stays hidden without it. */
    control: SessionControlSnapshot? = null,
    canSendNow: Boolean = true,
    /** An earlier message whose delivery is unconfirmed holds the queue; it is settled on that message. */
    unconfirmed: Boolean = false,
    pendingRunIds: Set<String>,
    enabled: Boolean,
    onSendNow: (Run) -> Unit,
    onSteer: ((Run) -> Unit)? = null,
    steerEnabled: Boolean = false,
    canSteerRun: (Run) -> Boolean = { true },
    onEdit: (Run) -> Unit,
    onRemove: (Run) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    var open by remember { mutableStateOf(false) }
    val expandable = runs.size > 1
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.groupRadius)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(LocalRiffetSurfaces.current.card)
            .cardEdge(shape)
            .padding(horizontal = 6.dp, vertical = 2.dp),
    ) {
        if (expandable) {
            val toggleLabel = if (open) stringResource(Res.string.composer_collapse) else stringResource(Res.string.composer_expand)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = metrics.buttonHeight)
                    .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                    .clickable(role = Role.Button, onClickLabel = toggleLabel) { open = !open }
                    .semantics { stateDescription = toggleLabel }
                    .padding(horizontal = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(RiffetIcons.Message, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(8.dp))
                Text(
                    text = stringResource(Res.string.composer_queued_count, runs.size),
                    style = typography.subhead.copy(fontWeight = EmphasisWeight),
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Chevron(open, size = 14.dp, tint = colors.fg4, icon = RiffetIcons.ChevronDown, openAngle = 180f)
            }
        }
        AnimatedVisibility(visible = !expandable || open, enter = motion.expandIn(), exit = motion.collapseOut()) {
            Column(Modifier.heightIn(max = 180.dp).verticalScroll(rememberScrollState())) {
                runs.forEach { run ->
                    // A send still submitting has no run on the server to act on yet.
                    val blocked = run.id in pendingRunIds || !enabled || !inQueue(run, control)
                    val actions = control?.let { queuedActions(it, run.id, run.commandId) }
                    // Without a snapshot the row still offers steer or send-now from local rules.
                    // With one, a missing action is not shown: a direct send never grows "停止并发送".
                    val fallbackSteer = onSteer != null && canSteerRun(run)
                    val showSteer = actions?.contains("steer") ?: (fallbackSteer && running && steerEnabled)
                    val canStopTurn = actions != null && control.activeTurn?.canStop == true
                    val allowSendNow = canSendNow && (if (actions != null) "send_now" in actions && canStopTurn else true)
                    val showSendNow = if (actions != null) allowSendNow else canSendNow && !showSteer
                    val showEdit = actions?.contains("edit") ?: true
                    val showCancel = actions?.contains("cancel") ?: true
                    val menuSend = showSteer && allowSendNow
                    val menuSteer = !showSteer && (actions?.contains("steer") ?: fallbackSteer)
                    val showMenu = menuSend || menuSteer || showEdit || showCancel
                    var menuOpen by remember(run.id) { mutableStateOf(false) }
                    Row(
                        modifier = Modifier.fillMaxWidth().heightIn(min = metrics.buttonHeight).padding(start = 6.dp, end = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (!expandable) {
                            Icon(RiffetIcons.Message, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(8.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(
                                text = run.prompt,
                                style = typography.bodySmall,
                                color = colors.fg2,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val wait = control?.blockage
                            if (wait != null && wait.reason in setOf("config_pending", "send_waiting_for_config") &&
                                (wait.target?.runId == null || wait.target?.runId == run.id)) {
                                Text(L10n.blockageQueueLabel(), style = typography.caption, color = colors.fg3)
                            }
                        }
                        riffet.ui.timeline.steerFallbackLabel(run)?.let { label ->
                            Spacer(Modifier.width(6.dp))
                            Text(text = label, style = typography.caption, color = colors.fg3, maxLines = 1)
                        }
                        Spacer(Modifier.width(4.dp))
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (showSteer && onSteer != null) {
                                IconAction(RiffetIcons.Steer, stringResource(Res.string.composer_steer_action), enabled = !blocked && (actions != null || running && steerEnabled), onClick = { onSteer(run) }, size = 32.dp)
                            } else if (showSendNow) {
                                IconAction(RiffetIcons.Send, stringResource(Res.string.composer_send_now), enabled = !blocked && (actions != null || running), onClick = { onSendNow(run) }, size = 32.dp)
                            }
                            if (showMenu) Box {
                                IconAction(RiffetIcons.Ellipsis, stringResource(Res.string.timeline_more_actions), enabled = !blocked, onClick = { menuOpen = true }, size = 32.dp)
                                RiffetDropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                    if (menuSend) {
                                        RiffetMenuItem(
                                            text = stringResource(Res.string.composer_send_now),
                                            icon = RiffetIcons.Send,
                                            enabled = !blocked && (actions != null || running),
                                            onClick = { menuOpen = false; onSendNow(run) },
                                        )
                                    } else if (menuSteer && onSteer != null) {
                                        RiffetMenuItem(
                                            text = stringResource(Res.string.composer_steer_action),
                                            icon = RiffetIcons.Steer,
                                            enabled = !blocked && (actions != null || running && steerEnabled),
                                            onClick = { menuOpen = false; onSteer(run) },
                                        )
                                    }
                                    if (showEdit) RiffetMenuItem(
                                        text = stringResource(Res.string.composer_edit),
                                        icon = RiffetIcons.Pencil,
                                        enabled = !blocked,
                                        onClick = { menuOpen = false; onEdit(run) },
                                    )
                                    if (showCancel && (showEdit || menuSend || menuSteer && onSteer != null)) RiffetMenuSeparator()
                                    if (showCancel) RiffetMenuItem(
                                        text = stringResource(Res.string.composer_remove_queued),
                                        icon = RiffetIcons.Trash,
                                        danger = true,
                                        enabled = !blocked,
                                        onClick = { menuOpen = false; onRemove(run) },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
        if (unconfirmed && control?.blockage == null) {
            Text(
                text = stringResource(Res.string.composer_queue_unconfirmed),
                style = typography.caption,
                color = colors.fg3,
                modifier = Modifier.padding(start = 6.dp, bottom = 4.dp),
            )
        }
    }
}

@Composable
private fun IconAction(
    icon: ImageVector,
    description: String,
    enabled: Boolean,
    onClick: () -> Unit,
    size: androidx.compose.ui.unit.Dp = 32.dp,
) {
    val colors = LocalRiffetColors.current
    val tonal = LocalInterfaceStyle.current.components.composer.tonal
    val tint = if (!enabled) LocalRiffetSurfaces.current.disabledContent else if (tonal) colors.fg3 else colors.fg2
    Box(
        modifier = Modifier
            .size(size)
            .clip(CircleShape)
            .clickable(role = Role.Button, enabled = enabled, onClickLabel = description, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            contentDescription = description,
            tint = tint,
            modifier = Modifier.size(16.dp),
        )
    }
}

/** A one-shot request to focus the composer a tab shows; the composer under it takes it and clears it. */
@androidx.compose.runtime.Stable
internal class ComposerFocusRequest {
    var pending by androidx.compose.runtime.mutableStateOf(false)
}

/** Flips with the tab's member switches: only the composer reading it recomposes. */
internal val LocalComposerFocusRequest = androidx.compose.runtime.compositionLocalOf<ComposerFocusRequest?> { null }
