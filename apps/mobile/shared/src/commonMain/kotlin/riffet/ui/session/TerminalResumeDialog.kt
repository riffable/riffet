package riffet.ui.session

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.SessionResumeCommand
import riffet.shared.RiffetApi
import riffet.shared.releaseSessionCli
import riffet.shared.resumeCommand
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.ListPlaceholder
import riffet.ui.design.Spinner
import riffet.ui.design.materialContentBackground
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.AnimatedSheetNotice
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetInset
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_resume_command
import riffet_mobile.shared.generated.resources.session_resume_credentials
import riffet_mobile.shared.generated.resources.session_resume_id
import riffet_mobile.shared.generated.resources.session_resume_note
import riffet_mobile.shared.generated.resources.session_resume_title

private const val COPIED_MS = 1_500L

/**
 * The ID and the shell command that resume a conversation in a terminal. Copying the command first
 * stops this conversation's CLI in Riffet, so the terminal's is its only writer; a refusal (a turn
 * is running) is shown here and nothing is copied.
 */
@Composable
internal fun TerminalResumeDialog(api: RiffetApi, sessionId: String, onDismiss: () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val typography = LocalRiffetTypography.current
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    var resume by remember(sessionId) { mutableStateOf<SessionResumeCommand?>(null) }
    var loading by remember(sessionId) { mutableStateOf(true) }
    var error by remember(sessionId) { mutableStateOf<String?>(null) }
    var releasing by remember(sessionId) { mutableStateOf(false) }
    var copiedId by remember(sessionId) { mutableStateOf(false) }
    var copiedCommand by remember(sessionId) { mutableStateOf(false) }

    LaunchedEffect(sessionId) {
        loading = true
        try {
            resume = api.resumeCommand(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            error = failure.message
        } finally {
            loading = false
        }
    }
    LaunchedEffect(copiedId) { if (copiedId) { delay(COPIED_MS); copiedId = false } }
    LaunchedEffect(copiedCommand) { if (copiedCommand) { delay(COPIED_MS); copiedCommand = false } }

    @Composable
    fun Field(label: String, value: String, copied: Boolean, busy: Boolean, enabled: Boolean, onCopy: () -> Unit) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(enabled = enabled, role = Role.Button, onClick = onCopy)
                .heightIn(min = maxOf(metrics.controlHeight, metrics.rowSubtitleHeight))
                .padding(horizontal = metrics.rowPadding, vertical = metrics.rowPadding / 2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            Column(Modifier.weight(1f)) {
                Text(label, style = typography.row, color = if (enabled) colors.fg else surfaces.disabledContent, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    value,
                    style = typography.monoSmall,
                    color = if (enabled) colors.fg3 else surfaces.disabledContent,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = metrics.hairlineWidth * 2),
                )
            }
            if (busy) {
                Spinner(metrics.smallIconSize)
            } else {
                Icon(
                    if (copied) RiffetIcons.Check else RiffetIcons.Copy,
                    contentDescription = label,
                    tint = if (copied) surfaces.primaryAction else colors.fg2,
                    modifier = Modifier.size(metrics.smallIconSize),
                )
            }
        }
    }

    PickerOverlay(title = stringResource(Res.string.session_resume_title), onDismiss = onDismiss) {
        val cardShape = RoundedCornerShape(metrics.groupRadius)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(bottom = metrics.controlInset),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        ) {
            val read = resume
            when {
                read != null -> {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = SheetInset)
                            .clip(cardShape)
                            .background(materialContentBackground(surfaces.groupedPage)),
                    ) {
                        Field(stringResource(Res.string.session_resume_id), read.nativeSessionId, copiedId, busy = false, enabled = true) {
                            clipboard.setText(AnnotatedString(read.nativeSessionId))
                            copiedId = true
                        }
                        Field(stringResource(Res.string.session_resume_command), read.command, copiedCommand, busy = releasing, enabled = !releasing) {
                            releasing = true
                            error = null
                            scope.launch {
                                try {
                                    api.releaseSessionCli(sessionId)
                                    clipboard.setText(AnnotatedString(read.command))
                                    copiedCommand = true
                                } catch (cancellation: CancellationException) {
                                    throw cancellation
                                } catch (failure: Throwable) {
                                    error = failure.message
                                } finally {
                                    releasing = false
                                }
                            }
                        }
                    }
                    Column(
                        Modifier.padding(horizontal = SheetInset, vertical = metrics.controlInset / 2),
                        verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
                    ) {
                        Text(stringResource(Res.string.session_resume_note), style = typography.caption, color = colors.fg3)
                        if (read.credentialsOmitted) {
                            Text(stringResource(Res.string.session_resume_credentials), style = typography.caption, color = colors.fg3)
                        }
                    }
                }
                loading -> ListPlaceholder(count = 2)
            }
            AnimatedSheetNotice(error, SettingsNoticeKind.ERROR)
        }
    }
}
