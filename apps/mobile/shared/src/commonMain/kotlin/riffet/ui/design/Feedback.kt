package riffet.ui.design

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.FloatState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import riffet.contracts.ANDROID_INDICATOR_STEP_MS
import riffet.ui.focus.SelectableText
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility

/*
 * The three shared states of mobile.md §5: a notice (one fact about the page, in place), an empty
 * state (nothing to show, and what to do about it) and a skeleton (the shape of what is loading).
 * Business code uses these; it does not draw its own banner, empty column or grey blocks.
 */

/** How serious a [Notice] is: its icon and the icon's tone. Text stays in the page's ink. */
internal enum class NoticeKind { INFO, SUCCESS, WARNING, ERROR }

/**
 * One fact the reader needs about the page or the object it shows, in place, on a card (mobile.md
 * §5): an icon in the kind's tone, an optional [title], the [message], then at most one [action].
 * Session blockage uses [actions] below the message for the server's available exits.
 * One notice per state: what a card, a row or the top bar already says is not repeated here.
 */
@Composable
internal fun Notice(
    message: String,
    kind: NoticeKind,
    modifier: Modifier = Modifier,
    title: String? = null,
    action: String? = null,
    onAction: (() -> Unit)? = null,
    actionEnabled: Boolean = true,
    background: Color = LocalRiffetSurfaces.current.card,
    maxLines: Int = Int.MAX_VALUE,
    onOverflow: ((Boolean) -> Unit)? = null,
    selectable: Boolean = false,
    actions: (@Composable () -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val (icon, tone) = when (kind) {
        NoticeKind.INFO -> RiffetIcons.Info to colors.fg3
        NoticeKind.SUCCESS -> RiffetIcons.Check to colors.accent
        NoticeKind.WARNING -> RiffetIcons.Warning to colors.warning
        NoticeKind.ERROR -> RiffetIcons.Error to colors.danger
    }
    val actionable = action != null && onAction != null
    val verticalPadding = metrics.controlInset * 2 / 3
    var expanded by remember(message, title) { mutableStateOf(false) }
    var clipped by remember(message, title) { mutableStateOf(false) }
    val effectiveMaxLines = if (expanded) Int.MAX_VALUE else maxLines
    val toggleExpand = onOverflow == null && maxLines < Int.MAX_VALUE && (clipped || expanded)
    Row(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(metrics.groupRadius))
            .background(background)
            .then(if (toggleExpand) Modifier.clickable(role = Role.Button) { expanded = !expanded } else Modifier)
            .padding(
                start = metrics.rowPadding,
                end = if (actionable) metrics.controlInset else metrics.rowPadding,
                top = verticalPadding,
                bottom = verticalPadding,
            ),
        verticalAlignment = if (actionable && title == null && actions == null) Alignment.CenterVertically else Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset * 3 / 4),
    ) {
        // The icon sits on the first line of text; the line height is the body-small one.
        Box(Modifier.height(with(LocalDensity.current) { type.bodySmall.lineHeight.toDp() }), contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = null, tint = tone, modifier = Modifier.size(metrics.smallIconSize))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (title != null) Text(title, style = type.label, color = colors.fg, maxLines = if (expanded) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
            val messageContent: @Composable () -> Unit = {
                Text(
                    message,
                    style = type.bodySmall,
                    color = if (title != null) colors.fg2 else colors.fg,
                    maxLines = effectiveMaxLines,
                    overflow = TextOverflow.Ellipsis,
                    onTextLayout = {
                        clipped = it.hasVisualOverflow
                        onOverflow?.invoke(it.hasVisualOverflow)
                    },
                )
            }
            if (selectable) SelectableText(content = messageContent) else messageContent()
            if (actions != null) actions()
        }
        if (action != null && onAction != null) NoticeActionLink(text = action, enabled = actionEnabled, onClick = onAction)
    }
}

/** Compact inline action inside [Notice] (mobile.md §1.2, §5): keeps visual height compact without bloating the banner to 48dp. */
@Composable
internal fun NoticeActionLink(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(metrics.selectionRadius))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            style = type.label.copy(fontWeight = FontWeight.Medium),
            color = if (enabled) colors.accent else colors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Nothing to show (mobile.md §5): an optional [icon], an optional [title], one sentence, then the
 * next step in [actions] (a [RiffetButton] or two). [fill] centres it in the page's remaining
 * height; off, it sits in a list's place with room above and below. A search with no results is
 * its own case: say what was searched, offer no action.
 */
@Composable
internal fun EmptyState(
    message: String?,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    title: String? = null,
    fill: Boolean = true,
    actions: (@Composable RowScope.() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    Column(
        modifier
            .then(if (fill) Modifier.fillMaxSize() else Modifier.fillMaxWidth())
            .padding(horizontal = metrics.pageInset * 2, vertical = metrics.sectionGap * 2),
        verticalArrangement = if (fill) Arrangement.Center else Arrangement.Top,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (icon != null) {
            Icon(icon, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(metrics.iconSize * 4 / 3))
            Spacer(Modifier.height(metrics.controlInset))
        }
        if (title != null) {
            Text(title, style = type.headline, color = colors.fg, textAlign = TextAlign.Center)
            Spacer(Modifier.height(metrics.hairlineWidth * 4))
        }
        if (!message.isNullOrBlank()) Text(message, style = type.bodySmall, color = colors.fg3, textAlign = TextAlign.Center)
        if (actions != null) {
            Spacer(Modifier.height(metrics.rowPadding))
            Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset), verticalAlignment = Alignment.CenterVertically, content = actions)
        }
    }
}

/**
 * The shape of something loading where it will appear (mobile.md §5): a block in the card's tone
 * that breathes slowly, still under reduced motion. Size it like what it stands for.
 */
@Composable
internal fun SkeletonBlock(modifier: Modifier = Modifier, shape: Shape = RoundedCornerShape(LocalInterfaceStyle.current.metrics.selectionRadius)) {
    val visibility = rememberVisualWorkVisibility()
    val pulse = skeletonPulse(visibility.visible)
    Box(
        modifier
            .visualWorkVisibility(visibility)
            .graphicsLayer {
                alpha = if (pulse == null) 1f else {
                    val wave = (1f - cos(pulse.floatValue * 2f * PI.toFloat())) / 2f
                    SkeletonAlphaMin + (1f - SkeletonAlphaMin) * wave
                }
            }
            .clip(shape)
            .background(LocalRiffetColors.current.fg.copy(alpha = 0.08f)),
    )
}

/** [count] list rows loading on one group card: a title line and a shorter second line each. */
@Composable
internal fun SkeletonRows(count: Int = 3, modifier: Modifier = Modifier, subtitle: Boolean = true) {
    val metrics = LocalInterfaceStyle.current.metrics
    val type = LocalRiffetTypography.current
    val density = LocalDensity.current
    val line = with(density) { type.row.fontSize.toDp() }
    val small = with(density) { type.bodySmall.fontSize.toDp() }
    Group(modifier) {
        repeat(count) { index ->
            Column(
                Modifier.fillMaxWidth().heightIn(min = if (subtitle) metrics.rowSubtitleHeight else metrics.rowHeight)
                    .padding(horizontal = metrics.rowPadding, vertical = metrics.rowPadding / 2),
                verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2, Alignment.CenterVertically),
            ) {
                // Uneven widths, so the rows read as text rather than as bars.
                SkeletonBlock(Modifier.fillMaxWidth(if (index % 2 == 0) 0.62f else 0.48f).height(line))
                if (subtitle) SkeletonBlock(Modifier.fillMaxWidth(if (index % 2 == 0) 0.38f else 0.3f).height(small))
            }
        }
    }
}

/** One stepped breathing turn for every block on screen; null (still) under reduced motion or off-screen. */
@Composable
private fun skeletonPulse(visible: Boolean): FloatState? {
    val motion = LocalRiffetMotion.current
    val animated = visualWorkActive(visible, decorative = true) && motion.LONG > 0
    // motion-loop: loading indicator; visualWorkActive(decorative = true) stops it under reduced motion and off screen
    return rememberSteppedTurn(animated, stepMillis = ANDROID_INDICATOR_STEP_MS.toLong(), periodMillis = SkeletonPulseMillis * 2L)
}

private const val SkeletonPulseMillis = 900
private const val SkeletonAlphaMin = 0.55f
