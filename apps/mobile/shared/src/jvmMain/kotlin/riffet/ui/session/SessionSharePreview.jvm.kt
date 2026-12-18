package riffet.ui.session

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import riffet.shared.RiffetApi

// The JVM test host does not render the reader; the Android host supplies the WebView transport.
@Composable
internal actual fun SessionSharePreview(
    api: RiffetApi,
    draftId: String,
    reloadToken: Int,
    modifier: Modifier,
    onLoaded: () -> Unit,
    onError: (String) -> Unit,
) = Unit
