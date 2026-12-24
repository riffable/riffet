package riffet.ui.plugins

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.jetbrains.compose.resources.stringResource
import riffet.shared.PluginApproval
import riffet.ui.agents.rememberPluginServer
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.design.EmptyState
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetButton
import riffet.ui.sessionlist.relativeTimeAgo
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.MarkdownBody
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.plugin_approval_done
import riffet_mobile.shared.generated.resources.plugin_approval_gone

private val NoApprovals: StateFlow<PluginApprovalsState> = MutableStateFlow(PluginApprovalsState())

/**
 * One plugin approval (plugin-clients.md §4.5, a detail page of mobile.md §2.2): who asks and when, the whole text,
 * then the plugin's buttons at the bottom within reach of the thumb, styled by their tone. A decision in flight
 * disables them; its outcome is one snackbar, and a decided approval closes the page. One that is gone (decided
 * elsewhere, or expired) says so in its place. The host's notification opens here, so the text is read before any
 * button is pressed.
 */
@Composable
internal fun PluginApprovalPage(approvalKey: String, onBack: () -> Unit, serverId: String, serverName: String?) {
    val server = rememberPluginServer(serverId)
    val store = server?.approvals
    LaunchedEffect(store) { store?.refresh() }
    val state by remember(store) { store?.state ?: NoApprovals }.collectAsState()
    val now = platformNowMillis()
    val live = state.approvals.firstOrNull { it.key == approvalKey }?.takeIf { approval -> instantMillis(approval.expiresAt)?.let { it > now } ?: true }
    // Kept while a decision is answered, so the page does not empty under the reader before it closes.
    var shown by remember { mutableStateOf<PluginApproval?>(null) }
    if (live != null) shown = live
    val deciding = approvalKey in state.deciding
    // Once a decision has gone out from here, the text stays until the page closes on its outcome: the approval leaves
    // the store a frame before the outcome arrives, and the page must not flash 已处理 in between.
    var decided by remember { mutableStateOf(false) }
    if (deciding) decided = true
    val approval = if (live != null || deciding || decided) shown else null
    val snackbar = LocalRiffetSnackbar.current
    val done = stringResource(Res.string.plugin_approval_done)
    val failed = stringResource(Res.string.app_operation_failed)
    LaunchedEffect(state.outcome) {
        val outcome = state.outcome?.takeIf { it.key == approvalKey } ?: return@LaunchedEffect
        snackbar?.show(outcome.message?.takeIf { it.isNotBlank() } ?: if (outcome.failed) failed else done)
        store?.consumeOutcome()
        if (outcome.failed) decided = false else onBack()
    }
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val plugins by remember(server) { server?.plugins?.state ?: MutableStateFlow(PluginDirectoryState()) }.collectAsState()
    val plugin = plugins.plugins.firstOrNull { it.id == (approval ?: shown)?.pluginId }
    // A reading page, one sheet: the bar is the page's own colour, so the title just under it does not show through.
    RiffetPageScaffold(
        solidTopBar = true,
        topBar = { PageTopBar(title = plugin?.shownTitle ?: approval?.pluginLabel().orEmpty(), onBack = onBack) },
        bottomBar = approval?.takeIf { it.actions.isNotEmpty() }?.let { current ->
            {
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
                    verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
                ) {
                    current.actions.forEach { action ->
                        RiffetButton(
                            text = action.label,
                            onClick = { store?.decide(current, action.id) },
                            enabled = !deciding,
                            primary = action.tone == "primary",
                            danger = action.tone == "danger",
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        },
    ) { insets ->
        if (approval == null) {
            if (state.loaded) EmptyState(message = stringResource(Res.string.plugin_approval_gone), modifier = Modifier.padding(insets))
            return@RiffetPageScaffold
        }
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(insets)
                .widthIn(max = metrics.contentMaxWidth)
                .padding(horizontal = metrics.pageInset, vertical = metrics.sectionGap / 2),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            Text(approval.title, style = type.title, color = colors.fg)
            val meta = listOfNotNull(serverName, relativeTimeAgo(approval.createdAt, now)).joinToString(" · ")
            if (meta.isNotEmpty()) Text(meta, style = type.caption, color = colors.fg3)
            if (approval.body.isNotBlank()) {
                MarkdownBody(approval.body, color = colors.fg, style = type.body, codeStyle = type.mono,
                    modifier = Modifier.padding(top = metrics.controlInset))
            }
        }
    }
}
