package riffet.ui.design

import androidx.compose.foundation.border
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import riffet.theme.RiffetColors
import riffet.ui.theme.LocalRiffetMotion

private val HEX_COLOR_ALPHA_PATTERN = Regex("^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$")

/**
 * The app's surface layers, derived from the palette in scope so every theme gets them without a
 * new colour role:
 *
 *  - [page]: a plain page (the 任务 list, a transcript), the palette's own `bg`;
 *  - [groupedPage]: the page under grouped cards (设置, the drawer, side panes): in a light theme a step toward the
 *    ink ([SurfaceRecipe.groupedPageMix]) so a white card reads on it; in a dark one the page itself;
 *  - [card]: a card on [page]; [groupedCard] and [groupedHairline] are the card and its lines on [groupedPage]
 *    ([GroupedSurfaces] swaps them in);
 *  - [floating]: chrome that floats over content (the composer, menus, sheets' rows);
 *  - [press]: the highlight a pressed surface shows ([RiffetPressIndication]).
 *
 * Grouped cards use tonal separation and dividers; only floating controls receive shadows.
 */
@Immutable
data class RiffetSurfaces(
    val page: Color,
    val groupedPage: Color,
    val groupedCard: Color,
    val groupedHairline: Color,
    val card: Color,
    val floating: Color,
    val press: Color,
    val selected: Color,
    /** A selected or highlighted list row: a neutral step of ink. Rows are large, so a tint would turn a whole column blue. */
    val rowSelected: Color,
    val selectedContent: Color,
    val disabledContent: Color,
    val focus: Color,
    val hairline: Color,
    /** The ink shadows are cast in: the palette's own text tone in light, so a warm theme casts warm. */
    val shadow: Color,
    /** The hairline round a floating surface ([floatingShadow]): a step of ink in light, of white in dark. */
    val floatingEdge: Color,
    val dark: Boolean,
    val input: Color,
    val navigation: Color,
    val scrim: Color,
    val primaryAction: Color,
    val primaryActionContent: Color,
    val secondaryAction: Color,
    val secondaryActionContent: Color,
    val switchThumb: Color,

)

internal fun riffetSurfaces(colors: RiffetColors, dark: Boolean, recipe: SurfaceRecipe = SurfaceRecipe(), overrides: Map<String, String> = emptyMap()): RiffetSurfaces {
    fun color(role: String, default: Color) = overrides[role]?.let(::designColor) ?: default
    val page = color("page", colors.bg)
    val stepped = recipe.card == CardPresentation.STEPPED && !dark
    val card = color("card", when (recipe.card) {
        CardPresentation.TONAL -> lerp(page, colors.fg, if (dark) 0.07f else 0.035f)
        CardPresentation.ELEVATED -> colors.bgElevated
        CardPresentation.STEPPED -> if (dark) colors.bgElevated else lerp(page, colors.fg, 0.035f)
    })
    val groupedPage = color("groupedPage", if (dark) page else lerp(page, colors.fg, recipe.groupedPageMix))
    val groupedCard = if (stepped && "card" !in overrides) colors.bgElevated else card
    // Menus, dialogs and the composer sit on the raised paper, or on the card tone where cards are raised:
    // an accent cast read as a blue wash.
    val floating = color("floating", if (stepped) colors.bgElevated else card)
    val ground = if (stepped) floating else card
    // The neutral fill has to read on the page and on a card alike, so it is a step of ink, not the palette's faint hover tone.
    val selected = color("selected", lerp(ground, colors.accent, if (dark) 0.22f else recipe.selectionLightMix))
    fun lines(over: Color) = if (recipe.softLines) colors.lineSoft.compositeOver(over) else colors.line
    return RiffetSurfaces(
        page = page,
        groupedPage = groupedPage,
        groupedCard = groupedCard,
        groupedHairline = color("hairline", lines(groupedCard)),
        card = card,
        floating = floating,
        press = color("press", colors.fg.copy(alpha = recipe.pressAlpha)),
        selected = selected,
        rowSelected = color("rowSelected", lerp(ground, colors.fg, if (dark) 0.16f else 0.08f)),
        selectedContent = color("selectedContent", colors.fg),
        disabledContent = color("disabledContent", colors.fg.copy(alpha = 0.38f)),
        focus = color("focus", colors.accent),
        hairline = color("hairline", lines(card)),
        shadow = color("shadow", if (dark) Color.Black else colors.fg),
        floatingEdge = if (dark) Color.White.copy(alpha = 0.08f) else colors.fg.copy(alpha = 0.06f),
        dark = dark,
        // Neutral fills are a step of ink over whatever they sit on: the palette's muted tone is the card's own in a dark
        // theme, where a field or a quiet button drawn in it has no edge at all.
        input = color("input", if (recipe.transparentInput) Color.Transparent
            else if (recipe.neutralFills) colors.fg.copy(alpha = if (dark) 0.1f else 0.05f)
            else colors.bgMuted.copy(alpha = if (dark) 0.8f else 0.5f)),
        navigation = color("navigation", floating.copy(alpha = recipe.navigationAlpha)),
        scrim = color("scrim", Color.Black.copy(alpha = if (dark) (recipe.scrimAlpha * 1.8f).coerceAtMost(0.6f) else recipe.scrimAlpha)),
        // The theme's colour one step deeper (riffet-style.md §4): the solid fill of every primary action and switch.
        primaryAction = color("primaryAction", colors.primary),
        primaryActionContent = color("primaryActionContent", colors.primaryFg),
        secondaryAction = color("secondaryAction", if (recipe.tonalSecondary) selected
            else if (recipe.neutralFills) colors.fg.copy(alpha = if (dark) 0.12f else 0.07f) else colors.bgMuted),
        secondaryActionContent = color("secondaryActionContent", colors.fg),
        switchThumb = color("switchThumb", if (recipe.accentThumb) colors.accentFg else Color.White),
    )
}

/** Strict hex parsing, also for cached documents received before their server was upgraded. */
private fun designColor(raw: String): Color? {
    if (!HEX_COLOR_ALPHA_PATTERN.matches(raw)) return null
    val value = raw.substring(1).toLongOrNull(16) ?: return null
    val rgb = if (raw.length == 9) value shr 8 else value
    return Color(((rgb shr 16) and 255).toFloat() / 255f, ((rgb shr 8) and 255).toFloat() / 255f,
        (rgb and 255).toFloat() / 255f, if (raw.length == 9) (value and 255).toFloat() / 255f else 1f)
}

val LocalRiffetSurfaces = staticCompositionLocalOf { riffetSurfaces(riffet.theme.RiffetDefaultTheme.light, false) }

internal val surfaces: RiffetSurfaces
    @Composable @ReadOnlyComposable get() = LocalRiffetSurfaces.current

/**
 * A grouped page's scope (设置, the drawer, side panes): the page becomes [RiffetSurfaces.groupedPage] and its cards
 * [RiffetSurfaces.groupedCard], so [pageColor][riffet.ui.page.pageColor], [Group] and [Notice] pick them up unchanged.
 */
@Composable
internal fun GroupedSurfaces(
    page: Color = surfaces.groupedPage,
    card: Color = surfaces.groupedCard,
    content: @Composable () -> Unit,
) {
    val s = surfaces
    val colors = riffet.ui.theme.LocalRiffetColors.current
    androidx.compose.runtime.CompositionLocalProvider(
        LocalRiffetSurfaces provides s.copy(page = page, card = card, groupedPage = page, groupedCard = card, hairline = s.groupedHairline),
        riffet.ui.theme.LocalRiffetColors provides colors.copy(bg = page, bgElevated = card),
        content = content,
    )
}

/** Grouped surfaces use tone and separators, not a decorative card rim. */
@Composable
internal fun Modifier.cardEdge(shape: Shape): Modifier = this

/**
 * Floating chrome uses one wide soft shadow cast downward. [outlined] adds a single crisp hairline
 * edge under solid/frosted surfaces; refractive glass/liquid surfaces already render an optical
 * rim via Haze (`materialIsRefractive`), so adding another border would double-stroke the edge.
 * Put it before the surface's clip and fill. No Material elevation under it: that drew a grey rim
 * round the edge. [lifted] deepens the shadow, e.g. while the composer has focus.
 */
@Composable
internal fun Modifier.floatingShadow(shape: Shape, lifted: Boolean = false, outlined: Boolean = true): Modifier {
    val s = surfaces
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val drawEdge = outlined && !materialIsRefractive
    return dropShadow(shape, Shadow(
        radius = if (lifted) metrics.floatingShadowLiftedRadius else metrics.floatingShadowRadius,
        color = s.shadow,
        spread = metrics.floatingShadowSpread,
        offset = DpOffset(0.dp, metrics.floatingShadowOffset),
        alpha = if (s.dark) motion.floatingShadowDarkOpacity else motion.floatingShadowOpacity,
    )).then(if (drawEdge) Modifier.border(metrics.hairlineWidth / 2, s.floatingEdge, shape) else Modifier)
}
