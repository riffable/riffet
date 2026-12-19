package riffet.ui.composer

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuText
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_plus_add
import riffet_mobile.shared.generated.resources.composer_plus_commands_skills
import riffet_mobile.shared.generated.resources.composer_plus_reference_both
import riffet_mobile.shared.generated.resources.composer_plus_reference_file
import riffet_mobile.shared.generated.resources.composer_uploading
import riffet_mobile.shared.generated.resources.home_plus_photos
import riffet_mobile.shared.generated.resources.pickers_tools_title
import riffet_mobile.shared.generated.resources.session_files
import riffet_mobile.shared.generated.resources.session_reference_action

/**
 * Actions behind the composer's `+` button when it opens a menu (android.md §4.3, aligned with Web
 * `ComposerControls.tsx` and iOS `ConversationComposer.swift`): attachments, `@`/`/` triggers, and
 * a separator-delimited entry to open the conversation's 技能与工具 sheet.
 */
internal class ComposerPlusActions(
    val onPhotos: (() -> Unit)? = null,
    val onFiles: (() -> Unit)? = null,
    val canReferenceFiles: Boolean = false,
    val canReferenceSessions: Boolean = false,
    val canInsertSlash: Boolean = false,
    val toolsSummary: String? = null,
    val onOpenTools: (() -> Unit)? = null,
    val toolsEnabled: Boolean = true,
) {
    val hasAttachments: Boolean get() = onPhotos != null || onFiles != null
    val hasTriggers: Boolean get() = canReferenceFiles || canReferenceSessions || canInsertSlash
    val hasTools: Boolean get() = onOpenTools != null
    val hasAny: Boolean get() = hasAttachments || hasTriggers || hasTools
}

/** Inserts a `@` or `/` trigger at the caret, prepending a space when needed so the popup opens. */
internal fun insertComposerTrigger(current: TextFieldValue, sigil: String): TextFieldValue {
    val start = current.selection.min.coerceIn(0, current.text.length)
    val end = current.selection.max.coerceIn(start, current.text.length)
    val prefix = if (start > 0 && !current.text[start - 1].isWhitespace()) " " else ""
    val inserted = prefix + sigil
    val next = current.text.replaceRange(start, end, inserted)
    return TextFieldValue(next, TextRange(start + inserted.length))
}

/** Appends a `@` or `/` trigger to a plain draft string (used by sheets outside `ComposerCard`). */
internal fun appendComposerTrigger(text: String, sigil: String): String =
    if (text.isNotEmpty() && !text.last().isWhitespace()) "$text $sigil" else "$text$sigil"

@Composable
internal fun ComposerPlusButton(
    actions: ComposerPlusActions,
    upload: UploadBatch?,
    toolWidth: Dp,
    onInsertTrigger: (String) -> Unit,
    onOpenMenu: () -> Unit = {},
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val uploading = upload != null
    var menuOpen by remember { mutableStateOf(false) }

    Box {
        IconButton(
            onClick = { onOpenMenu(); menuOpen = true },
            enabled = !uploading || actions.hasTriggers || actions.hasTools,
            modifier = Modifier.width(toolWidth),
        ) {
            if (upload != null && !upload.failed) {
                val uploadingLabel = stringResource(Res.string.composer_uploading)
                RiffetProgressIndicator(
                    Modifier.size(metrics.buttonIconSize).semantics { stateDescription = uploadingLabel },
                    strokeWidth = metrics.focusWidth,
                    color = colors.fg3,
                )
            } else {
                Icon(
                    RiffetIcons.Plus,
                    stringResource(Res.string.composer_plus_add),
                    tint = colors.fg,
                    modifier = Modifier.size(metrics.iconSize),
                )
            }
        }
        RiffetDropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
            actions.onPhotos?.let { onPhotos ->
                RiffetMenuItem(
                    text = stringResource(Res.string.home_plus_photos),
                    icon = RiffetIcons.Image,
                    enabled = !uploading,
                    onClick = { menuOpen = false; onPhotos() },
                )
            }
            actions.onFiles?.let { onFiles ->
                RiffetMenuItem(
                    text = stringResource(Res.string.session_files),
                    icon = RiffetIcons.FileText,
                    enabled = !uploading,
                    onClick = { menuOpen = false; onFiles() },
                )
            }
            if (actions.hasAttachments && (actions.hasTriggers || actions.hasTools)) {
                RiffetMenuSeparator()
            }
            if (actions.canReferenceFiles || actions.canReferenceSessions) {
                val label = when {
                    actions.canReferenceFiles && actions.canReferenceSessions -> stringResource(Res.string.composer_plus_reference_both)
                    actions.canReferenceSessions -> stringResource(Res.string.session_reference_action)
                    else -> stringResource(Res.string.composer_plus_reference_file)
                }
                val icon = when {
                    actions.canReferenceFiles && actions.canReferenceSessions -> RiffetIcons.Link
                    actions.canReferenceSessions -> RiffetIcons.MessageCircle
                    else -> RiffetIcons.Folder
                }
                RiffetMenuItem(
                    text = label,
                    icon = icon,
                    onClick = { menuOpen = false; onInsertTrigger("@") },
                )
            }
            if (actions.canInsertSlash) {
                RiffetMenuItem(
                    text = stringResource(Res.string.composer_plus_commands_skills),
                    icon = RiffetIcons.SquareTerminal,
                    onClick = { menuOpen = false; onInsertTrigger("/") },
                )
            }
            if (actions.hasTools && actions.hasTriggers) {
                RiffetMenuSeparator()
            }
            actions.onOpenTools?.let { openTools ->
                RiffetMenuItem(
                    onClick = { menuOpen = false; openTools() },
                    icon = RiffetIcons.Puzzle,
                    enabled = actions.toolsEnabled,
                    trailing = actions.toolsSummary?.takeIf { it.isNotEmpty() }?.let { summary ->
                        {
                            Spacer(Modifier.width(metrics.controlInset))
                            Text(
                                text = summary,
                                style = typography.caption,
                                color = colors.fg3,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    },
                ) {
                    Text(
                        text = stringResource(Res.string.pickers_tools_title),
                        style = RiffetMenuText,
                        color = colors.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
