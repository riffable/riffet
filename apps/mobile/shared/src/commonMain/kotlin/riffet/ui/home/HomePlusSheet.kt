package riffet.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import org.jetbrains.compose.resources.stringResource
import riffet.ui.page.PaneAction
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.SheetActionRow
import riffet.ui.pickers.SheetInset
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_plus_commands_skills
import riffet_mobile.shared.generated.resources.external_import_action
import riffet_mobile.shared.generated.resources.home_plus_photos
import riffet_mobile.shared.generated.resources.pickers_tools_title
import riffet_mobile.shared.generated.resources.session_files
import riffet_mobile.shared.generated.resources.session_reference_action

/**
 * The new-session composer's `+` (mobile.md §9.13): attachments, `@`/`/` triggers, 技能与工具, and
 * continuing a terminal conversation. Each entry acts first and the sheet then slides away, so
 * nothing waits for the animation.
 */
@Composable
internal fun HomePlusSheet(
    title: String,
    onDismiss: () -> Unit,
    onPhotos: (() -> Unit)?,
    onFiles: (() -> Unit)?,
    uploading: Boolean,
    /** Summary shown next to 技能与工具; null omits the trailing value. */
    toolsSummary: String? = null,
    onOpenTools: (() -> Unit)? = null,
    onReferenceSession: (() -> Unit)? = null,
    onInsertSlash: (() -> Unit)? = null,
    /** Continue a terminal conversation; null where the server cannot import. */
    onImport: (() -> Unit)?,
) {
    PickerSheetFrame(onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        val typography = LocalRiffetTypography.current
        val act: (() -> Unit) -> Unit = { action -> action(); host?.dismiss?.invoke() }
        PickerPage(title = title) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                val attach = buildList {
                    onPhotos?.let { add(PaneAction(RiffetIcons.Image, stringResource(Res.string.home_plus_photos), enabled = !uploading) { act(it) }) }
                    onFiles?.let { add(PaneAction(RiffetIcons.FileText, stringResource(Res.string.session_files), enabled = !uploading) { act(it) }) }
                }
                if (attach.isNotEmpty()) {
                    HomePlusTiles(attach)
                }
                val hasTriggers = onReferenceSession != null || onInsertSlash != null
                val hasRows = hasTriggers || onOpenTools != null || onImport != null
                if (attach.isNotEmpty() && hasRows) {
                    Spacer(Modifier.height(metrics.controlInset / 2))
                    RiffetMenuSeparator()
                }
                onReferenceSession?.let { cite ->
                    SheetActionRow(
                        label = stringResource(Res.string.session_reference_action),
                        icon = RiffetIcons.MessageCircle,
                        onClick = { act(cite) },
                    )
                }
                onInsertSlash?.let { slash ->
                    SheetActionRow(
                        label = stringResource(Res.string.composer_plus_commands_skills),
                        icon = RiffetIcons.SquareTerminal,
                        onClick = { act(slash) },
                    )
                }
                if (hasTriggers && (onOpenTools != null || onImport != null)) {
                    RiffetMenuSeparator()
                }
                onOpenTools?.let { openTools ->
                    SheetActionRow(
                        label = stringResource(Res.string.pickers_tools_title),
                        icon = RiffetIcons.Puzzle,
                        onClick = { act(openTools) },
                        trailing = toolsSummary?.takeIf { it.isNotEmpty() }?.let { summary ->
                            {
                                Text(
                                    text = summary,
                                    style = typography.caption,
                                    color = colors.fg3,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        },
                    )
                }
                if (onImport != null) SheetActionRow(
                    label = stringResource(Res.string.external_import_action),
                    icon = RiffetIcons.Clock,
                    onClick = { act(onImport) },
                )
                Spacer(Modifier.height(metrics.controlInset))
            }
        }
    }
}

/**
 * Stepped muted tiles for the `+` attachment sheet: uses [LocalRiffetSurfaces.press] directly so
 * tiles stay legible on plain white sheets and in dark mode alike (not faded through materialContentBackground).
 */
@Composable
private fun HomePlusTiles(actions: List<PaneAction>) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val type = LocalRiffetTypography.current
    val tileShape = RoundedCornerShape(metrics.groupRadius)
    Row(
        Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset / 2),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        actions.forEach { action ->
            val tint = if (action.enabled) colors.fg else surfaces.disabledContent
            val iconTint = if (action.enabled) colors.fg2 else surfaces.disabledContent
            Column(
                Modifier
                    .weight(1f)
                    .heightIn(min = metrics.rowHeight * 3 / 2)
                    .clip(tileShape)
                    .background(surfaces.press)
                    .clickable(enabled = action.enabled, role = Role.Button, onClick = action.onClick)
                    .padding(horizontal = metrics.controlInset, vertical = metrics.controlInset),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2, Alignment.CenterVertically),
            ) {
                Icon(action.icon, contentDescription = null, tint = iconTint, modifier = Modifier.size(metrics.iconSize))
                Text(
                    action.label,
                    style = type.bodySmall,
                    color = tint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.Center,
                )
            }
        }
    }
}
