package riffet.ui.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import org.jetbrains.compose.resources.stringResource
import riffet.netcap.NetworkChannel
import riffet.netcap.NetworkChannelStatus
import riffet.netcap.NetworkChannels
import riffet.ui.design.GroupRow
import riffet.ui.theme.collectAsStateWhileShown
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.settings_network_capability

/** Concise status summary shown on the Settings home row for 「网络通道」. */
@Composable
internal fun networkChannelsSummary(): String {
    val channels = NetworkChannels.all
    if (channels.isEmpty()) return ""
    if (channels.size == 1) {
        val ch = channels[0]
        val state by ch.state.collectAsStateWhileShown()
        val detail = state.summary?.takeIf { it.isNotBlank() }
        return if (detail != null) "${ch.title} · $detail" else ch.title
    }
    val states = channels.map { it to it.state.collectAsStateWhileShown().value }
    val active = states.firstOrNull { (_, s) ->
        s.status == NetworkChannelStatus.Connected ||
            s.status == NetworkChannelStatus.Connecting ||
            s.status == NetworkChannelStatus.Reconnecting
    } ?: return ""
    val detail = active.second.summary?.takeIf { it.isNotBlank() }
    return if (detail != null) "${active.first.title} · $detail" else active.first.title
}

/**
 * Top-level page for [SettingsSection.NETWORK_CHANNELS].
 * When a single provider is registered, opens its screen directly inside [SettingsPage] to avoid
 * an unnecessary intermediate list step; with multiple providers, lists them all.
 */
@Composable
internal fun NetworkChannelsPage(
    onBack: () -> Unit,
    onOpenChannel: (NetworkChannel) -> Unit,
) {
    val channels = NetworkChannels.all
    if (channels.size == 1) {
        NetworkChannelPage(channels[0], onBack)
        return
    }
    SettingsPage(stringResource(Res.string.settings_network_capability), onBack) {
        NetworkChannelsSection(onOpenChannel)
    }
}

@Composable
fun NetworkChannelPage(channel: NetworkChannel, onBack: () -> Unit) {
    SettingsPage(channel.title, onBack, actions = { channel.Actions() }) {
        channel.Content(onBack)
    }
}

@Composable
internal fun NetworkChannelsSection(onOpen: (NetworkChannel) -> Unit) {
    val channels = NetworkChannels.all
    if (channels.isEmpty()) return
    SettingsGroup(stringResource(Res.string.settings_network_capability)) {
        channels.forEach { channel ->
            val state by channel.state.collectAsStateWhileShown()
            GroupRow(
                title = channel.title,
                value = state.summary,
                chevron = true,
                onClick = { onOpen(channel) },
            )
        }
    }
}
