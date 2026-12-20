package riffet.ui.session

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.MaterialRole
import riffet.ui.design.Notice
import riffet.ui.design.NoticeKind
import riffet.ui.design.floatingShadow
import riffet.ui.design.riffetMaterial
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.snackbarBottomBar
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_pending_confirmation_pill

/**
 * Floating recall pill shown when a pending [riffet.ui.interaction.InteractionCard] at the tail of
 * the transcript has scrolled out of view. Tapping smoothly jumps back to the card.
 */
@Composable
internal fun PendingConfirmationPill(
    visible: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val motion = LocalRiffetMotion.current
    AnimatedVisibility(visible = visible, modifier = modifier, enter = motion.popIn(), exit = motion.popOut()) {
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        val typography = LocalRiffetTypography.current
        val label = stringResource(Res.string.session_pending_confirmation_pill)
        val interactionSource = remember { MutableInteractionSource() }
        Box(
            modifier = Modifier
                .heightIn(min = metrics.controlHeight)
                .clickable(
                    interactionSource = interactionSource,
                    indication = null,
                    onClickLabel = label,
                    role = Role.Button,
                    onClick = onClick,
                )
                .semantics { contentDescription = label },
            contentAlignment = Alignment.Center,
        ) {
            Row(
                modifier = Modifier
                    .heightIn(min = metrics.buttonHeight)
                    .floatingShadow(CircleShape, outlined = false)
                    .clip(CircleShape)
                    .riffetMaterial(MaterialRole.CONTROL, CircleShape, LocalRiffetSurfaces.current.floating, interactionSource)
                    .background(colors.warning.copy(alpha = 0.12f), CircleShape)
                    .border(metrics.hairlineWidth, colors.warning.copy(alpha = 0.45f), CircleShape)
                    .indication(interactionSource, LocalIndication.current)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    RiffetIcons.Warning,
                    contentDescription = null,
                    tint = colors.warning,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = label,
                    style = typography.buttonSmall.copy(fontWeight = FontWeight.Medium),
                    color = colors.warning,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Icon(
                    RiffetIcons.ArrowDown,
                    contentDescription = null,
                    tint = colors.warning,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}

/** Transient composer send/validation error rendered in the above-dock floating overlay. */
@Composable
internal fun FloatingComposerErrorNotice(
    message: String,
    modifier: Modifier = Modifier,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    Notice(
        message = message,
        kind = NoticeKind.ERROR,
        background = surfaces.floating,
        modifier = modifier.floatingShadow(RoundedCornerShape(metrics.groupRadius)),
    )
}

/**
 * Isolated leaf reporting combined persistent bottom dock + above-dock floating overlay clearance
 * to [riffet.ui.page.LocalRiffetSnackbar] without recomposing the composer or timeline.
 */
@Composable
internal fun SnackbarClearance(height: Dp) {
    Box(Modifier.snackbarBottomBar(fixedHeight = height))
}
