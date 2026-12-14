package riffet.ui.session

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import org.jetbrains.compose.resources.stringResource
import riffet.ui.page.PageBarAction
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuLabel
import riffet.ui.sessionlist.isJustNow
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.state.ConnectionView
import riffet.ui.state.retryable
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.rememberTickingNow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_disconnected
import riffet_mobile.shared.generated.resources.session_no_network
import riffet_mobile.shared.generated.resources.session_no_network_age
import riffet_mobile.shared.generated.resources.session_no_network_synced_now
import riffet_mobile.shared.generated.resources.session_offline
import riffet_mobile.shared.generated.resources.session_offline_age
import riffet_mobile.shared.generated.resources.session_offline_synced_now
import riffet_mobile.shared.generated.resources.session_retry
import riffet_mobile.shared.generated.resources.session_syncing

/** A catch-up that ends sooner than this never shows its spinner, so coming back to the app does not flash. */
private const val SPINNER_DELAY_MILLIS = 500L

/** Once shown, the spinner stays this long, so it does not blink. */
private const val SPINNER_MIN_MILLIS = 600L

/**
 * The connection in the session's top bar (docs/MOBILE.md「连接状态」): nothing while current, a small
 * spinner while catching up, and otherwise one quiet icon (`fg3`, the bar's icon size): no network
 * (`wifi-off`), or a server that cannot be reached or a stream that gave up (`cloud-off`). The icon
 * opens a menu that says how old the screen is and, where it means something, offers to retry. Its words are also the icon's accessible name.
 */
@Composable
internal fun ConnectionIndicator(view: ConnectionView, onRetry: () -> Unit) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val syncing = view is ConnectionView.Syncing
    var spinning by remember { mutableStateOf(false) }
    var spinningSince by remember { mutableLongStateOf(0L) }
    LaunchedEffect(syncing) {
        if (syncing) {
            if (!spinning) {
                delay(SPINNER_DELAY_MILLIS)
                spinning = true
                spinningSince = platformNowMillis()
            }
        } else if (spinning) {
            delay((SPINNER_MIN_MILLIS - (platformNowMillis() - spinningSince)).coerceAtLeast(0L))
            spinning = false
        }
    }
    val words = connectionWords(view)
    when {
        // A spinner already shown finishes its minimum time even if the catch-up ended.
        spinning && (syncing || view is ConnectionView.Current) -> {
            val label = stringResource(Res.string.session_syncing)
            Box(Modifier.size(metrics.controlHeight).semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
                RiffetProgressIndicator(modifier = Modifier.size(14.dp), color = colors.fg3, strokeWidth = 1.5.dp)
            }
        }
        syncing || view is ConnectionView.Current -> Unit
        else -> {
            var open by remember { mutableStateOf(false) }
            Box {
                PageBarAction(
                    icon = if (view is ConnectionView.NoNetwork) RiffetIcons.WifiOff else RiffetIcons.ServerOff,
                    description = words.orEmpty(),
                    onClick = { open = true },
                    // Quiet: the composer already says it is offline where it matters, at sending.
                    tint = colors.fg3,
                )
                RiffetDropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                    if (words != null) RiffetMenuLabel(words)
                    if (view.retryable) {
                        RiffetMenuItem(text = stringResource(Res.string.session_retry), onClick = {
                            open = false
                            onRetry()
                        })
                    }
                }
            }
        }
    }
}

/** What [view] says in words: the state, and how old the screen is when that is known. */
@Composable
private fun connectionWords(view: ConnectionView): String? {
    val syncedAt = when (view) {
        is ConnectionView.NoNetwork -> view.syncedAt
        is ConnectionView.Offline -> view.syncedAt
        else -> null
    }
    // Refreshed every minute, so an hour offline does not keep saying 刚刚同步.
    val now = rememberTickingNow(active = syncedAt != null, intervalMillis = 60_000L)
    return when (view) {
        is ConnectionView.NoNetwork -> when {
            syncedAt == null -> stringResource(Res.string.session_no_network)
            isJustNow(syncedAt, now) -> stringResource(Res.string.session_no_network_synced_now)
            else -> stringResource(Res.string.session_no_network_age, relativeTimeLabel(syncedAt, now))
        }
        is ConnectionView.Offline -> when {
            syncedAt == null -> stringResource(Res.string.session_offline)
            isJustNow(syncedAt, now) -> stringResource(Res.string.session_offline_synced_now)
            else -> stringResource(Res.string.session_offline_age, relativeTimeLabel(syncedAt, now))
        }
        is ConnectionView.Disconnected -> view.reason.takeIf { it.isNotBlank() } ?: stringResource(Res.string.session_disconnected)
        ConnectionView.Syncing -> stringResource(Res.string.session_syncing)
        ConnectionView.Current -> null
    }
}
