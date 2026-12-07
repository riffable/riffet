package riffet.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridScope
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.PlaceCardColumns
import riffet.ui.design.PlaceCardGap
import riffet.ui.design.PlaceCardHeight
import riffet.ui.design.PlaceCardRadius
import riffet.ui.design.PlaceCardRing
import riffet.ui.design.PlaceCardRingGap
import riffet.ui.design.RiffetSearchField
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SectionLabel
import riffet.ui.pickers.SheetInset
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.placeMiniLights
import riffet.ui.timeline.Spinner
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_clear_search
import riffet_mobile.shared.generated.resources.session_place_running_count
import riffet_mobile.shared.generated.resources.session_projects
import riffet_mobile.shared.generated.resources.session_projects_recent
import riffet_mobile.shared.generated.resources.session_search_projects

/**
 * 画面's overview (mobile.md §9.13): every project as a small card of its own field, 「最近」 first, then each
 * server's, with search. A pick selects the project and puts it at the front of 「最近」.
 */
@Composable
internal fun PlaceOverview(deck: PlaceDeck, onDismiss: () -> Unit) {
    PickerOverlay(title = stringResource(Res.string.session_projects), onDismiss = onDismiss, fullHeight = true) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        var query by remember { mutableStateOf("") }
        val needle = query.trim()
        val every = remember(deck) { (deck.recent + deck.groups.flatMap { it.cards }).distinctBy { it.id } }
        val matches = remember(every, needle) { if (needle.isEmpty()) emptyList() else every.filter { it.name.contains(needle, ignoreCase = true) } }
        val now = remember { platformNowMillis() }
        val recentLabel = stringResource(Res.string.session_projects_recent)
        fun pick(card: PlaceCard) {
            deck.onPick(card)
            host?.dismiss?.invoke()
        }
        RiffetSearchField(
            query = query,
            onQueryChange = { query = it },
            placeholder = stringResource(Res.string.session_search_projects),
            clearDescription = stringResource(Res.string.session_clear_search),
            modifier = Modifier.padding(start = SheetInset, end = SheetInset, bottom = metrics.controlInset / 2).height(metrics.buttonHeight),
        )
        val cards: LazyGridScope.(String, List<PlaceCard>) -> Unit = { section, shown ->
            items(shown.size, key = { "$section:${shown[it].id}" }) { i ->
                PlaceMiniCard(shown[i], selected = shown[i].id == deck.selectedId, now = now, onClick = { pick(shown[i]) })
            }
        }
        val inset = SheetInset
        // A caption spans the row and keeps the sheet's own inset, as in every other sheet.
        val label: LazyGridScope.(String, String) -> Unit = { key, text ->
            item(key = key, span = { GridItemSpan(maxLineSpan) }) {
                Box(Modifier.layout { measurable, constraints ->
                    val out = inset.roundToPx()
                    val wide = constraints.maxWidth + 2 * out
                    val placeable = measurable.measure(constraints.copy(minWidth = wide, maxWidth = wide))
                    layout(constraints.maxWidth, placeable.height) { placeable.place(-out, 0) }
                }) { SectionLabel(text, strong = true) }
            }
        }
        LazyVerticalGrid(
            columns = GridCells.Fixed(PlaceCardColumns.toInt()),
            modifier = Modifier.fillMaxWidth().weight(1f),
            contentPadding = PaddingValues(start = SheetInset, end = SheetInset, bottom = metrics.controlInset),
            horizontalArrangement = Arrangement.spacedBy(PlaceCardGap.dp),
            verticalArrangement = Arrangement.spacedBy(PlaceCardGap.dp),
        ) {
            if (needle.isNotEmpty()) cards("match", matches)
            else {
                label("recent", recentLabel)
                cards("recent", deck.recent)
                val recentIds = deck.recent.mapTo(HashSet()) { it.id }
                deck.groups.forEachIndexed { index, group ->
                    val rest = group.cards.filter { it.id !in recentIds }
                    if (rest.isEmpty()) return@forEachIndexed
                    group.title?.let { label("group-$index", it) }
                    cards("group-$index", rest)
                }
            }
        }
    }
}

/** A project's card: its field in small, the name on up to two lines, then what runs in it or when it last moved. */
@Composable
private fun PlaceMiniCard(card: PlaceCard, selected: Boolean, now: Long, onClick: () -> Unit) {
    val colors = LocalRiffetColors.current
    val dark = LocalRiffetDarkTheme.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val lights = remember(card.hue, card.vividness, dark) { placeMiniLights(card.hue, card.vividness, dark) }
    val shape = RoundedCornerShape(PlaceCardRadius.dp)
    Box(
        Modifier
            .fillMaxWidth()
            .height(PlaceCardHeight.dp)
            // The selected card's ring stands off it by the page colour, outside its edge.
            .drawBehind {
                if (!selected) return@drawBehind
                val ring = PlaceCardRing.dp.toPx()
                val out = PlaceCardRingGap.dp.toPx() + ring / 2f
                val radius = PlaceCardRadius.dp.toPx() + out
                drawRoundRect(colors.accent, Offset(-out, -out), Size(size.width + 2 * out, size.height + 2 * out), CornerRadius(radius), style = Stroke(ring))
            }
            .clip(shape)
            .background(colors.bgElevated)
            .drawWithCache {
                val blend = if (dark) BlendMode.Screen else BlendMode.SrcOver
                val drawn = lights.map { light ->
                    val r = light.recipe
                    SoftLight(light.color.copy(alpha = r.opacity), r.size * size.width / density, r.blur, density) to
                        Offset(r.dx * size.width, r.dy * size.height)
                }
                val hairline = metrics.hairlineWidth.toPx()
                onDrawBehind {
                    drawn.forEach { (light, at) -> light.draw(this, at, 1f, 1f, blend) }
                    if (!selected) drawRoundRect(colors.lineSoft, Offset(hairline / 2, hairline / 2),
                        Size(size.width - hairline, size.height - hairline), CornerRadius(PlaceCardRadius.dp.toPx()), style = Stroke(hairline))
                }
            }
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.BottomStart,
    ) {
        Column(Modifier.padding(start = metrics.controlInset, end = metrics.controlInset * 5 / 6, bottom = metrics.controlInset)) {
            Text(card.name, style = typography.label, fontWeight = EmphasisWeight, color = colors.fg, maxLines = 2, overflow = TextOverflow.Ellipsis)
            // A name another project shares says which one this is, on a line of its own.
            card.second?.let { Text(it, style = typography.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3)) {
                if (card.running > 0) {
                    Spinner(size = metrics.smallIconSize * 0.6f)
                    Text(stringResource(Res.string.session_place_running_count, card.running), style = typography.caption, color = colors.accent, maxLines = 1)
                } else card.latestAt?.let {
                    Text(relativeTimeLabel(it, now), style = typography.caption, color = colors.fg3, maxLines = 1)
                }
            }
        }
    }
}
