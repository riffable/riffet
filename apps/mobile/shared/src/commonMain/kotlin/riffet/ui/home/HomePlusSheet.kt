package riffet.ui.home

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import org.jetbrains.compose.resources.stringResource
import riffet.ui.page.PaneAction
import riffet.ui.page.PaneActionBar
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.SheetActionRow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.external_import_action
import riffet_mobile.shared.generated.resources.home_plus_photos
import riffet_mobile.shared.generated.resources.session_files

/**
 * The new-session composer's `+` (mobile.md §9.13): attachments and the option to continue a terminal conversation.
 * Each entry acts first and the sheet then slides away, so nothing waits for the animation.
 */
@Composable
internal fun HomePlusSheet(
    title: String,
    onDismiss: () -> Unit,
    onPhotos: (() -> Unit)?,
    onFiles: (() -> Unit)?,
    uploading: Boolean,
    /** Continue a terminal conversation; null where the server cannot import. */
    onImport: (() -> Unit)?,
) {
    PickerSheetFrame(onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        val act: (() -> Unit) -> Unit = { action -> action(); host?.dismiss?.invoke() }
        PickerPage(title = title) {
            val attach = buildList {
                onPhotos?.let { add(PaneAction(RiffetIcons.Image, stringResource(Res.string.home_plus_photos), enabled = !uploading) { act(it) }) }
                onFiles?.let { add(PaneAction(RiffetIcons.FileText, stringResource(Res.string.session_files), enabled = !uploading) { act(it) }) }
            }
            PaneActionBar(attach)
            if (attach.isNotEmpty() && onImport != null) Spacer(Modifier.height(metrics.controlInset))
            if (onImport != null) SheetActionRow(
                label = stringResource(Res.string.external_import_action),
                icon = RiffetIcons.Clock,
                onClick = { act(onImport) },
            )
            Spacer(Modifier.height(metrics.controlInset))
        }
    }
}
