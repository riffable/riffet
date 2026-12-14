package riffet.ui.preview

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap

// The JVM test host keeps the existing source view; the Android host supplies the WebView.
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
