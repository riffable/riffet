package riffet.ui.preview

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import riffet.shared.RiffetApi

/** The platform can draw PDF pages from the original bytes. */
internal expect val nativePdfSupported: Boolean

/**
 * A project PDF or an attachment read through [api] into a private file that goes with the composition.
 * With [projectId], [path] is a project file and [version] is its hash. Without it, [path] is the
 * immutable attachment ID. [onUnavailable] lets the caller show its download action.
 */
@Composable
internal expect fun PlatformPdfPreview(api: RiffetApi, projectId: String?, path: String, version: String, modifier: Modifier, onUnavailable: () -> Unit)
