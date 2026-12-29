package riffet.ui.plugins

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import org.jetbrains.compose.resources.stringResource
import riffet.shared.PluginDescriptor
import riffet.ui.agents.rememberPluginServer
import riffet.ui.design.GroupRow
import riffet.ui.icons.RiffetIcons
import riffet.ui.settings.PageBanner
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.settings.extensions.CenteredSpinner
import riffet.ui.theme.LocalPageActive
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.plugin_bot_add
import riffet_mobile.shared.generated.resources.plugin_bot_all
import riffet_mobile.shared.generated.resources.plugin_bot_connected
import riffet_mobile.shared.generated.resources.plugin_bot_connecting
import riffet_mobile.shared.generated.resources.plugin_bot_failed
import riffet_mobile.shared.generated.resources.plugin_group_bots
import riffet_mobile.shared.generated.resources.settings_disabled
import riffet_mobile.shared.generated.resources.settings_retry

/** Read only while this visit is visible. Selecting an account opens its own server's settings. */
@Composable
internal fun PluginBots(plugin: PluginDescriptor) {
    val server = rememberPluginServer() ?: return
    val active = LocalPageActive.current
    var bots by remember(server, plugin.id) { mutableStateOf<PluginBots?>(null) }
    var failed by remember(server, plugin.id) { mutableStateOf(false) }
    var reload by remember { mutableIntStateOf(0) }
    LaunchedEffect(server, plugin.id, plugin.declared?.imChannels, active, reload) {
        if (!active) return@LaunchedEffect
        failed = false
        try {
            bots = server.botAccounts(plugin)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            failed = true
        }
    }
    val open = pluginUrlOpener()
    val error = stringResource(Res.string.app_operation_failed)
    if (failed) PageBanner(error, SettingsNoticeKind.ERROR, stringResource(Res.string.settings_retry)) { reload++ }
    val current = bots
    if (current == null) {
        if (!failed) CenteredSpinner()
        return
    }
    SettingsGroup(if (current.accounts.isEmpty()) "" else stringResource(Res.string.plugin_group_bots)) {
        current.accounts.forEach { account ->
            val status = when (account.state) {
                "connected" -> Res.string.plugin_bot_connected
                "connecting" -> Res.string.plugin_bot_connecting
                "disabled" -> Res.string.settings_disabled
                else -> Res.string.plugin_bot_failed
            }
            GroupRow(account.name, value = stringResource(status), chevron = true, chevronIcon = RiffetIcons.ExternalLink, onClick = { open(account.url) })
        }
        current.allUrl?.let { url ->
            GroupRow(stringResource(Res.string.plugin_bot_all), chevron = true, chevronIcon = RiffetIcons.ExternalLink, onClick = { open(url) })
        }
        current.addUrl?.let { url ->
            GroupRow(stringResource(Res.string.plugin_bot_add), chevron = true, chevronIcon = RiffetIcons.ExternalLink, onClick = { open(url) })
        }
    }
}
