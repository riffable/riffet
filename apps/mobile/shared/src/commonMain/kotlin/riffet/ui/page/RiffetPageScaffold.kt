package riffet.ui.page

import riffet.ui.design.LocalRiffetSurfaces

import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.draw.clipToBounds
import kotlin.math.roundToInt
import riffet.ui.design.LocalInterfaceStyle
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.isSpecified
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import riffet.ui.design.MaterialCapture
import riffet.ui.design.MaterialRole
import riffet.ui.focus.blurOnTap
import riffet.ui.design.RiffetMaterialBackdrop
import riffet.ui.design.RiffetMaterialContent
import riffet.ui.design.RiffetMaterialRecordedContent
import riffet.ui.design.RiffetMaterialWindow
import riffet.ui.design.rememberMaterialCapture
import riffet.ui.design.riffetMaterialSource
import riffet.ui.theme.appearancePageBackground

internal val LocalPageChromeInsets = staticCompositionLocalOf { PaddingValues() }

/**
 * A page's chrome insets: one instance for the page's lifetime, whose values are state. They are
 * written while the chrome is measured and read where they are used, so a reader in the layout phase
 * (a list's content padding, `Modifier.padding`) is measured again when the composer grows or the
 * keyboard moves it, and nothing recomposes. A fresh `PaddingValues` per height recomposed the whole
 * body, every transcript row with it, on each frame of that motion.
 */
@Stable
private class ChromeInsets : PaddingValues {
    var value by mutableStateOf(PaddingValues())
    override fun calculateLeftPadding(layoutDirection: LayoutDirection) = value.calculateLeftPadding(layoutDirection)
    override fun calculateTopPadding() = value.calculateTopPadding()
    override fun calculateRightPadding(layoutDirection: LayoutDirection) = value.calculateRightPadding(layoutDirection)
    override fun calculateBottomPadding() = value.calculateBottomPadding()
}

/**
 * These insets and a fixed margin, added when the values are read. Summing them while composing
 * would tie the caller's composition to every change of the insets.
 */
internal fun PaddingValues.plus(start: Dp = 0.dp, top: Dp = 0.dp, end: Dp = 0.dp, bottom: Dp = 0.dp): PaddingValues =
    AddedPadding(this, start, top, end, bottom)

private data class AddedPadding(val base: PaddingValues, val start: Dp, val top: Dp, val end: Dp, val bottom: Dp) : PaddingValues {
    override fun calculateLeftPadding(layoutDirection: LayoutDirection) =
        base.calculateLeftPadding(layoutDirection) + if (layoutDirection == LayoutDirection.Ltr) start else end
    override fun calculateTopPadding() = base.calculateTopPadding() + top
    override fun calculateRightPadding(layoutDirection: LayoutDirection) =
        base.calculateRightPadding(layoutDirection) + if (layoutDirection == LayoutDirection.Ltr) end else start
    override fun calculateBottomPadding() = base.calculateBottomPadding() + bottom
}

/** Fixed chrome and its recorded body are siblings: chrome never records itself. */
@Composable
internal fun RiffetPageScaffold(
    modifier: Modifier = Modifier,
    extendSystemBars: Boolean = true,
    floatingBottomBar: Boolean = false,
    splitConversation: Boolean = false,
    /** Hold the body back during the page's slide (see [PageBody]). Off for a body that defers its own parts. */
    deferBody: Boolean = true,
    /**
     * The top bar is the page's own colour and covers what scrolls under it, with no material: a
     * flat overview root (mobile.md §1.1) reads as one sheet, not glass over a list.
     */
    solidTopBar: Boolean = false,
    /**
     * The top bar's fill in place of the page colour, under its material or as the solid bar (the 团队 tab's member
     * colour, mobile.md §1.1). Read while composing the scaffold only.
     */
    topBarTint: (() -> Color)? = null,
    /** A colour at the page's top edge that fades out downwards, behind the body; read while drawing. */
    glow: (() -> Color)? = null,
    topBar: @Composable () -> Unit,
    bottomBar: (@Composable () -> Unit)? = null,
    /** Floating controls above the body. Outside the recorded body, their material samples it as chrome does. */
    overlay: (@Composable BoxScope.(PaddingValues) -> Unit)? = null,
    /** What the body's scrolls are reported to: the tab shell's, unless the page keeps its own. */
    scrollAway: ScrollAway? = LocalScrollAway.current,
    /** The bottom bar leaves with [scrollAway] (a conversation's composer); the body keeps its room either way. */
    bottomBarScrollsAway: Boolean = false,
    content: @Composable (PaddingValues) -> Unit,
) {
    val density = LocalDensity.current
    val hinge = LocalAdaptiveWorkbenchLayout.current?.tabletop?.bounds.takeIf { splitConversation }
    val metrics = LocalInterfaceStyle.current.metrics
    val bars = if (extendSystemBars) systemBarsPadding() else PaddingValues()
    val coverBars = if (extendSystemBars) {
        val raw = systemBarsPadding(includeDisplayCutout = false)
        if (hinge == null) raw
        // In tabletop split mode, the reading pane ends at `readingHeight` above the hinge/dock,
        // so it extends under the status/side bars only and must not overhang downward by navBar.
        else PaddingValues.Absolute(
            left = raw.calculateLeftPadding(LayoutDirection.Ltr),
            top = raw.calculateTopPadding(),
            right = raw.calculateRightPadding(LayoutDirection.Ltr),
            bottom = 0.dp,
        )
    } else null
    val topInset = if (extendSystemBars) WindowInsets.statusBars.getTop(density) else 0
    val bottomInset = if (extendSystemBars) WindowInsets.navigationBars.getBottom(density) else 0
    val ime = WindowInsets.ime
    // Placement never depends on the material: SOLID only swaps the blur for a plain fill.
    // Material backdrops live inside isolated leaf boxes inside each subcomposed bar so toggling
    // Tempo's LIVE_MATERIAL capability never invalidates RiffetPageScaffold's SubcomposeLayout.
    val barColor = topBarTint?.invoke() ?: pageColor()
    val bottomColor = pageColor()
    val topBarTopPadding = bars.calculateTopPadding()
    val bottomBarBottomPadding = bars.calculateBottomPadding()
    val capture = rememberMaterialCapture()
    val insets = remember { ChromeInsets() }
    val edgeRow = pageColor()
    val hasWallpaper = riffet.ui.theme.LocalAppearanceResources.current?.background != null
    // A tabletop dock stands under the hinge, clear of the reading half: it stays.
    val leaving = if (bottomBarScrollsAway && scrollAway != null) Modifier.scrollsAway(scrollAway, enabled = hinge == null) else Modifier
    SubcomposeLayout(modifier.fillMaxSize()) { constraints ->
        val chromeConstraints = constraints.copy(minWidth = constraints.maxWidth, minHeight = 0)
        val upperLimit = hinge?.top?.roundToInt()?.coerceIn(0, constraints.maxHeight) ?: constraints.maxHeight
        val dockSpace = (constraints.maxHeight - (hinge?.bottom?.roundToInt() ?: 0)).coerceAtLeast(0)
        val tightDock = hinge != null && dockSpace.toDp() < metrics.composerMinHeight + metrics.barHeight * 2
        val keyboardInDock = hinge != null && ime.getBottom(this) > bottomInset
        val top = subcompose("top") {
            Box(Modifier.fillMaxWidth().extendChromeInset(topInset, above = true)) {
                if (solidTopBar) Box(Modifier.matchParentSize().background(barColor))
                else RiffetMaterialBackdrop(MaterialRole.TOP_BAR, RectangleShape, barColor, Modifier.matchParentSize())
                Column(Modifier.fillMaxWidth().padding(top = topBarTopPadding)) {
                    RiffetMaterialContent(content = topBar)
                }
            }
        }.single().measure(chromeConstraints)
        val bottom = subcompose("bottom") {
            if (bottomBar != null) {
                Box(Modifier.fillMaxWidth().then(leaving).snackbarBottomBar().then(if (keyboardInDock) Modifier else Modifier.extendChromeInset(bottomInset, above = false))) {
                    if (!keyboardInDock && !floatingBottomBar) {
                        RiffetMaterialBackdrop(MaterialRole.BOTTOM_BAR, RectangleShape, bottomColor, Modifier.matchParentSize())
                    }
                    Column(Modifier.fillMaxWidth().then(if (keyboardInDock) Modifier else Modifier.padding(bottom = bottomBarBottomPadding))) {
                        // A floating island owns its material pass; continuous chrome already owns it.
                        // Branch on placement, so switching material never remounts the input subtree.
                        CompositionLocalProvider(LocalTightTabletopDock provides tightDock) {
                            TabletopInputModal {
                                if (floatingBottomBar) RiffetMaterialWindow(bottomBar)
                                else RiffetMaterialContent(content = bottomBar)
                            }
                        }
                    }
                }
            } else Box(Modifier)
        }.single().measure(chromeConstraints.copy(maxHeight = if (tightDock) constraints.maxHeight else dockSpace))
        val dockTop = constraints.maxHeight - bottom.height
        val readingHeight = if (hinge == null) upperLimit else minOf(upperLimit, dockTop)
        // Before the body is measured: its layout reads the new values in this same pass.
        insets.value = PaddingValues(
            start = bars.calculateLeftPadding(layoutDirection), end = bars.calculateRightPadding(layoutDirection),
            top = top.height.toDp() + bars.calculateTopPadding(),
            bottom = if (hinge == null) bottom.height.toDp() + bars.calculateBottomPadding() else 0.dp,
        )
        val body = subcompose("body") {
            TraceLifecycle("page-body")
            PageScaffoldBody(
                hingeClip = hinge != null,
                extendSystemBars = extendSystemBars,
                coverBars = coverBars,
                edgeRow = edgeRow,
                capture = capture,
                glow = glow,
                scrollAway = scrollAway,
                insets = insets,
                deferBody = deferBody,
                content = content,
            )
        }.single().measure(Constraints.fixed(constraints.maxWidth, readingHeight))
        val floating = overlay?.let { slot ->
            subcompose("overlay") {
                // The body's frame, so the same insets place controls where they sat inside it.
                Box(Modifier.fillMaxSize().then(if (coverBars != null) Modifier.coverSystemBars(coverBars) else Modifier)) {
                    val box = this
                    RiffetMaterialWindow { box.slot(insets) }
                }
            }.single().measure(Constraints.fixed(constraints.maxWidth, readingHeight))
        }
        val navScrimFadePx = 10.dp.roundToPx()
        val navScrim = if (extendSystemBars && bottomBar == null && bottomInset > 0 && !hasWallpaper && edgeRow.alpha >= 1f) {
            subcompose("navScrim") {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.verticalGradient(
                                0f to edgeRow.copy(alpha = 0f),
                                0.28f to edgeRow.copy(alpha = 0.94f),
                                1f to edgeRow,
                            ),
                        ),
                )
            }.single().measure(Constraints.fixed(constraints.maxWidth, bottomInset + navScrimFadePx))
        } else null
        layout(constraints.maxWidth, constraints.maxHeight) {
            body.place(0, 0)
            floating?.place(0, 0)
            navScrim?.place(0, constraints.maxHeight - navScrimFadePx)
            top.place(0, 0)
            bottom.place(0, dockTop)
        }
    }
}

internal val LocalTightTabletopDock = compositionLocalOf { false }

/**
 * Isolated from [RiffetPageScaffold]'s [SubcomposeLayout] scope so flipping [pageShowsGlass] on
 * tab switches only updates the body's material source modifier without re-subcomposing chrome.
 */
@Composable
private fun PageScaffoldBody(
    hingeClip: Boolean,
    extendSystemBars: Boolean,
    coverBars: PaddingValues?,
    edgeRow: Color,
    capture: MaterialCapture,
    glow: (() -> Color)?,
    scrollAway: ScrollAway?,
    insets: PaddingValues,
    deferBody: Boolean,
    content: @Composable (PaddingValues) -> Unit,
) {
    val active = pageShowsGlass
    val bodyModifier = Modifier
        .then(if (hingeClip) Modifier.clipToBounds() else Modifier)
        .fillMaxSize()
        .then(if (coverBars != null) Modifier.coverSystemBars(coverBars) else Modifier)
        // An opaque page already supplies the base inside the source. Keep the matte for translucent themes.
        .riffetMaterialSource(
            background = LocalRiffetSurfaces.current.page.takeIf { edgeRow.alpha < 1f },
            zIndex = 1f,
            capture = capture,
            enabled = active,
        )
        .appearancePageBackground(edgeRow)
        .drawBehind {
            val top = glow?.invoke()?.takeIf { it.isSpecified } ?: return@drawBehind
            val height = GlowHeight.toPx().coerceAtMost(size.height)
            drawRect(Brush.verticalGradient(0f to top, 0.45f to top.copy(alpha = top.alpha * 0.36f), 1f to top.copy(alpha = 0f), endY = height),
                size = Size(size.width, height))
        }
        // The top bar's blur clamps at its upper edge, the screen's top, repeating the body's first row through it: a
        // coloured stroke scrolling past the top flashed the whole bar for a frame. The recorded first row stays what
        // the page has there without content: its colour and the glow. Under the status bar and the top bar, the row
        // itself is never seen.
        .then(if (extendSystemBars) Modifier.drawWithContent {
            drawContent()
            val row = Size(size.width, 1f)
            drawRect(edgeRow, size = row)
            glow?.invoke()?.takeIf { it.isSpecified }?.let { drawRect(it, size = row) }
        } else Modifier)
        // A tap on the page body ends a field's focus; chrome (top and bottom bar) keeps its own taps.
        .blurOnTap()
        .nestedScroll(scrollAway ?: NoScrollAway)
    // Inactive pages do not publish captured pixels into a visible page's chrome.
    Box(bodyModifier) {
        CompositionLocalProvider(LocalPageChromeInsets provides insets) {
            RiffetMaterialRecordedContent(capture) {
                if (deferBody) PageBody(Modifier.fillMaxSize()) { content(insets) } else content(insets)
            }
        }
    }
}

/** How far down the page [RiffetPageScaffold]'s glow reaches. */
private val GlowHeight = 330.dp

/** Extend an effect across a consumed system inset without moving its foreground controls. */
private fun Modifier.extendChromeInset(inset: Int, above: Boolean): Modifier = if (inset == 0) this else layout { measurable, constraints ->
    val extended = if (constraints.hasBoundedHeight) constraints.copy(
        maxHeight = (constraints.maxHeight.toLong() + inset).coerceAtMost(Int.MAX_VALUE.toLong()).toInt(),
    ) else constraints
    val child = measurable.measure(extended)
    layout(child.width, (child.height - inset).coerceAtLeast(0)) { child.place(0, if (above) -inset else 0) }
}
