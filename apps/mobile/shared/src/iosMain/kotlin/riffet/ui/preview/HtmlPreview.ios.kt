package riffet.ui.preview

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap

// The native iPhone app owns its WebKit preview; this older Compose host keeps source mode.
internal actual val htmlPreviewSupported: Boolean = false

@Composable
internal actual fun PlatformHtmlPreview(
    document: PreviewDocument,
    modifier: Modifier,
    onError: (String) -> Unit,
    onOpenDiagram: ((ImageBitmap, String) -> Unit)?,
) = Unit

@Composable
internal actual fun PlatformSitePreview(url: String?, modifier: Modifier, onPage: (url: String, status: Int) -> Unit, onError: (String) -> Unit) = Unit

internal actual val nativePdfSupported: Boolean = false

@Composable
internal actual fun PlatformPdfPreview(api: riffet.shared.RiffetApi, projectId: String?, path: String, version: String, modifier: Modifier, onUnavailable: () -> Unit) = Unit
