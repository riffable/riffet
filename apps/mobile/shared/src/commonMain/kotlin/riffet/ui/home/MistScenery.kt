package riffet.ui.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Constraints
import kotlin.math.roundToInt
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.AdaptiveReadingWidth
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.NewSessionMarkFoldedSize
import riffet.ui.design.NewSessionMarkGap
import riffet.ui.design.NewSessionMarkSize
import riffet.ui.design.NewSessionPlaceGap
import riffet.ui.icons.LiveBrandMark
import riffet.ui.page.LocalTabletPanes
import riffet.ui.page.blockTouchesWhen
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.pickerAnchor
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_switch_project

/*
 * Shared new-session stage backdrop: a centred mark and caption above the bottom-docked composer
 * (or above a centred dock on tablets), folding smoothly as the keyboard opens. Used by both
 * [NewSessionPage] and [riffet.ui.team.MemberPage] so they share one isomorphic layout.
 */
@Composable
internal fun HomeStageScene(
    fold: NewSessionFold,
    insets: PaddingValues,
    mark: @Composable () -> Unit,
    caption: @Composable () -> Unit,
    centeredDock: (@Composable () -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    Layout(
        content = {
            Box { mark() }
            Box { caption() }
            if (centeredDock != null) Box { centeredDock() }
        },
    ) { measurables, constraints ->
        val markSize = NewSessionMarkSize.roundToPx()
        val markPlaceable = measurables[0].measure(Constraints.fixed(markSize, markSize))
        val captionPlaceable = measurables[1].measure(Constraints(maxWidth = constraints.maxWidth))
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val dockWidth = minOf(AdaptiveReadingWidth.roundToPx(), (width - metrics.pageInset.roundToPx() * 2).coerceAtLeast(0))
        val dock = measurables.getOrNull(2)?.measure(Constraints.fixedWidth(dockWidth))
        val dockGap = if (dock != null && dock.height > 0) metrics.sectionGap.roundToPx() else 0
        layout(width, height) {
            val folded = fold.value()
            val top = insets.calculateTopPadding().roundToPx() // compose-pitfalls: allow layout-phase placement
            val bottom = if (dock != null) insets.calculateBottomPadding().roundToPx() else 0 // compose-pitfalls: allow layout-phase placement
            val room = (height - top - bottom).coerceAtLeast(0)
            // At rest the mark and the caption are one group centred in the room; folded, the mark alone is.
            val group = markSize + NewSessionMarkGap.roundToPx() + captionPlaceable.height + dockGap + (dock?.height ?: 0)
            val rest = top + ((room - group) / 2).coerceAtLeast(0) + markSize / 2f
            val centreY = lerp(rest, top + room / 2f, folded)
            val centreX = width / 2f
            val markScale = lerp(1f, NewSessionMarkFoldedSize / NewSessionMarkSize, folded)
            val markTop = centreY - markSize / 2f
            markPlaceable.placeWithLayer((centreX - markSize / 2f).roundToInt(), markTop.roundToInt()) {
                scaleX = markScale
                scaleY = markScale
            }
            val captionTop = centreY + markSize * markScale / 2f + NewSessionMarkGap.toPx()
            captionPlaceable.placeWithLayer(((width - captionPlaceable.width) / 2f).roundToInt(), captionTop.roundToInt()) {
                // Gone before the top bar's switcher comes in (FoldHandover), moving up with the mark meanwhile.
                alpha = (1f - folded / FoldHandover).coerceIn(0f, 1f)
            }
            if (dock != null) {
                val restingY = rest + markSize / 2f + NewSessionMarkGap.toPx() + captionPlaceable.height + dockGap
                val typingY = (height - bottom - dock.height - metrics.controlInset.roundToPx()).coerceAtLeast(top)
                dock.place((width - dock.width) / 2, lerp(restingY.coerceAtMost(typingY.toFloat()), typingY.toFloat(), folded).roundToInt())
            }
        }
    }
}

@Composable
internal fun MistScenery(
    place: NewSessionPlace,
    fold: NewSessionFold,
    insets: PaddingValues,
    centeredDock: (@Composable () -> Unit)? = null,
    /** Kept for call-site symmetry with NewSessionStage. */
    below: () -> Int = { 0 },
) {
    val colors = LocalRiffetColors.current
    HomeStageScene(
        fold = fold,
        insets = insets,
        mark = { LiveBrandMark(modifier = Modifier.fillMaxSize(), fg = colors.fg, accent = colors.accent) },
        caption = { MistCaption(place, fold) },
        centeredDock = centeredDock,
    )
}

/** The project (title, ⌄) and 「● server · N 个运行中」 under the mark. */
@Composable
private fun MistCaption(place: NewSessionPlace, fold: NewSessionFold) {
    val metrics = LocalInterfaceStyle.current.metrics
    val typography = LocalRiffetTypography.current
    val anchor = if (LocalTabletPanes.current != null) remember { PickerAnchor() } else null
    Column(
        Modifier.padding(horizontal = metrics.pageInset).blockTouchesWhen { fold.value() > FoldHandover },
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val title = place.title
        if (title != null) {
            NewSessionTitle(
                title, chevron = place.onTitle != null, style = typography.largeTitle, chevronSize = metrics.smallIconSize,
                // A long name steps down to the page title's size, then is cut short.
                minFontSize = typography.pageTitle.fontSize,
                modifier = Modifier
                    .pickerAnchor(anchor)
                    .clip(RoundedCornerShape(metrics.controlRadius))
                    .clickable(enabled = place.onTitle != null, onClickLabel = stringResource(Res.string.session_switch_project),
                        role = Role.Button) { place.onTitle?.invoke(anchor) }
                    .padding(horizontal = metrics.controlInset / 2),
            )
            if (LocalTabletPanes.current == null) {
                Spacer(Modifier.height(NewSessionPlaceGap / 2))
                NewSessionServerSwitch(place, typography.subhead)
            }
        }
    }
}

private fun lerp(from: Float, to: Float, fraction: Float) = from + (to - from) * fraction
