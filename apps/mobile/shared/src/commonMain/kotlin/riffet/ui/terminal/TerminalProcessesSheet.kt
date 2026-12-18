package riffet.ui.terminal

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.TerminalProcessSummary
import riffet.shared.RiffetApi
import riffet.shared.TerminalSignalResult
import riffet.shared.signalTerminal
import riffet.shared.terminalProcesses
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.SegmentedControl
import riffet.ui.files.formatBytes
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetActionRow
import riffet.ui.settings.SettingsButton
import riffet.ui.settings.SettingsFootnote
import riffet.ui.settings.settingsMessage
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun TerminalProcessesSheet(api: RiffetApi, terminalId: String, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val metrics = LocalInterfaceStyle.current.metrics
    var summary by remember { mutableStateOf<TerminalProcessSummary?>(null) }
    var busy by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    var result by remember { mutableStateOf<TerminalSignalResult?>(null) }
    var tree by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf<String?>(null) }
    val targets = listOf(stringResource(Res.string.term_process_foreground), stringResource(Res.string.term_process_tree))
    val fallback = stringResource(Res.string.pickers_retry)

    fun refresh(signal: String? = null) {
        if (busy) return
        val target = if (tree) "tree" else "foreground"
        busy = true
        failure = null
        result = null
        scope.launch {
            try {
                if (signal != null) result = api.signalTerminal(terminalId, signal, target)
                summary = api.terminalProcesses(terminalId)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Throwable) {
                failure = error.settingsMessage(fallback)
            } finally {
                busy = false
            }
        }
    }

    LaunchedEffect(api, terminalId) { refresh() }
    PickerOverlay(stringResource(Res.string.term_process_title), onDismiss, fullHeight = true) {
        SheetActionRow(stringResource(Res.string.session_refresh), RiffetIcons.Refresh, onClick = { refresh() }, enabled = !busy)
        failure?.let { SettingsFootnote(it) }
        result?.let { SettingsFootnote(stringResource(Res.string.term_process_result, it.signaled, it.failed)) }
        val state = summary ?: return@PickerOverlay
        if (!state.complete) SettingsFootnote(stringResource(Res.string.term_process_incomplete))
        if (state.processes.isEmpty()) SettingsFootnote(stringResource(Res.string.term_process_empty))
        LazyColumn(Modifier.weight(1f)) {
            if (state.listeningPorts.isNotEmpty()) item {
                GroupRow(stringResource(Res.string.term_process_ports),
                    subtitle = state.listeningPorts.joinToString { "${it.processName} :${it.port}" }, subtitleLines = Int.MAX_VALUE)
            }
            items(state.processes, key = { it.pid }) { process ->
                GroupRow(
                    title = "${process.pid} · ${process.name}",
                    subtitle = process.command?.takeUnless { it == process.name }, subtitleMono = true,
                    value = formatBytes(process.rssBytes),
                )
            }
        }
        if (state.alive) {
            SegmentedControl(targets, if (tree) 1 else 0, { tree = it == 1 }, enabled = !busy)
            Row(Modifier.fillMaxWidth().padding(vertical = metrics.controlInset), horizontalArrangement = Arrangement.SpaceEvenly) {
                for (signal in listOf("SIGINT", "SIGTERM", "SIGKILL")) {
                    SettingsButton(signal, { confirm = signal }, enabled = !busy && failure == null, danger = signal == "SIGKILL")
                }
            }
        }
    }
    confirm?.let { signal ->
        ConfirmDialog(
            title = stringResource(Res.string.term_process_confirm, targets[if (tree) 1 else 0], signal),
            message = if (signal == "SIGKILL") stringResource(Res.string.term_process_kill) else null,
            confirmLabel = stringResource(Res.string.timeline_terminal_send), danger = signal != "SIGINT",
            onConfirm = { confirm = null; refresh(signal) }, onDismiss = { confirm = null },
        )
    }
}
