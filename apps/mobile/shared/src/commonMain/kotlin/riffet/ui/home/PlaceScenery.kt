package riffet.ui.home

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.AnimationVector1D
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.animate
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableFloatState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.ui.app.PageBarAction
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.NewSessionPlaceCountText
import riffet.ui.design.NewSessionPlaceNameText
import riffet.ui.design.PlaceBaseStops
import riffet.ui.design.PlaceBranchDy
import riffet.ui.design.PlaceBreath
import riffet.ui.design.PlaceBreathPeriod
import riffet.ui.design.PlaceCountDy
import riffet.ui.design.PlaceCountLabelGap
import riffet.ui.design.PlaceCountLabelRows
import riffet.ui.design.PlaceDot
import riffet.ui.design.PlaceDotAlpha
import riffet.ui.design.PlaceDotGap
import riffet.ui.design.PlaceDotsDy
import riffet.ui.design.PlaceFieldDx
import riffet.ui.design.PlaceFieldDy
import riffet.ui.design.PlaceFoldedFieldDy
import riffet.ui.design.PlaceFoldedMarkDx
import riffet.ui.design.PlaceFoldedMarkSize
import riffet.ui.design.PlaceFoldedMetaGap
import riffet.ui.design.PlaceFoldedNameScale
import riffet.ui.design.PlaceFoldedScale
import riffet.ui.design.PlaceFoldedTop
import riffet.ui.design.PlaceFrameHeight
import riffet.ui.design.PlaceHeroGap
import riffet.ui.design.PlaceHeroHeight
import riffet.ui.design.PlaceMarkDx
import riffet.ui.design.PlaceMarkDy
import riffet.ui.design.PlaceMarkSize
import riffet.ui.design.PlaceMaxMarks
import riffet.ui.design.PlaceNameDy
import riffet.ui.design.PlaceRunningMark
import riffet.ui.design.PlaceRunningMarkGap
import riffet.ui.design.PlaceScale
import riffet.ui.design.PlaceSparkAlpha
import riffet.ui.design.PlaceSparkDot
import riffet.ui.design.PlaceSparkHeight
import riffet.ui.design.PlaceSparkWidth
import riffet.ui.design.PlaceSwipeFling
import riffet.ui.design.PlaceSwipeTurn
import riffet.ui.design.PlaceTextInset
import riffet.ui.design.SkyFrameWidth
import riffet.ui.gesture.SwipeDirection
import riffet.ui.gesture.SwipeDrag
import riffet.ui.gesture.SwipeStart
import riffet.ui.gesture.SwipeSurface
import riffet.ui.gesture.SwipeVerdict
import riffet.ui.gesture.swipeSurface
import riffet.ui.icons.AgentMark
import riffet.ui.icons.Icon
import riffet.ui.icons.LiveBrandMark
import riffet.ui.icons.RiffetIcons
import riffet.ui.design.agentMarkTint
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.PlaceField
import riffet.ui.theme.placeField
import riffet.ui.timeline.StatusDot
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_place_all
import riffet_mobile.shared.generated.resources.session_place_running
import riffet_mobile.shared.generated.resources.session_place_running_count

/*
 * 画面 (docs/design/system/mobile.md §9.13): the selected project as a picture. Its colour field fills the page
 * behind the top half (a vertical gradient into the page colour, soft lights around a bright core with the mark in
 * it), and over it the server, the project's name, its branch, what runs in it and two weeks of new sessions.
 * Sideways swipes on this half turn between the device's 「最近」 projects; past the first or the last the swipe
 * goes on to the tabs and the drawer. The grid in the top bar opens every project.
 *
 * Drawing follows 天空: the field's gradients are recorded once per project set; a swipe frame, a keyboard frame or
 * a breath changes alphas, positions and layer properties only.
 */
internal class PlaceScenery : NewSessionScenery {
    private var overview by mutableStateOf(false)

    /** The name stays in the scene, smaller, while the keyboard is up. */
    override val foldsIntoBar: Boolean get() = false

    override val scenic: Boolean get() = true

    @Composable
    override fun BarAction(place: NewSessionPlace) {
        if (place.deck == null) {
            Spacer(Modifier.width(LocalInterfaceStyle.current.metrics.controlHeight))
            return
        }
        PageBarAction(RiffetIcons.Grid, stringResource(Res.string.session_place_all), { overview = true }, tint = LocalRiffetColors.current.fg2)
    }

    @Composable
    override fun Scene(place: NewSessionPlace, fold: NewSessionFold, insets: PaddingValues) {
        val deck = place.deck
        // Nothing to picture yet (loading, setup, a server without a directory): the page reads as 雾面 does.
        if (deck == null || deck.recent.isEmpty()) {
            MistScenery.Scene(place, fold, insets)
            return
        }
        PlaceScene(place, deck, fold, insets, onOverview = { overview = true })
        if (overview) PlaceOverview(deck, onDismiss = { overview = false })
    }
}

/**
 * The swipe between 「最近」's projects. [offset] follows the finger in px (negative shows the next project); a
 * release past [PlaceSwipeTurn] of the width, or a fling, turns the page, the rest springs back. It takes only the
 * swipes it can turn: at the first or last project the arbiter hands them on to the tabs and the drawer.
 */
@Stable
private class PlacePager(private val scope: CoroutineScope) : SwipeSurface {
    var index by mutableIntStateOf(0)
    var offset by mutableFloatStateOf(0f)
    /** Written while measuring and composing; read on the pointer path. */
    var width = 1f
    var count = 0
    var fling = 0f
    var onLand: (Int) -> Unit = {}
    var settle: AnimationSpec<Float> = spring()
    var moving by mutableStateOf(false)
        private set
    private var job: Job? = null

    override fun decide(start: SwipeStart): SwipeVerdict {
        val next = index + if (start.direction == SwipeDirection.LEFT) 1 else -1
        if (count < 2 || next !in 0 until count) return SwipeVerdict.Pass
        return SwipeVerdict.Take { begin() }
    }

    private fun begin(): SwipeDrag {
        job?.cancel()
        moving = true
        return object : SwipeDrag {
            override fun drag(delta: Float) {
                offset = (offset + delta).coerceIn(if (index < count - 1) -width else 0f, if (index > 0) width else 0f)
            }

            override fun release(velocity: Float) = finish(velocity)

            override fun cancel() = finish(null)
        }
    }

    private fun finish(velocity: Float?) {
        val step = if (velocity == null) 0 else swipeLanding(offset, width, velocity, fling).coerceIn(-1, 1)
        job = scope.launch {
            animate(offset, -step * width, velocity ?: 0f, settle) { value, _ -> offset = value }
            if (step != 0) {
                index += step
                offset = 0f
                onLand(index)
            }
            moving = false
        }
    }
}

/**
 * The steps of [unit] px a drag released at [offset] px (negative: forward) lands on: a step it has started turns
 * once it is past [PlaceSwipeTurn] of it, or on a fling faster than [fling] px/s its way; a fling back keeps it.
 * Shared by the project pages and the Agent dial.
 */
internal fun swipeLanding(offset: Float, unit: Float, velocity: Float, fling: Float): Int {
    if (unit <= 0f) return 0
    val reached = -offset / unit
    val whole = reached.toInt()
    val rest = reached - whole
    if (rest == 0f) return whole
    val forward = if (rest > 0f) 1 else -1
    val flung = when {
        velocity < -fling -> 1
        velocity > fling -> -1
        else -> 0
    }
    return when {
        flung == forward -> whole + forward
        flung == -forward -> whole
        abs(rest) > PlaceSwipeTurn -> whole + forward
        else -> whole
    }
}

@Composable
private fun PlaceScene(place: NewSessionPlace, deck: PlaceDeck, fold: NewSessionFold, insets: PaddingValues, onOverview: () -> Unit) {
    val colors = LocalRiffetColors.current
    val dark = LocalRiffetDarkTheme.current
    val motion = LocalRiffetMotion.current
    val windowHeight = LocalWindowInfo.current.containerSize.height
    // The screen's height, against the design frame's.
    val screenHeight = windowHeight.toFloat()
    val scope = rememberCoroutineScope()
    val pager = remember { PlacePager(scope) }
    val recent = deck.recent
    val selected = recent.indexOfFirst { it.id == deck.selectedId }
    pager.count = recent.size
    pager.settle = motion.settle()
    pager.onLand = { landed -> recent.getOrNull(landed)?.let(deck.onSwipe) }
    // The selection moved some other way (the overview, the drawer): the page follows without a swipe, and its
    // field fades from the old project's to the new one's.
    val fade = remember { Animatable(1f) }
    var fadeFrom by remember { mutableStateOf<PlaceCard?>(null) }
    LaunchedEffect(selected, recent) {
        if (selected < 0 || pager.moving || selected == pager.index) return@LaunchedEffect
        fadeFrom = recent.getOrNull(pager.index)
        pager.index = selected
        fade.snapTo(0f)
        fade.animateTo(1f, motion.effects())
        fadeFrom = null
    }
    val index = pager.index.coerceIn(0, recent.lastIndex)
    val current = recent[index]
    val previous = recent.getOrNull(index - 1)
    val next = recent.getOrNull(index + 1)
    val fields = remember(recent, dark) { recent.associate { it.id to placeField(it.hue, it.vividness, dark) } }
    val sceneHeight = remember { mutableFloatStateOf(0f) }
    val clock = rememberAmbientClock()
    pager.fling = with(LocalDensity.current) { PlaceSwipeFling.dp.toPx() }
    Layout(
        modifier = Modifier.swipeSurface(pager),
        content = {
            PlaceBase(fields, current, previous, next, fadeFrom, pager, fade, colors.bg)
            PlaceLights(fields, current, previous, next, fadeFrom, pager, fade, fold, sceneHeight, screenHeight, insets, clock)
            LiveBrandMark(modifier = Modifier.fillMaxSize(), fg = colors.fg, accent = colors.accent)
            PlaceHero(current, place, deck, fold, onOverview)
            previous?.let { PlaceHero(it, place, deck, fold, onOverview) } ?: Spacer(Modifier)
            next?.let { PlaceHero(it, place, deck, fold, onOverview) } ?: Spacer(Modifier)
            PlaceDots(recent.size, pager)
        },
    ) { measurables, constraints ->
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        sceneHeight.floatValue = height.toFloat()
        pager.width = width.toFloat()
        val full = Constraints.fixed(width, maxOf(windowHeight, height))
        val base = measurables[0].measure(full)
        val lights = measurables[1].measure(full)
        val markSize = PlaceMarkSize.dp.roundToPx()
        val mark = measurables[2].measure(Constraints.fixed(markSize, markSize))
        val inset = PlaceTextInset.dp.roundToPx()
        val block = Constraints(maxWidth = (width - 2 * inset).coerceAtLeast(0))
        val heroes = (3..5).map { measurables[it].measure(block) }
        val dots = measurables[6].measure(Constraints())
        layout(width, height) {
            base.place(0, 0)
            lights.place(0, 0)
            val at = PlaceGeometry(width.toFloat(), height.toFloat(), screenHeight, insets.calculateTopPadding().toPx(), fold.value(), density)
            val markScale = lerp(1f, PlaceFoldedMarkSize / PlaceMarkSize, at.folded)
            mark.placeWithLayer((at.mark.x - markSize / 2f).roundToInt(), (at.mark.y - markSize / 2f).roundToInt()) {
                scaleX = markScale
                scaleY = markScale
            }
            val top = at.heroTop.roundToInt()
            heroes.forEachIndexed { slot, hero ->
                // The current project, then the one before and the one after, a page width to either side.
                val side = when (slot) { 1 -> -1; 2 -> 1; else -> 0 }
                hero.placeWithLayer(inset, top) {
                    val x = pager.offset + side * pager.width
                    translationX = x
                    alpha = (1f - abs(x) / pager.width).coerceIn(0f, 1f)
                }
            }
            dots.placeWithLayer((width - dots.width) / 2, (at.restTop + PlaceDotsDy.dp.toPx()).roundToInt()) {
                alpha = (1f - fold.value() / FoldHandover).coerceIn(0f, 1f)
            }
        }
    }
}

/**
 * Where 画面's parts sit for a scene [height] (to the dial's top), the [screen]'s height, the top bar's bottom edge [bar]
 * and the keyboard's [folded].
 */
private class PlaceGeometry(width: Float, height: Float, screen: Float, bar: Float, val folded: Float, density: Float) {
    private val unitX = width / SkyFrameWidth
    /**
     * The hero block's top at rest: [PlaceHeroGap] under the bar on the design frame's screen; a taller screen gives
     * half its extra height to this gap and leaves the other half above the dial, a shorter one takes from both. The
     * block never runs into the bar or the dial.
     */
    val restTop = (bar + (PlaceHeroGap + (screen / density - PlaceFrameHeight) / 2f) * density)
        .coerceAtMost(height - PlaceHeroHeight * density).coerceAtLeast(bar)
    private val foldedTop = bar + PlaceFoldedTop * density
    val heroTop = lerp(restTop, foldedTop, folded)
    val field = Offset(PlaceFieldDx * unitX, lerp(restTop + PlaceFieldDy * density, bar + PlaceFoldedFieldDy * density, folded))
    val scale = lerp(PlaceScale, PlaceFoldedScale, folded)
    val mark = Offset(lerp(PlaceMarkDx, PlaceFoldedMarkDx, folded) * unitX, lerp(restTop + PlaceMarkDy * density, bar + PlaceFoldedFieldDy * density, folded))
}

/** The field's gradient: the project's two stops, then the page colour; neighbours and the old project fade over it. */
@Composable
private fun PlaceBase(
    fields: Map<String, PlaceField>,
    current: PlaceCard, previous: PlaceCard?, next: PlaceCard?, from: PlaceCard?,
    pager: PlacePager, fade: Animatable<Float, AnimationVector1D>, page: Color,
) {
    Spacer(
        Modifier.drawWithCache {
            fun brush(card: PlaceCard?): Brush? {
                val field = card?.let { fields[it.id] } ?: return null
                return Brush.verticalGradient(
                    PlaceBaseStops[0] to field.base[0], PlaceBaseStops[1] to field.base[1], PlaceBaseStops[2] to page,
                    endY = size.height,
                )
            }
            val now = brush(current)
            val before = brush(previous)
            val after = brush(next)
            val old = brush(from)
            onDrawBehind {
                if (now != null) drawRect(now)
                if (old != null) drawRect(old, alpha = 1f - fade.value)
                val p = pager.offset / pager.width
                if (p > 0f && before != null) drawRect(before, alpha = p.coerceAtMost(1f))
                if (p < 0f && after != null) drawRect(after, alpha = (-p).coerceAtMost(1f))
            }
        },
    )
}

/**
 * The field's lights around its centre. They breathe a little on [clock] through this node's layer, so a breath
 * redraws nothing; a swipe or a keyboard frame redraws the recorded lights at new alphas and places.
 */
@Composable
private fun PlaceLights(
    fields: Map<String, PlaceField>,
    current: PlaceCard, previous: PlaceCard?, next: PlaceCard?, from: PlaceCard?,
    pager: PlacePager, fade: Animatable<Float, AnimationVector1D>, fold: NewSessionFold, sceneHeight: MutableFloatState,
    screenHeight: Float, insets: PaddingValues, clock: AmbientClock,
) {
    Spacer(
        Modifier
            .graphicsLayer {
                val breath = 0.5 - 0.5 * cos(2 * PI * clock.seconds() / PlaceBreathPeriod)
                alpha = (1f - PlaceBreath * breath).toFloat()
                compositingStrategy = CompositingStrategy.ModulateAlpha
            }
            .drawWithCache {
                val d = density
                fun lights(card: PlaceCard?) = card?.let { fields[it.id] }?.let { field ->
                    field.lights.map { light -> SoftLight(light.color.copy(alpha = light.recipe.opacity), light.recipe.size, light.recipe.blur, d) to light.recipe }
                }
                val now = lights(current)
                val before = lights(previous)
                val after = lights(next)
                val old = lights(from)
                // Laid over the gradient, not added to it: the design's lights screen only among themselves, then cover
                // the base as one group, and screening each onto the dark base came out too bright.
                val blend = BlendMode.SrcOver
                val bar = insets.calculateTopPadding().toPx()
                onDrawBehind {
                    val at = PlaceGeometry(size.width, sceneHeight.floatValue, screenHeight, bar, fold.value(), d)
                    fun draw(set: List<Pair<SoftLight, riffet.ui.design.PlaceGlowRecipe>>?, alpha: Float) {
                        if (set == null || alpha <= 0.01f) return
                        for ((light, recipe) in set) {
                            val center = at.field + Offset(recipe.dx * at.scale * d, recipe.dy * at.scale * d)
                            light.draw(this, center, at.scale, at.scale, blend, alpha.coerceAtMost(1f))
                        }
                    }
                    val p = pager.offset / pager.width
                    val turning = abs(p)
                    val mixIn = if (old != null) fade.value else 1f
                    draw(old, 1f - mixIn)
                    draw(now, mixIn * (1f - turning))
                    draw(if (p > 0f) before else after, turning)
                }
            },
    )
}

/** One project's words over its field; with the keyboard up the name shrinks, the rest gives way to one line. */
@Composable
private fun PlaceHero(card: PlaceCard, place: NewSessionPlace, deck: PlaceDeck, fold: NewSessionFold, onOverview: () -> Unit) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val meta = typography.caption
    val branch = card.project.worktree?.branch ?: deck.branches[card.id]
    val where = branch ?: tildePath(card.project.cwd)
    val server = card.server ?: place.server
    // A project sharing its name with another says which one it is next to the server, as the overview's cards do.
    val second = card.second
    val serverLine = when {
        second == null -> server
        server == null || second.startsWith(server) -> second
        else -> "$server · $second"
    }
    Layout(
        content = {
            // 「● 服务器」
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                StatusDot(if (place.online) colors.success else colors.fg4)
                Text(serverLine.orEmpty(), style = meta, color = colors.fg2, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            NewSessionTitle(
                card.name, chevron = false, style = NewSessionPlaceNameText.copy(fontWeight = EmphasisWeight),
                chevronSize = metrics.smallIconSize, minFontSize = typography.largeTitle.fontSize,
                modifier = Modifier.clip(RoundedCornerShape(metrics.controlRadius))
                    .clickable(onClickLabel = stringResource(Res.string.session_place_all), role = Role.Button, onClick = onOverview),
            )
            PlaceWhere(where, branch != null, meta)
            PlaceCount(card)
            // Folded: 「⑂ 分支 · 服务器 · N 在跑」 under the smaller name.
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3)) {
                PlaceWhere(where, branch != null, meta)
                listOfNotNull(server, if (card.running > 0) stringResource(Res.string.session_place_running_count, card.running) else null).forEach {
                    Text("·", style = meta, color = colors.fg4)
                    Text(it, style = meta, color = colors.fg3, maxLines = 1)
                }
            }
        },
    ) { measurables, constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val parts = measurables.map { it.measure(loose) }
        val (serverRow, name, whereRow, count, folded) = parts
        layout(constraints.maxWidth, PlaceHeroHeight.dp.roundToPx()) {
            val f = fold.value()
            val leaving = (1f - f / FoldHandover).coerceIn(0f, 1f)
            val coming = ((f - FoldHandover) / (1f - FoldHandover)).coerceIn(0f, 1f)
            val nameScale = lerp(1f, PlaceFoldedNameScale, f)
            serverRow.placeWithLayer(0, 0) { alpha = leaving }
            val nameY = lerp(PlaceNameDy.dp.toPx(), 0f, f)
            name.placeWithLayer(0, nameY.roundToInt()) {
                transformOrigin = TransformOrigin(0f, 0f)
                scaleX = nameScale
                scaleY = nameScale
            }
            whereRow.placeWithLayer(0, PlaceBranchDy.dp.roundToPx()) { alpha = leaving }
            count.placeWithLayer(0, PlaceCountDy.dp.roundToPx()) { alpha = leaving }
            folded.placeWithLayer(0, (name.height * PlaceFoldedNameScale + PlaceFoldedMetaGap.dp.toPx()).roundToInt()) { alpha = coming }
        }
    }
}

/** 「⑂ main」, or the directory where the branch is not known. */
@Composable
private fun PlaceWhere(text: String, branch: Boolean, style: androidx.compose.ui.text.TextStyle) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3)) {
        if (branch) Icon(RiffetIcons.Branch, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(metrics.smallIconSize * 0.8f))
        Text(text, style = style.copy(fontFamily = FontFamily.Monospace), color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** The thin count of running sessions, their agents' marks, and the two weeks of new sessions at the far end. */
@Composable
private fun PlaceCount(card: PlaceCard) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Row(verticalAlignment = Alignment.Bottom) {
        Text(card.running.toString(), style = NewSessionPlaceCountText, color = if (card.running > 0) colors.fg else colors.fg3, maxLines = 1)
        Column(Modifier.padding(start = PlaceCountLabelGap.dp, bottom = 2.dp), verticalArrangement = Arrangement.spacedBy(PlaceCountLabelRows.dp)) {
            Text(stringResource(Res.string.session_place_running), style = typography.caption, color = colors.fg2, maxLines = 1)
            Row(horizontalArrangement = Arrangement.spacedBy(PlaceRunningMarkGap.dp)) {
                card.marks.take(PlaceMaxMarks.toInt()).forEach { mark ->
                    AgentMark(mark, size = PlaceRunningMark.dp, tint = colors.agentMarkTint(mark) ?: colors.fg)
                }
            }
        }
        Spacer(Modifier.weight(1f))
        PlaceSpark(card.daily)
    }
}

/** Two weeks of new sessions as a very faint area, smoothed, with today's point. */
@Composable
private fun PlaceSpark(daily: IntArray) {
    val colors = LocalRiffetColors.current
    val dark = LocalRiffetDarkTheme.current
    Spacer(
        Modifier.size(PlaceSparkWidth.dp, PlaceSparkHeight.dp).drawWithCache {
            val top = (daily.maxOrNull() ?: 0).coerceAtLeast(1).toFloat()
            val w = size.width
            val h = size.height
            val pad = PlaceSparkDot.dp.toPx()
            val points = daily.mapIndexed { i, n -> Offset(i / (daily.size - 1f) * w, h - pad - n / top * (h - 2 * pad)) }
            val area = Path().apply {
                moveTo(0f, h)
                lineTo(points[0].x, points[0].y)
                for (i in 1 until points.size) {
                    val a = points[i - 1]
                    val b = points[i]
                    val mid = (a.x + b.x) / 2f
                    cubicTo(mid, a.y, mid, b.y, b.x, b.y)
                }
                lineTo(w, h)
                close()
            }
            val fill = Brush.verticalGradient(0f to colors.accent.copy(alpha = PlaceSparkAlpha[if (dark) 1 else 0]), 1f to colors.accent.copy(alpha = 0f))
            val last = points.last()
            onDrawBehind {
                drawPath(area, fill)
                drawCircle(colors.accent, radius = pad, center = last)
            }
        },
    )
}

/** One dot per 「最近」 project; the current one stands out, and the next takes over as a swipe passes half way. */
@Composable
private fun PlaceDots(count: Int, pager: PlacePager) {
    val colors = LocalRiffetColors.current
    Row(horizontalArrangement = Arrangement.spacedBy(PlaceDotGap.dp)) {
        repeat(count) { i ->
            Spacer(
                Modifier.size(PlaceDot.dp).graphicsLayer {
                    val shown = pager.index - (pager.offset / pager.width).roundToInt()
                    alpha = if (i == shown) PlaceDotAlpha[0] else PlaceDotAlpha[1]
                }.drawWithCache { onDrawBehind { drawCircle(colors.fg) } },
            )
        }
    }
}
