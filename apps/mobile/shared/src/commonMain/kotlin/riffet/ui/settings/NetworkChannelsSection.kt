package riffet.ui.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import org.jetbrains.compose.resources.stringResource
import riffet.netcap.NetworkChannel
import riffet.netcap.NetworkChannels
import riffet.ui.design.GroupRow
import riffet.ui.theme.collectAsStateWhileShown
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.settings_network_capability

/**
 * Renders optional client-side network channels registered via `:features:netcap-api`.
 * Default public builds have no providers and render nothing.
 */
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
