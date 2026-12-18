package riffet.ui.session

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import riffet.shared.RiffetApi

// The native iPhone app owns its own SwiftUI share sheet and WebKit preview; this Compose target is unused there.
@Composable
internal actual fun SessionSharePreview(
    api: RiffetApi,
    draftId: String,
    reloadToken: Int,
    modifier: Modifier,
    onLoaded: () -> Unit,
    onError: (String) -> Unit,
) = Unit
