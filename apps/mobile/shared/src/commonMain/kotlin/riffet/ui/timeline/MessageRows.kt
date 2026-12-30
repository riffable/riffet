package riffet.ui.timeline

import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.theme.LocalRiffetMotion
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.RiffetTextButton as TextButton
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException
import riffet.ui.state.messageRecovery
import riffet.shared.NativeRunRecovery
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import riffet.ui.focus.SelectableText
import riffet.core.ReasoningChannel
import riffet.core.TimelineItem
import riffet.core.canCancel
import riffet.core.isInFlight
import riffet.core.isSteer
import riffet.core.timelineItemTime
import riffet.ui.icons.RiffetIcons
import riffet.ui.state.canRestoreUnsentMessage
import riffet.ui.state.markable
import riffet_mobile.shared.generated.resources.*
import org.jetbrains.compose.resources.rememberResourceEnvironment
import org.jetbrains.compose.resources.stringResource

/*
 * The three rows that carry human and model prose: the prompt, the answer, and the reasoning.
 *
 * The web renders narration **inline, at the same size and line height as the answer**,
 * distinguished only by colour (`--fg-2` against `--fg`), and folds raw thinking to one row.
 */

private const val USER_MESSAGE_FOLD_LINES = 8
private const val USER_MESSAGE_FOLD_MIN_TOTAL_LINES = 10

@Composable
private fun rememberLarkSourceLabels(): (LinkSourceKind) -> String {
    val doc = stringResource(Res.string.timeline_link_lark_doc)
    val wiki = stringResource(Res.string.timeline_link_lark_wiki)
    val sheet = stringResource(Res.string.timeline_link_lark_sheet)
    val base = stringResource(Res.string.timeline_link_lark_base)
    val board = stringResource(Res.string.timeline_link_lark_board)
    val slides = stringResource(Res.string.timeline_link_lark_slides)
    val minutes = stringResource(Res.string.timeline_link_lark_minutes)
    val drive = stringResource(Res.string.timeline_link_lark_drive)
    return remember(doc, wiki, sheet, base, board, slides, minutes, drive) {
        { kind ->
            when (kind) {
                LinkSourceKind.LARK_DOC -> doc
                LinkSourceKind.LARK_WIKI -> wiki
                LinkSourceKind.LARK_SHEET -> sheet
                LinkSourceKind.LARK_BASE -> base
                LinkSourceKind.LARK_BOARD -> board
                LinkSourceKind.LARK_SLIDES -> slides
                LinkSourceKind.LARK_MINUTES -> minutes
                LinkSourceKind.LARK_DRIVE -> drive
                else -> ""
            }
        }
    }
}

/** The prompt: right-aligned quotes, references, attachments, bubble, delivery state and time. */
@Composable
internal fun UserRow(item: TimelineItem.User, stopShown: Boolean = true, hasTurnOutput: Boolean = false) {
    // A peer session message or a called member/Agent's answer reads as theirs; a called conversation's first message shows the request, not the brief.
    val senderName = item.senderName
    val peerMessage = remember(item.text, senderName) { if (senderName == null) riffet.shared.parsePeerMessage(item.text) else null }
    if (peerMessage != null) {
        PeerMessageRow(item, peerMessage, stopShown = stopShown, hasTurnOutput = hasTurnOutput)
        return
    }
    val callDelivery = remember(item.text, senderName) { if (senderName == null) riffet.shared.parseCallDelivery(item.text) else null }
    if (callDelivery != null) {
        CallDeliveryRow(item, callDelivery, stopShown = stopShown, hasTurnOutput = hasTurnOutput)
        return
    }
    val shownText = remember(item.text, senderName) { if (senderName == null) riffet.shared.stripCallBrief(item.text) else item.text }
    val (quotes, body) = remember(shownText) { splitLeadingQuotes(shownText) }
    rememberResourceEnvironment()
    val designMetrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    val time = formatDateTime(timelineItemTime(item))
    val recoveryStore = LocalRunRecoveryStore.current
    val controlStore = LocalSessionReferenceStore.current ?: recoveryStore
    val blockage = controlStore?.blockage?.collectAsState()?.value
    val blockagePending = controlStore?.blockageActionPending?.collectAsState()?.value == true
    val controlConnection = controlStore?.connection?.collectAsState()?.value
    val snackbar = riffet.ui.page.LocalRiffetSnackbar.current
    val messageRun = item.run
    val messageCheckBlockage = blockage?.takeIf { wait ->
        messageRun != null && wait.operation == "release_input" && wait.target?.runId == messageRun.id && wait.deadline == null &&
            wait.actions.isNotEmpty() && wait.actions.all { it.kind == "check-status" && it.token.isNotBlank() }
    }
    val noticeOwnsCheck = messageRun != null && blockage?.operation == "release_input" &&
        blockage.target?.runId == messageRun.id && blockage.deadline == null &&
        blockage.actions.any { it.kind == "end-runtime" }
    // A turn stopped after the prompt arrived says so where it ends; only a prompt left with no output says it here.
    val delivery = if (messageCheckBlockage != null) riffet.i18n.L10n.blockageTitle(messageCheckBlockage)
        else if (item.failureShown || noticeOwnsCheck && messageRecovery(item.run!!).needsCheck) null else deliveryLabel(item.run, stopShown, hasTurnOutput)
    val sendFailure = if (delivery != null && messageCheckBlockage == null) presentSendFailure(messageRun) else null
    val deliveryError = if (sendFailure != null || messageCheckBlockage != null || item.failureShown || noticeOwnsCheck && messageRecovery(item.run!!).needsCheck) null else deliveryErrorDetails(item.run)
    // While it is on its way the status says enough; the time returns once it has arrived or settled.
    val sending = messageCheckBlockage == null && delivery != null && item.run?.let { run -> run.isInFlight() && !messageRecovery(run).needsCheck } == true
    var errorOpen by rememberSaveable(item.key, deliveryError) { mutableStateOf(false) }
    val restore = LocalRestoreNativeRun.current
    val recoverableRun = item.run?.takeIf(::canRestoreUnsentMessage)
    val scope = rememberCoroutineScope()
    var checking by remember(item.key) { mutableStateOf(false) }
    var checked by remember(item.key) { mutableStateOf<NativeRunRecovery?>(null) }
    var confirmContinue by remember(item.key) { mutableStateOf(false) }
    var openedQuote by remember(item.key) { mutableStateOf<String?>(null) }

    val hasQuotes = quotes.isNotEmpty()
    val hasReferences = item.references.isNotEmpty()
    val hasAttachments = item.attachments.isNotEmpty()
    val hasBody = body.isNotBlank()
    val find = LocalFindHighlight.current

    val layerGap = designMetrics.controlInset
    val tightGap = designMetrics.controlInset / 2

    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        // design-rules: allow §3.1 caps user bubble width at 600dp on tablets/wide screens
        val bubbleMaxWidth = minOf(maxWidth * 0.84f, 600.dp)
        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.End,
        ) {
            if (hasQuotes) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.End,
                    verticalArrangement = Arrangement.spacedBy(tightGap),
                ) {
                    quotes.forEach { quote ->
                        UserQuoteBar(
                            quote = quote,
                            maxWidth = bubbleMaxWidth,
                            find = find,
                            onClick = { openedQuote = quote },
                        )
                    }
                }
            }
            if (hasReferences) {
                if (hasQuotes) Spacer(Modifier.height(layerGap))
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.End,
                    verticalArrangement = Arrangement.spacedBy(layerGap),
                ) {
                    item.references.forEach { reference ->
                        SessionReferenceChip(reference, item.event.sessionId, maxWidth = bubbleMaxWidth)
                    }
                }
            }
            if (hasAttachments) {
                if (hasQuotes || hasReferences) Spacer(Modifier.height(layerGap))
                MessageAttachments(item.attachments)
            }
            if (hasBody) {
                if (hasQuotes || hasReferences || hasAttachments) Spacer(Modifier.height(layerGap))
                val bubbleBg = LocalRiffetSurfaces.current.selected
                val pillBg = Color.Transparent
                val findMark = colors.warningSoft
                val linkColor = colors.accent
                val uriHandler = LocalUriHandler.current
                val linkListener = remember(uriHandler) {
                    LinkInteractionListener { annotation ->
                        if (annotation is LinkAnnotation.Url) runCatching { uriHandler.openUri(annotation.url) }
                    }
                }
                val larkSourceLabel = rememberLarkSourceLabels()
                val formatted = remember(body, find, findMark, linkColor, pillBg, linkListener, larkSourceLabel) {
                    buildUserMessageText(
                        text = body,
                        highlight = find,
                        mark = findMark,
                        linkColor = linkColor,
                        pillBg = pillBg,
                        linkListener = linkListener,
                        larkSourceLabel = larkSourceLabel,
                    )
                }
                // The marked offset, for find to bring it into view in a prompt taller than the screen.
                val markedAt = formatted.markedOffset
                val markLine = remember { FloatArray(2) }
                val anchor = LocalFindAnchor.current
                var expanded by rememberSaveable(item.key) { mutableStateOf(false) }
                var foldable by remember(item.key, body, bubbleMaxWidth) { mutableStateOf(false) }
                val forceExpanded = markedAt != null
                val collapsed = foldable && !expanded && !forceExpanded
                val maxLines = when {
                    collapsed -> USER_MESSAGE_FOLD_LINES
                    expanded || forceExpanded -> Int.MAX_VALUE
                    else -> USER_MESSAGE_FOLD_MIN_TOTAL_LINES
                }
                val bodyStyle = TimelineTheme.prose.body.copy(lineBreak = LineBreak.Simple)

                Column(
                    modifier = Modifier
                        .widthIn(min = designMetrics.controlHeight, max = bubbleMaxWidth)
                        .clip(RoundedCornerShape(LocalInterfaceStyle.current.groupRadius))
                        .background(bubbleBg)
                        .padding(
                            start = designMetrics.rowPadding,
                            end = designMetrics.rowPadding,
                            top = designMetrics.controlInset,
                            bottom = if (foldable && !forceExpanded) designMetrics.focusWidth else designMetrics.controlInset,
                        ),
                ) {
                    Box(
                        modifier = if (collapsed) {
                            Modifier
                                .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
                                .drawWithContent {
                                    drawContent()
                                    val fadeStart = ((size.height - 40.dp.toPx()) / size.height).coerceIn(0f, 1f) // design-rules: allow §3.2 40dp alpha fade mask
                                    drawRect(
                                        brush = Brush.verticalGradient(
                                            0f to Color.Black,
                                            fadeStart to Color.Black,
                                            1f to Color.Transparent,
                                        ),
                                        blendMode = BlendMode.DstIn,
                                    )
                                }
                        } else {
                            Modifier
                        },
                    ) {
                        // The prompt is selectable: `SelectionContainer` wraps one row's text so
                        // lazy item reuse stays untouched and off-screen rows unregister cleanly.
                        SelectableText {
                            Text(
                                text = formatted.text,
                                style = bodyStyle,
                                color = colors.fg,
                                maxLines = maxLines,
                                overflow = TextOverflow.Clip,
                                onTextLayout = { layout ->
                                    if (!collapsed && layout.lineCount >= USER_MESSAGE_FOLD_MIN_TOTAL_LINES) {
                                        foldable = true
                                    }
                                    val line = markedAt?.takeIf { it < layout.layoutInput.text.length }?.let(layout::getLineForOffset)
                                    markLine[0] = line?.let(layout::getLineTop) ?: 0f
                                    markLine[1] = line?.let(layout::getLineBottom) ?: 0f
                                },
                                modifier = Modifier.findAnchor(anchor, markedAt != null, remember(markLine) { { markLine[0] to markLine[1] } }),
                            )
                        }
                    }
                    if (foldable && !forceExpanded) {
                        val toggleLabel = stringResource(if (collapsed) Res.string.timeline_expand_all else Res.string.timeline_collapse)
                        Box(
                            modifier = Modifier
                                .align(Alignment.End)
                                .heightIn(min = designMetrics.controlHeight)
                                .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                                .clickable(role = Role.Button, onClickLabel = toggleLabel) {
                                    expanded = !expanded
                                }
                                .padding(horizontal = layerGap),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = toggleLabel,
                                style = type.caption,
                                color = colors.fg2,
                            )
                        }
                    }
                }
            }
            // Copy leads the delivery/time line under the bubble, the mirror of the answer's action row.
            // Delivery stays compact beside the time; the complete failure is opened below this row.
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.End,
                modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            ) {
                if (sendFailure == null && recoverableRun != null && restore != null) {
                    MessageMenuButton(shownText, onRestore = { restore(recoverableRun) })
                } else {
                    CopyTextButton(shownText, stringResource(Res.string.timeline_copy_message), size = designMetrics.inlineControlHeight)
                }
                val showDelivery = delivery != null && sendFailure == null
                if (showDelivery || time != null || item.from != null || senderName != null) {
                    val showTime = time != null && !sending
                    Spacer(Modifier.width(4.dp))
                    if (senderName != null) {
                        Text(text = senderName, style = type.caption, color = colors.fg3, maxLines = 1,
                            overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    } else if (item.from != null) {
                        Icon(RiffetIcons.Bot, null, modifier = Modifier.size(12.dp), tint = colors.fg3)
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = stringResource(if (item.from == "peer") Res.string.timeline_from_peer else Res.string.timeline_from_coordinator),
                            style = type.caption,
                            color = colors.fg3,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                    if ((senderName != null || item.from != null) && (item.run?.isSteer() == true || showDelivery || showTime)) {
                        Text("·", style = type.caption, color = colors.fg4, modifier = Modifier.padding(horizontal = 4.dp))
                    }
                    if (item.run?.isSteer() == true) {
                        Icon(RiffetIcons.Steer, stringResource(Res.string.timeline_steer), modifier = Modifier.size(12.dp), tint = colors.fg3)
                        Spacer(Modifier.width(4.dp))
                    }
                    if (showDelivery) {
                        if (deliveryError != null) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                modifier = Modifier.weight(1f, fill = false)
                                    .heightIn(min = designMetrics.inlineControlHeight)
                                    .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                                    .clickable(
                                        role = Role.Button,
                                        onClickLabel = stringResource(if (errorOpen) Res.string.settings_collapse else Res.string.settings_expand),
                                    ) { errorOpen = !errorOpen }
                                    .padding(horizontal = 4.dp),
                            ) {
                                Text(
                                    text = delivery,
                                    style = type.caption,
                                    color = colors.fg3,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                Chevron(open = errorOpen, size = 12.dp)
                            }
                            if (showTime) Text("·", style = type.caption, color = colors.fg4, modifier = Modifier.padding(horizontal = 4.dp))
                        } else {
                            Text(
                                text = delivery,
                                style = type.caption,
                                color = colors.fg3,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            if (showTime) Text("·", style = type.caption, color = colors.fg4, modifier = Modifier.padding(horizontal = 4.dp))
                        }
                    }
                    if (showTime) {
                        Text(text = time, style = type.caption, color = colors.fg3, softWrap = false)
                    }
                }
                if (messageRun != null && messageRun.isSteer() && messageRun.canCancel() && controlStore != null) {
                    val sendState by controlStore.sendState.collectAsState()
                    IconAction(
                        icon = RiffetIcons.Close,
                        label = stringResource(Res.string.timeline_cancel_steer),
                        size = designMetrics.inlineControlHeight,
                        enabled = controlConnection is riffet.ui.state.RiffetConnectionState.Live && messageRun.id !in sendState.pendingRunIds,
                    ) { scope.launch { controlStore.cancelRun(messageRun) } }
                }
            }
            if (sendFailure != null) {
                FailureNotice(
                    failure = sendFailure, title = delivery,
                    modifier = Modifier.widthIn(max = bubbleMaxWidth).padding(top = designMetrics.controlInset / 2),
                ) {
                    if (recoverableRun != null && restore != null) {
                        TextButton(onClick = { restore(recoverableRun) }) {
                            Text(stringResource(Res.string.timeline_restore_unsent), style = type.caption)
                        }
                    }
                    FailureRecoveryButton(sendFailure.recoveryTarget)
                }
            }
            val run = item.run
            val retryFailed = LocalRetryFailedRun.current
            if (messageCheckBlockage != null && controlStore != null) {
                TextButton(enabled = !blockagePending && controlConnection is riffet.ui.state.RiffetConnectionState.Live, onClick = {
                    scope.launch {
                        try { controlStore.runBlockageAction(messageCheckBlockage, messageCheckBlockage.actions.first()) }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (failure: Throwable) { snackbar?.show(failure.message.orEmpty()) }
                    }
                }) { Text(stringResource(Res.string.composer_check_status), style = type.caption) }
            } else if (run != null && recoveryStore != null && !noticeOwnsCheck && messageRecovery(run).needsCheck) {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    TextButton(enabled = !checking, onClick = {
                        checking = true
                        scope.launch { try { checked = recoveryStore.checkRun(run) } finally { checking = false } }
                    }) { Text(stringResource(Res.string.composer_check_status), style = type.caption) }
                    if (messageRecovery(run).canRetry) {
                        TextButton(enabled = !checking, onClick = {
                            checking = true
                            scope.launch { try { recoveryStore.retryRun(run) } finally { checking = false } }
                        }) { Text(stringResource(Res.string.composer_retry_request), style = type.caption) }
                    }
                    if (checked?.canContinue == true) {
                        TextButton(enabled = !checking, onClick = { confirmContinue = true }) {
                            Text(if (checked!!.queuedRunIds.isEmpty()) stringResource(Res.string.composer_continue) else stringResource(Res.string.composer_continue_queued, checked!!.queuedRunIds.size), style = type.caption)
                        }
                    }
                }
            } else if (run != null && retryFailed != null && canRerunFailedTask(run)) {
                TextButton(onClick = { retryFailed(run) }) {
                    Text(stringResource(Res.string.session_retry_turn), style = type.caption)
                }
            }
            if (confirmContinue && checked != null && recoveryStore != null) {
                val result = checked!!
                ConfirmDialog(
                    title = if (result.queuedRunIds.isEmpty()) stringResource(Res.string.confirm_continue_title) else stringResource(Res.string.confirm_continue_queued_title, result.queuedRunIds.size),
                    message = stringResource(Res.string.composer_continue_unknown),
                    confirmLabel = stringResource(Res.string.composer_continue),
                    onConfirm = {
                        confirmContinue = false
                        checking = true
                        scope.launch { try { recoveryStore.continueRun(result.run, result.queuedRunIds); checked = null } finally { checking = false } }
                    },
                    onDismiss = { confirmContinue = false },
                )
            }
            AnimatedVisibility(visible = errorOpen && deliveryError != null, enter = motion.expandIn(), exit = motion.collapseOut()) {
                Box(Modifier.widthIn(max = bubbleMaxWidth).padding(top = 4.dp)) {
                    SelectableText {
                        Text(text = deliveryError.orEmpty(), style = type.caption, color = colors.fg2)
                    }
                }
            }
        }
    }
    openedQuote?.let { activeQuote ->
        riffet.ui.pickers.PickerOverlay(
            title = stringResource(Res.string.timeline_quote),
            onDismiss = { openedQuote = null },
        ) {
            val inset = riffet.ui.pickers.SheetInset
            Column(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = inset, vertical = 8.dp),
            ) {
                SelectableText {
                    Text(
                        text = activeQuote,
                        style = TimelineTheme.prose.body,
                        color = colors.fg,
                    )
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = inset, vertical = 4.dp),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CopyTextButton(
                    text = activeQuote,
                    label = stringResource(Res.string.timeline_copy),
                    size = designMetrics.inlineControlHeight,
                )
            }
        }
    }
}

@Composable
private fun UserQuoteBar(
    quote: String,
    maxWidth: Dp,
    find: FindHighlight?,
    onClick: () -> Unit,
) {
    val colors = TimelineTheme.colors
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val shape = RoundedCornerShape(style.controlRadius)
    val preview = remember(quote) { quoteLabel(quote) }
    val previewText = remember(preview, find, colors.warningSoft) {
        highlightedText(preview, find, colors.warningSoft)
    }
    Row(
        modifier = Modifier
            .widthIn(max = maxWidth)
            .height(IntrinsicSize.Min)
            .clip(shape)
            .background(colors.bgSubtle.copy(alpha = 0.6f))
            .border(1.dp, colors.line, shape)
            .clickable(
                role = Role.Button,
                onClickLabel = stringResource(Res.string.timeline_quote),
                onClick = onClick,
            )
            .padding(horizontal = metrics.controlInset, vertical = metrics.controlInset / 2),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .width(metrics.focusWidth)
                .fillMaxHeight()
                .background(colors.lineStrong, RoundedCornerShape(1.dp)),
        )
        Text(
            text = previewText,
            style = TimelineTheme.type.caption,
            color = colors.fg3,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * The answer.
 *
 * The copy/timestamp row sits under it and only appears once the turn is over, matching the web:
 * a timestamp under a paragraph that is still streaming is a claim about when it ended that has
 * not happened yet.
 */
@Composable
internal fun AssistantRow(
    item: TimelineItem.Assistant,
    settled: Boolean,
    speed: SpeedTag?,
    /** The answer ends a stopped turn: 已停止 leads its time. */
    stopped: Boolean = false,
    streaming: Boolean = !settled,
    page: ProsePage? = null,
) {
    val motion = LocalRiffetMotion.current
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    val markActions = LocalMarkActions.current
    val marked = markActions?.marked(item) == true
    Column(Modifier.fillMaxWidth()) {
        PlainText(
            text = item.text,
            row = MarkdownRow(item),
            color = colors.fg,
            style = TimelineTheme.prose.body,
            codeStyle = TimelineTheme.prose.code,
            // Markdown, but parsed only up to the last finished paragraph while the turn is live:
            // see PlainText.kt for why a whole-document re-parse per stream chunk is not affordable.
            streaming = streaming,
            page = page,
        )
        if (page != null && !page.last) return@Column
        // Opens in place when the turn ends: the row appearing in one frame would push a followed
        // list's newest line out of view.
        AnimatedVisibility(visible = settled, enter = motion.expandIn(), exit = ExitTransition.None) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Start,
                modifier = Modifier.padding(top = 4.dp).offset(x = -MessageMenuInkInset),
            ) {
                MessageMenuButton(
                    text = item.text,
                    selectText = page != null,
                    answer = item.takeIf { settled && !stopped && !streaming },
                    marked = marked,
                    onToggleMark = markActions?.takeIf { markable(item) }?.let { { it.toggle(item, item.text) } },
                )
                val time = formatDateTime(timelineItemTime(item))
                if (marked) {
                    Icon(
                        imageVector = RiffetIcons.Bookmark,
                        contentDescription = null,
                        tint = colors.accent,
                        modifier = Modifier.padding(end = 6.dp).size(14.dp),
                    )
                }
                if (stopped) {
                    Text(
                        text = stoppedLabel(),
                        style = type.caption,
                        color = colors.fg3,
                    )
                    if (time != null) Text("·", style = type.caption, color = colors.fg4, modifier = Modifier.padding(horizontal = 4.dp))
                }
                if (time != null) {
                    Text(
                        text = time,
                        style = type.caption,
                        color = colors.fg3,
                    )
                }
                // Beside the timestamp rather than only in the turn's process row: a turn that
                // produced nothing but prose has no process row at all, and that is exactly the
                // kind of turn whose speed you would still want to read back later.
                SpeedLabel(speed, leadingDot = stopped || time != null)
            }
        }
    }
}

/**
 * Reasoning, as the web's `ThoughtRow` renders it.
 *
 * Narration — the CLI's short summary in the reader's language — is the answer's markdown in `fg2`
 * with no label row. Raw thinking is long, English and rarely what anyone came to read, so it folds
 * to one row like a tool call: the brain icon, and the first sentence as the title. It stays
 * expandable because for models that never narrate it is the only reasoning there is.
 */
@Composable
internal fun ThoughtRow(item: TimelineItem.Thought, streaming: Boolean = false) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    if (item.channel == ReasoningChannel.NARRATION) {
        PlainText(
            text = item.text,
            row = MarkdownRow(item),
            color = colors.fg2,
            style = TimelineTheme.prose.body,
            codeStyle = TimelineTheme.prose.code,
            streaming = streaming,
        )
        return
    }
    var open by rememberSaveable(item.key) { mutableStateOf(false) }
    // While streaming, the preview reads only finished lines, so it is recomputed per line rather
    // than per chunk — unless nothing but blank lines has finished, when the line being written is
    // the preview.
    val lineEnd = if (streaming) item.text.lastIndexOf('\n') else -1
    val finishedText = lineEnd >= 0 && item.text.indexOfFirst { !it.isWhitespace() }.let { it in 0 until lineEnd }
    val preview = remember(if (finishedText) lineEnd else item.text, streaming) { reasoningPreview(item.text, streaming) }
    TimelineDisclosure(
        open = open,
        onToggle = { open = !open },
        leading = { ToolIcon(RiffetIcons.Brain) },
        title = {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "Think",
                    style = type.codeSmall.copy(fontWeight = FontWeight.Medium),
                    color = colors.fg3,
                    maxLines = 1,
                    softWrap = false,
                    modifier = Modifier.widthIn(min = 48.dp),
                )
                if (!open && preview.isNotEmpty()) {
                    Text(
                        text = preview,
                        style = type.bodySmall,
                        color = colors.fg3,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }
            }
        },
    ) {
        PlainText(
            text = item.text,
            row = MarkdownRow(item),
            color = colors.fg2,
            style = type.bodySmall,
            codeStyle = type.codeSmall,
            streaming = streaming,
        )
    }
}

private val SENTENCE_END_PATTERN = Regex("[.。!！?？](\\s|$)")
private val PARAGRAPH_BREAK_PATTERN = Regex("\\r?\\n[\\t ]*\\r?\\n")

/**
 * The folded title: the first sentence or line, `**` stripped, at most 160 characters. While the
 * reasoning streams it follows the first line of the latest finished paragraph, so it advances
 * without flickering on a half-written line.
 */
internal fun reasoningPreview(text: String, running: Boolean = false): String {
    val line = (if (running) streamingReasoningLine(text) else "").ifEmpty {
        text.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() }.orEmpty()
    }
    val stop = SENTENCE_END_PATTERN.find(line)?.range?.first ?: -1
    val sentence = (if (stop > 0) line.substring(0, stop + 1) else line).replace("**", "")
    return if (sentence.length > 160) sentence.take(160) + "…" else sentence
}

private fun streamingReasoningLine(text: String): String {
    val paragraphs = text.split(PARAGRAPH_BREAK_PATTERN)
    for (index in paragraphs.indices.reversed()) {
        val paragraph = paragraphs[index]
        val newline = paragraph.indexOf('\n')
        // The last paragraph is still being written unless a line of it has already ended.
        if (index == paragraphs.lastIndex && newline < 0) continue
        val line = (if (newline < 0) paragraph else paragraph.substring(0, newline)).trim()
        if (line.isNotEmpty()) return line
    }
    return ""
}

@Composable
private fun SessionReferenceChip(
    reference: riffet.contracts.CapturedSessionReference,
    recipientId: String,
    maxWidth: Dp = Dp.Unspecified,
) {
    val store = LocalSessionReferenceStore.current
    val openSource = LocalSessionReferenceOpen.current
    val scope = rememberCoroutineScope()
    val colors = TimelineTheme.colors
    val surfaces = LocalRiffetSurfaces.current
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val shape = RoundedCornerShape(style.controlRadius)
    var opened by remember(reference.snapshotRef) { mutableStateOf(false) }
    var original by remember(reference.snapshotRef) { mutableStateOf<List<String>?>(null) }
    var page by remember(reference.snapshotRef) { mutableStateOf(0) }
    var loading by remember(reference.snapshotRef) { mutableStateOf(false) }
    var failure by remember(reference.snapshotRef) { mutableStateOf<String?>(null) }
    Row(
        modifier = Modifier
            .widthIn(max = maxWidth)
            .heightIn(min = metrics.inlineControlHeight)
            .clip(shape)
            .background(surfaces.card)
            .border(1.dp, colors.line, shape)
            .clickable(role = Role.Button, onClickLabel = reference.title) { opened = true }
            .padding(horizontal = metrics.controlInset, vertical = metrics.controlInset / 2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(RiffetIcons.Message, null, Modifier.size(metrics.smallIconSize), tint = colors.fg3)
        Spacer(Modifier.width(metrics.controlInset / 2))
        Text(
            text = reference.title,
            style = TimelineTheme.type.caption,
            color = colors.fg2,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
    if (opened) riffet.ui.pickers.PickerOverlay(title = reference.title, onDismiss = { opened = false }, fullHeight = true) {
        val colors = riffet.ui.theme.LocalRiffetColors.current
        val inset = riffet.ui.pickers.SheetInset
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = inset)) {
            Text(stringResource(Res.string.session_reference_captured, formatDateTime(reference.capturedAt) ?: reference.capturedAt), style = TimelineTheme.type.caption)
            if (reference.coverage.completeness == "partial") Text(stringResource(Res.string.session_reference_partial), style = TimelineTheme.type.caption)
            if (reference.coverage.activeTurnIncomplete == true) Text(stringResource(Res.string.session_reference_unfinished), style = TimelineTheme.type.caption)
            Spacer(Modifier.height(8.dp))
            SelectableText {
                rememberResourceEnvironment()
                Text(original?.getOrNull(page) ?: riffet.shared.sessionReferenceExcerpt(reference.excerpt))
            }
            Spacer(Modifier.height(12.dp))
            Text(stringResource(Res.string.session_reference_retention), style = TimelineTheme.type.caption)
            Text(stringResource(Res.string.session_reference_scope), style = TimelineTheme.type.caption)
            failure?.let { Text(it, color = TimelineTheme.colors.danger) }
        }
        original?.takeIf { it.size > 1 }?.let { pages ->
            Row(Modifier.fillMaxWidth().padding(horizontal = inset), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                riffet.ui.design.RiffetIconButton(onClick = { page-- }, enabled = page > 0) {
                    Icon(RiffetIcons.ChevronLeft, stringResource(Res.string.session_reference_previous), Modifier.size(20.dp))
                }
                Text("${page + 1} / ${pages.size}", style = TimelineTheme.type.caption.copy(fontFeatureSettings = "tnum"))
                riffet.ui.design.RiffetIconButton(onClick = { page++ }, enabled = page < pages.lastIndex) {
                    Icon(RiffetIcons.ChevronRight, stringResource(Res.string.session_reference_next), Modifier.size(20.dp))
                }
            }
        }
        if (original == null) riffet.ui.design.GroupRow(
            title = stringResource(Res.string.session_reference_original),
            enabled = store != null && !loading,
            titleColor = colors.accent,
            onClick = {
                scope.launch {
                    loading = true
                    try { original = store?.sessionReferencePages(recipientId, reference.snapshotRef); page = 0; failure = null }
                    catch (error: kotlinx.coroutines.CancellationException) { throw error }
                    catch (error: Throwable) { failure = error.message }
                    finally { loading = false }
                }
            },
        )
        if (openSource != null) riffet.ui.design.GroupRow(
            title = stringResource(Res.string.session_reference_source),
            titleColor = colors.accent,
            onClick = { opened = false; openSource(reference.sessionId) },
        )
    }
}
