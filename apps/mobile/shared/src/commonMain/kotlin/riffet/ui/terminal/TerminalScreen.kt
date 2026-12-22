package riffet.ui.terminal

import riffet.ui.gesture.riffetHorizontalScroll
import riffet.ui.theme.appearancePageBackground

import riffet.ui.design.AlertDialog
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.JumpToLatest
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetTextButton
import riffet.ui.page.PageBarAction
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.design.materialBackdropEnabled
import riffet.ui.page.snackbarBottomBar
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.background
import riffet.contracts.TERMINAL_KEPT_ROWS_PHONE
import riffet.contracts.TerminalClipboardWrite
import riffet.contracts.TerminalKind
import riffet.contracts.TerminalState
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.Spacer
import kotlinx.coroutines.launch
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.clickable
import androidx.compose.foundation.border
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.HorizontalDivider
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.jetbrains.compose.resources.stringResource
import riffet.shared.TerminalConnection
import riffet.shared.TerminalLink
import riffet.shared.TerminalOsc52Policy
import riffet.shared.terminalClipboardPreview
import riffet.shared.RiffetApi
import riffet.terminal.TerminalEmulator
import riffet.terminal.TerminalOutput
import riffet.ui.composer.newClientId
import riffet.ui.composer.rememberAttachmentPicker
import riffet.ui.composer.readClipboardAttachments
import riffet.ui.composer.PickedAttachment
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuText
import riffet.ui.settings.SettingsButton
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetThemeEntry
import riffet.ui.theme.LocalRiffetTypography
import riffet.shared.interruptTerminal
import riffet.shared.patchTerminal
import riffet.ui.settings.settingsMessage
import riffet_mobile.shared.generated.resources.*

/** The terminal's default size: about 52 columns on a 392dp-wide phone. */
private const val BASE_FONT_SP = 12.5f
/** A viewer squeezes a wider pane into the screen down to this size, then scrolls sideways. */
private const val MIN_FONT_SP = 8f
/** Upper bound for two-finger pinch-to-zoom on mobile screens. */
private const val MAX_FONT_SP = 20f

private enum class TerminalPanel { HISTORY, PROCESSES }

private fun compactPath(path: String?): String? {
    val trimmed = path?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() } ?: return null
    val parts = trimmed.split('/').filter { it.isNotEmpty() }
    return if (parts.size <= 2) trimmed else "…/${parts.takeLast(2).joinToString("/")}"
}

/**
 * A session's terminal on the phone (docs/MOBILE-TERMINAL.md, T2): the pane's live screen, read only.
 *
 * - The terminal text has its own size: the page uses a density with `fontScale = 1`, so neither the
 *   system font size nor the app's 文字大小 widens the cells. With them applied a 13sp grid was 30
 *   columns on a phone, too narrow for any agent CLI.
 * - The engine's grid is always the pane's size (`state` frames), never the page's: a viewer that
 *   interpreted a 100-column stream on a 54-column grid would scramble it, which is what the web's
 *   read-only view does today.
 * - Holding control (gained on connect when nobody else has it), the page asks the server to size the
 *   pane to what fits. As a viewer it shrinks the text to fit the pane's width, to [MIN_FONT_SP], and
 *   scrolls sideways beyond that.
 */
@Composable
internal fun TerminalScreen(
    api: RiffetApi,
    terminalId: String,
    title: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val entry = LocalRiffetThemeEntry.current
    val scope = rememberCoroutineScope()
    // The socket, frame decoding and parsing run here, one at a time, so
    // a flood of output (`cat` of a large file) never runs on the main thread. The emulator belongs
    // to this thread; the canvas draws the frames [TerminalSurfaceState] publishes from it.
    val worker = remember { Dispatchers.Default.limitedParallelism(1) }
    val workerScope = remember(scope, worker) { CoroutineScope(scope.coroutineContext + worker) }
    val clientId = remember(terminalId) { "app-${newClientId()}" }
    val replies = remember(api, terminalId) { ReplyOutput() }
    val surface = remember(replies) { TerminalSurfaceState(TerminalEmulator(replies, 100, 40, 10, 20, TERMINAL_KEPT_ROWS_PHONE, null), workerScope) }
    val scroll = remember(surface) { TerminalScrollState { surface.screen } }
    val clipboardWrites = remember(replies) { Channel<TerminalClipboardWrite>(Channel.CONFLATED) }
    val urlHandoffs = remember(replies) { Channel<String>(Channel.CONFLATED) }
    val deviceAuths = remember(replies) { Channel<Pair<String, String?>>(Channel.CONFLATED) }
    val connection = remember(replies) {
        TerminalConnection(api, terminalId, clientId, workerScope, onOutput = { data, fresh ->
            // On the worker. Each snapshot is a complete seed with its scrollback; start over from it.
            if (fresh) {
                surface.emulator.reset()
                scroll.toLiveNow()
            }
            replies.acceptClipboard = !fresh
            surface.emulator.append(data)
            // Published at most once per frame, however many output frames arrive meanwhile.
            surface.invalidate()
        }, onSnapshotGrid = { cols, rows ->
            val emulator = surface.emulator
            emulator.resize(cols, rows, emulator.getCellWidthPixels(), emulator.getCellHeightPixels())
        }, maxScrollbackRows = TERMINAL_KEPT_ROWS_PHONE, onClipboardWrite = { clipboardWrites.trySend(it) },
            onUrlHandoff = { url, _ -> urlHandoffs.trySend(url) },
            onDeviceAuth = { code, uri -> deviceAuths.trySend(code to uri) })
    }
    val input = remember(connection) { TerminalInputController(connection) { surface.screen } }
    val focusRequester = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    var keyboardOpen by remember { mutableStateOf(false) }
    var moreOpen by remember { mutableStateOf(false) }
    var actionsOpen by remember(terminalId) { mutableStateOf(false) }
    var clipboardPolicyOpen by remember(connection) { mutableStateOf(false) }
    var customizeKeysOpen by remember(terminalId) { mutableStateOf(false) }
    var confirmInterrupt by remember(terminalId) { mutableStateOf(false) }
    val displaySettings = riffet.shared.DisplaySettings.shared
    var lineInput by remember { mutableStateOf(false) }
    var userFontScale by remember(terminalId) { mutableFloatStateOf(1f) }
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val uriHandler = LocalUriHandler.current
    var clipboardRequest by remember(connection) { mutableStateOf<TerminalClipboardWrite?>(null) }
    var urlRequest by remember(connection) { mutableStateOf<String?>(null) }
    var deviceAuthRequest by remember(connection) { mutableStateOf<Pair<String, String?>?>(null) }
    LaunchedEffect(connection, clipboard) {
        for (write in clipboardWrites) {
            when (displaySettings.terminalOsc52Policy) {
                TerminalOsc52Policy.ASK -> if (clipboardRequest == null) clipboardRequest = write
                TerminalOsc52Policy.ALLOW -> clipboard.setText(AnnotatedString(write.text))
                TerminalOsc52Policy.DENY -> Unit
            }
        }
    }
    LaunchedEffect(connection) {
        for (url in urlHandoffs) {
            // Only surface the latest request; the shell opener is user-initiated and rare.
            urlRequest = url
        }
    }
    LaunchedEffect(connection) {
        for (auth in deviceAuths) {
            deviceAuthRequest = auth
        }
    }
    var attachmentError by remember(terminalId) { mutableStateOf<String?>(null) }
    var uploading by remember(terminalId) { mutableStateOf(false) }
    var agentAccessBusy by remember(terminalId) { mutableStateOf(false) }
    var agentAccessError by remember(terminalId) { mutableStateOf<String?>(null) }
    val unknownPaste = stringResource(Res.string.terminal_paste_unknown)
    val agentAccessFailed = stringResource(Res.string.terminal_access_failed)
    fun pasteFiles(files: List<PickedAttachment>) {
        if (files.isEmpty() || uploading) return
        uploading = true
        attachmentError = null
        scope.launch {
            try {
                val lease = connection.acquirePasteLease()
                val result = connection.pasteAttachments(files, newClientId(), lease)
                if (result.status != "completed") attachmentError = unknownPaste
            } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
            catch (error: Exception) { attachmentError = error.message }
            finally { uploading = false }
        }
    }
    val picker = rememberAttachmentPicker(onError = { attachmentError = it }, onPicked = ::pasteFiles)
    fun pasteClipboard() {
        if (uploading) return
        uploading = true
        attachmentError = null
        scope.launch {
            try {
                val lease = connection.acquirePasteLease()
                val files = readClipboardAttachments()
                if (files.isEmpty()) clipboard.getText()?.text?.let { connection.pasteClipboardText(it, lease) }
                else {
                    val result = connection.pasteAttachments(files, newClientId(), lease)
                    if (result.status != "completed") attachmentError = unknownPaste
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
            catch (error: Exception) { attachmentError = error.message }
            finally { uploading = false }
        }
    }
    fun openKeyboard() {
        focusRequester.requestFocus()
        keyboardOpen = true
        // The input connection is set up asynchronously; an immediate show() is often ignored.
        scope.launch {
            delay(150)
            keyboard?.show()
        }
    }
    fun closeKeyboard() {
        keyboard?.hide()
        keyboardOpen = false
    }
    DisposableEffect(connection) {
        replies.sink = connection::sendReply
        replies.clipboardSink = connection::receiveEmulatorClipboardWrite
        onDispose {
            connection.close()
            clipboardWrites.cancel()
        }
    }
    riffet.ui.theme.SessionDataEffect(connection) {
        connection.start()
        try {
            kotlinx.coroutines.awaitCancellation()
        } finally {
            connection.close()
        }
    }
    val link by connection.link.collectAsState()
    val info by connection.info.collectAsState()
    // Only a standalone shell can be authorized for the agent (server PATCH guard).
    val agentAccessAllowed = info?.let { it.kind == TerminalKind.SHELL && it.sessionId == null } == true
    val agentWritable = info?.agentWritable == true
    val serverId = api.serverOf(terminalId) ?: info?.projectId?.let { api.serverOf(it) } ?: api.targetServerId
    val target = remember(api, serverId) { api.forServer(serverId) }
    var panel by remember(target, terminalId) { mutableStateOf<TerminalPanel?>(null) }
    androidx.compose.runtime.key(target, terminalId) {
        when (panel) {
            TerminalPanel.HISTORY -> TerminalHistorySheet(target, terminalId) { panel = null }
            TerminalPanel.PROCESSES -> TerminalProcessesSheet(target, terminalId) { panel = null }
            null -> Unit
        }
    }
    fun setAgentWritable(value: Boolean) {
        if (agentAccessBusy) return
        agentAccessError = null
        agentAccessBusy = true
        scope.launch {
            try {
                // The ordered state stream carries the change. A late HTTP reply could restore an old lease.
                target.patchTerminal(terminalId, agentWritable = value)
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                agentAccessError = failure.settingsMessage(agentAccessFailed)
            } finally {
                agentAccessBusy = false
            }
        }
    }
    val dark = LocalRiffetDarkTheme.current
    val appearance = riffet.contracts.TerminalAppearance.fromArgb(colors.fg.toArgb(), colors.bg.toArgb())
    val palette = remember(entry, dark, appearance) { TerminalPalette.from(entry, dark, appearance) }
    LaunchedEffect(connection, appearance) { connection.followAppearance() }
    val notice by connection.notice.collectAsState()
    val owner = info?.ownerId
    val mine = owner != null && owner == clientId

    val paneCols = info?.cols?.toInt()
    val paneRows = info?.rows?.toInt()
    LaunchedEffect(paneCols, paneRows) {
        if (paneCols != null && paneRows != null) {
            withContext(worker) {
                val emulator = surface.emulator
                if (emulator.getColumns() != paneCols || emulator.getRows() != paneRows) {
                    emulator.resize(paneCols, paneRows, emulator.getCellWidthPixels(), emulator.getCellHeightPixels())
                    surface.invalidate()
                }
            }
        }
    }

    clipboardRequest?.let { write ->
        ConfirmDialog(
            title = stringResource(Res.string.terminal_clipboard_confirm),
            message = terminalClipboardPreview(write),
            confirmLabel = stringResource(Res.string.terminal_clipboard_write),
            onConfirm = {
                if (displaySettings.terminalOsc52Policy != TerminalOsc52Policy.DENY) clipboard.setText(AnnotatedString(write.text))
                clipboardRequest = null
            },
            onDismiss = { clipboardRequest = null },
        )
    }

    urlRequest?.let { url ->
        AlertDialog(
            onDismissRequest = { urlRequest = null },
            title = { Text(stringResource(Res.string.terminal_url_handoff_title)) },
            text = { Text(url) },
            confirmButton = {
                RiffetTextButton(onClick = {
                    // Keep the dialog on failure so Copy remains available.
                    if (runCatching { uriHandler.openUri(url) }.isSuccess) urlRequest = null
                }) { Text(stringResource(Res.string.terminal_url_handoff_open)) }
            },
            dismissButton = {
                Row {
                    RiffetTextButton(onClick = {
                        clipboard.setText(AnnotatedString(url))
                        urlRequest = null
                    }) {
                        Text(stringResource(Res.string.terminal_url_handoff_copy))
                    }
                    RiffetTextButton(onClick = { urlRequest = null }) {
                        Text(stringResource(Res.string.settings_cancel))
                    }
                }
            },
        )
    }

    deviceAuthRequest?.let { (code, verificationUri) ->
        AlertDialog(
            onDismissRequest = { deviceAuthRequest = null },
            title = { Text(stringResource(Res.string.terminal_device_auth_title)) },
            text = {
                Column {
                    Text(
                        code,
                        fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace,
                        style = typography.dialogTitle,
                    )
                    verificationUri?.let { uri ->
                        Text(uri, style = typography.dialogBody)
                    }
                }
            },
            confirmButton = {
                RiffetTextButton(
                    enabled = verificationUri != null,
                    onClick = {
                        if (verificationUri != null && runCatching { uriHandler.openUri(verificationUri) }.isSuccess) {
                            deviceAuthRequest = null
                        }
                    },
                ) { Text(stringResource(Res.string.terminal_device_auth_open)) }
            },
            dismissButton = {
                Row {
                    RiffetTextButton(onClick = {
                        clipboard.setText(AnnotatedString(code))
                        deviceAuthRequest = null
                    }) {
                        Text(stringResource(Res.string.terminal_device_auth_copy))
                    }
                    RiffetTextButton(onClick = { deviceAuthRequest = null }) {
                        Text(stringResource(Res.string.settings_cancel))
                    }
                }
            },
        )
    }

    RiffetPageScaffold(
        modifier = modifier.fillMaxSize().appearancePageBackground(LocalRiffetSurfaces.current.page),
        // Sizing the pane to the screen starts at once; only the grid waits for the slide.
        deferBody = false,
        topBar = {
            Column {
                val linkLabel = when (val current = link) {
                    TerminalLink.Connecting -> stringResource(Res.string.timeline_terminal_connecting)
                    TerminalLink.Live -> null
                    is TerminalLink.Reconnecting -> stringResource(Res.string.timeline_terminal_reconnecting)
                    is TerminalLink.Exited -> stringResource(Res.string.timeline_terminal_exited, current.exitCode ?: "?")
                    TerminalLink.Unauthenticated -> stringResource(Res.string.timeline_terminal_token_expired)
                }
                val leaseLabel = when {
                    link !is TerminalLink.Live -> null
                    mine -> null
                    owner != null -> stringResource(Res.string.timeline_terminal_other_controller)
                    else -> stringResource(Res.string.timeline_terminal_read_only)
                }
                val displayTitle = info?.paneTitle?.takeIf { it.isNotBlank() }
                    ?: info?.foregroundCommand?.takeIf { it.isNotBlank() }
                    ?: title
                val cwdLabel = compactPath(info?.cwd)
                PageTopBar(title = displayTitle, onBack = onBack, subtitle = listOfNotNull(linkLabel, leaseLabel, cwdLabel).joinToString(" · ").ifEmpty { null }) {
                    if (uploading || agentAccessBusy) { riffet.ui.design.RiffetProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp) }
                    if (link is TerminalLink.Live && owner != null && !mine) {
                        SettingsButton(text = stringResource(Res.string.timeline_terminal_take_over), onClick = { connection.takeOver() })
                    }
                    Box {
                        PageBarAction(
                            icon = RiffetIcons.Ellipsis,
                            description = stringResource(Res.string.timeline_more_actions),
                            onClick = { clipboardPolicyOpen = false; actionsOpen = true },
                        )
                        RiffetDropdownMenu(expanded = actionsOpen, onDismissRequest = { actionsOpen = false }) {
                            if (clipboardPolicyOpen) {
                                TerminalOsc52Policy.entries.forEach { policy ->
                                    val label = when (policy) {
                                        TerminalOsc52Policy.ASK -> Res.string.terminal_clipboard_ask
                                        TerminalOsc52Policy.ALLOW -> Res.string.terminal_clipboard_allow
                                        TerminalOsc52Policy.DENY -> Res.string.terminal_clipboard_deny
                                    }
                                    RiffetMenuItem(
                                        selected = policy == displaySettings.terminalOsc52Policy,
                                        showCheck = true,
                                        onClick = {
                                            displaySettings.changeTerminalOsc52Policy(policy)
                                            actionsOpen = false
                                        },
                                    ) { Text(stringResource(label)) }
                                }
                            } else {
                                val metrics = LocalInterfaceStyle.current.metrics
                                val currentPolicyLabel = when (displaySettings.terminalOsc52Policy) {
                                    TerminalOsc52Policy.ASK -> Res.string.terminal_clipboard_ask
                                    TerminalOsc52Policy.ALLOW -> Res.string.terminal_clipboard_allow
                                    TerminalOsc52Policy.DENY -> Res.string.terminal_clipboard_deny
                                }
                                RiffetMenuItem(
                                    onClick = { clipboardPolicyOpen = true },
                                    trailing = {
                                        Spacer(Modifier.width(metrics.controlInset))
                                        Text(
                                            stringResource(currentPolicyLabel),
                                            style = RiffetMenuText,
                                            color = colors.fg3,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Spacer(Modifier.width(metrics.controlInset / 3))
                                        Icon(
                                            RiffetIcons.ChevronRight,
                                            contentDescription = null,
                                            tint = colors.fg3,
                                            modifier = Modifier.size(metrics.smallIconSize),
                                        )
                                    },
                                ) {
                                    Text(
                                        stringResource(Res.string.terminal_clipboard_policy),
                                        style = RiffetMenuText,
                                        color = colors.fg,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                RiffetMenuItem(
                                    text = stringResource(Res.string.timeline_terminal_customize_keys),
                                    icon = RiffetIcons.Keyboard,
                                    onClick = {
                                        actionsOpen = false
                                        customizeKeysOpen = true
                                    },
                                )
                                if (agentAccessAllowed) {
                                    RiffetMenuItem(
                                        text = stringResource(Res.string.term_history_entry), icon = RiffetIcons.Search,
                                        onClick = { actionsOpen = false; closeKeyboard(); panel = TerminalPanel.HISTORY },
                                    )
                                    RiffetMenuItem(
                                        text = stringResource(Res.string.term_process_title), icon = RiffetIcons.Activity,
                                        onClick = { actionsOpen = false; closeKeyboard(); panel = TerminalPanel.PROCESSES },
                                    )
                                    RiffetMenuItem(
                                        onClick = {
                                            actionsOpen = false
                                            setAgentWritable(!agentWritable)
                                        },
                                        selected = agentWritable,
                                        showCheck = true,
                                        enabled = !agentAccessBusy,
                                    ) {
                                        Text(
                                            stringResource(Res.string.terminal_access_label),
                                            style = RiffetMenuText,
                                            color = colors.fg,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                RiffetMenuSeparator()
                                RiffetMenuItem(
                                    text = stringResource(Res.string.timeline_terminal_interrupt_process),
                                    icon = RiffetIcons.OctagonX,
                                    enabled = info?.state == TerminalState.RUNNING,
                                    danger = true,
                                    onClick = {
                                        actionsOpen = false
                                        confirmInterrupt = true
                                    },
                                )
                            }
                        }
                    }
                    if (customizeKeysOpen) {
                        TerminalQuickKeysDialog(
                            keys = displaySettings.terminalQuickKeys,
                            onChange = { displaySettings.changeTerminalQuickKeys(it) },
                            onDismiss = { customizeKeysOpen = false },
                        )
                    }
                    if (confirmInterrupt) {
                        ConfirmDialog(
                            title = stringResource(Res.string.confirm_interrupt_title, title),
                            confirmLabel = stringResource(Res.string.timeline_terminal_interrupt_process),
                            danger = true,
                            onConfirm = {
                                confirmInterrupt = false
                                scope.launch { runCatching { api.interruptTerminal(terminalId) } }
                            },
                            onDismiss = { confirmInterrupt = false },
                        )
                    }
                }
                (notice ?: attachmentError ?: agentAccessError)?.let { Text(it, style = typography.caption, color = colors.danger, modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) }
            }
        },
        bottomBar = if (link !is TerminalLink.Exited && link != TerminalLink.Unauthenticated) ({
            val style = LocalInterfaceStyle.current
            val surfaces = LocalRiffetSurfaces.current
            val backdropEnabled = materialBackdropEnabled
            Column(Modifier.fillMaxWidth().snackbarBottomBar()) {
                if (!backdropEnabled) {
                    HorizontalDivider(
                        thickness = style.metrics.hairlineWidth,
                        color = if (style.components.surfaces.softLines) surfaces.hairline else colors.line,
                    )
                }
                if (lineInput) LineInput(onSend = { text, submit -> input.paste(text, submit) })
                if (!riffet.ui.design.LocalRiffetWindowInfo.current.physicalKeyboard) TerminalKeyBar(
                    controller = input,
                    onToggleKeyboard = { if (keyboardOpen) closeKeyboard() else openKeyboard() },
                    moreOpen = moreOpen,
                    onToggleMore = { moreOpen = !moreOpen },
                    quickKeys = displaySettings.terminalQuickKeys,
                    moreActions = listOfNotNull(
                        stringResource(Res.string.timeline_terminal_paste) to { pasteClipboard() },
                        if (picker.available) stringResource(Res.string.timeline_attachment) to { if (!uploading) picker.launch() } else null,
                        (if (lineInput) {
                            stringResource(Res.string.timeline_terminal_line_input_off)
                        } else {
                            stringResource(Res.string.timeline_terminal_line_input_on)
                        }) to { lineInput = !lineInput },
                        if (mine) stringResource(Res.string.timeline_terminal_release_control) to { connection.release() } else null,
                    ),
                )
                TerminalKeyboardField(input, focusRequester)
            }
        }) else null,
        overlay = { insets ->
            JumpToLatest(
                visible = !scroll.atBottom,
                label = stringResource(Res.string.timeline_terminal_back_to_live),
                onClick = { scope.launch { scroll.toLive() } },
                modifier = Modifier.align(Alignment.BottomEnd).padding(insets).padding(end = 8.dp, bottom = 4.dp),
            )
        },
    ) { contentInsets ->
        val density = LocalDensity.current
        CompositionLocalProvider(LocalDensity provides Density(density.density, 1f)) {
            // A small inset keeps the text off the screen's edges; the grid is fitted inside it.
            BoxWithConstraints(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Color(palette.background))
                .padding(contentInsets).padding(horizontal = 6.dp, vertical = 2.dp)) {
                val widthPx = constraints.maxWidth.toFloat()
                val heightPx = constraints.maxHeight.toFloat()
                val base = rememberTerminalCellMetrics(BASE_FONT_SP.sp)
                val fitCols = (widthPx / base.width).toInt().coerceAtLeast(20)
                val measuredRows = (heightPx / base.height).toInt().coerceAtLeast(5)
                // The soft keyboard shrinks the page but must not reflow the CLI on every open and
                // close: the pane keeps the rows it had. The viewport follows the cursor instead
                // of pulling the input upward by all of the blank rows below it.
                val imeOpen = WindowInsets.ime.getBottom(LocalDensity.current) > 0
                var fitRows by remember { mutableIntStateOf(measuredRows) }
                if (!imeOpen && measuredRows != fitRows) fitRows = measuredRows
                LaunchedEffect(fitCols, fitRows) {
                    delay(250)
                    connection.requestSize(fitCols, fitRows)
                }

                // The socket drops its lease and metadata on exit. The last frame remains scrollable.
                val cols = surface.columns
                // Owner: the pane is being sized to fit at the base size. Viewer: shrink to the pane's width.
                val autoFontSp = if (mine || cols <= fitCols) BASE_FONT_SP else maxOf(MIN_FONT_SP, BASE_FONT_SP * fitCols / cols)
                val fontSp = (autoFontSp * userFontScale).coerceIn(MIN_FONT_SP, MAX_FONT_SP)
                val metrics = rememberTerminalCellMetrics(fontSp.sp)
                val surfaceWidth = maxOf(with(LocalDensity.current) { (cols * metrics.width).toDp() }, maxWidth)
                riffet.ui.page.PageBody(Modifier.fillMaxSize()) {
                    Box(
                        Modifier
                            .fillMaxSize()
                            .pointerInput(terminalId) {
                                awaitEachGesture {
                                    while (true) {
                                        val event = awaitPointerEvent()
                                        val pressed = event.changes.count { it.pressed }
                                        if (pressed >= 2) {
                                            val zoom = event.calculateZoom()
                                            if (zoom != 1f) {
                                                userFontScale = (userFontScale * zoom).coerceIn(MIN_FONT_SP / BASE_FONT_SP, MAX_FONT_SP / BASE_FONT_SP)
                                                event.changes.forEach { it.consume() }
                                            }
                                        }
                                        if (pressed == 0) break
                                    }
                                }
                            }
                            .riffetHorizontalScroll(rememberScrollState()),
                    ) {
                        TerminalScrollView(
                            surface = surface,
                            scroll = scroll,
                            palette = palette,
                            fontSize = fontSp.sp,
                            followCursor = imeOpen,
                            onAlternateScroll = { steps ->
                                if (mine) {
                                    val key = if (steps > 0) riffet.terminal.KeyHandler.KEYCODE_DPAD_UP else riffet.terminal.KeyHandler.KEYCODE_DPAD_DOWN
                                    repeat(kotlin.math.abs(steps)) { input.key(key, useSticky = false) }
                                }
                            },
                            modifier = Modifier.width(surfaceWidth).fillMaxHeight(),
                            onTap = { if (link !is TerminalLink.Exited && link != TerminalLink.Unauthenticated) openKeyboard() },
                        )
                    }
                }
                if (link is TerminalLink.Connecting) {
                    Text(stringResource(Res.string.timeline_terminal_connecting_message), style = typography.caption, color = colors.fg3, modifier = Modifier.align(Alignment.Center))
                }
            }
        }
    }
}

/** 整行输入: a visible field for long prompts, voice input and keyboards that compose whole phrases. */
@Composable
private fun LineInput(onSend: (text: String, submit: Boolean) -> Boolean) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    var text by remember { mutableStateOf("") }
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        riffet.ui.design.RiffetTextField(
            value = text,
            onValueChange = { text = it },
            singleLine = false,
            maxLines = 5,
            modifier = Modifier.weight(1f),
        )
        Spacer(Modifier.width(6.dp))
        SettingsButton(text = stringResource(Res.string.timeline_terminal_insert), enabled = text.isNotEmpty(), onClick = { if (onSend(text, false)) text = "" })
        Spacer(Modifier.width(6.dp))
        SettingsButton(text = stringResource(Res.string.timeline_terminal_send), primary = true, onClick = { if (onSend(text, true)) text = "" })
    }
}

/** Forwards the engine's replies to [sink] ([TerminalConnection.sendReply], which drops them without control). */
private class ReplyOutput : TerminalOutput() {
    var sink: ((String) -> Unit)? = null
    var clipboardSink: ((String) -> Unit)? = null
    var acceptClipboard = false
    override fun write(data: ByteArray, offset: Int, count: Int) {
        sink?.invoke(data.decodeToString(offset, offset + count))
    }
    override fun titleChanged(oldTitle: String?, newTitle: String?) = Unit
    override fun onCopyTextToClipboard(text: String) {
        if (acceptClipboard) clipboardSink?.invoke(text)
    }
    override fun onPasteTextFromClipboard() = Unit
    override fun onBell() = Unit
    override fun onColorsChanged() = Unit
}
