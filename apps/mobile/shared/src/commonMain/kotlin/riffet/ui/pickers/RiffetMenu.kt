package riffet.ui.pickers

import riffet.ui.design.floatingShadow

import androidx.compose.ui.input.pointer.pointerInput

import androidx.compose.ui.graphics.graphicsLayer

import androidx.compose.ui.graphics.TransformOrigin

import androidx.compose.foundation.layout.safeDrawing

import androidx.compose.foundation.layout.WindowInsets

import androidx.compose.foundation.gestures.detectTapGestures

import androidx.compose.animation.core.tween

import androidx.compose.animation.core.rememberTransition

import androidx.compose.animation.core.animateFloat

import androidx.compose.animation.core.MutableTransitionState

import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.animatePremultipliedColorAsState
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.runtime.remember
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.MaterialRole
import riffet.ui.design.RiffetMaterialWindow
import riffet.ui.design.RiffetMaterialContent
import riffet.ui.design.riffetMaterial
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import riffet.ui.design.LocalRiffetWindowInfo
import riffet.ui.page.PageBackHandler
import riffet.ui.page.traceFirstDraw
import riffet.ui.focus.rememberKeyboardUpWhen
import riffet.ui.design.RiffetWindowInfo
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography

/* Menu structure reference: compose-cupertino's CupertinoDropdownMenu.kt.
 * https://github.com/alexzhirkevich/compose-cupertino/blob/master/cupertino/src/commonMain/kotlin/io/github/alexzhirkevich/cupertino/CupertinoDropdownMenu.kt
 * The menu owns its popup: Material's DropdownMenu clips its panel to the popup's bounds and lights
 * it with elevation, which drew a grey rim and left no room for the shared floating shadow.
 */

/** Where the last popup placement put the panel, for the scale's origin. Written while positioning, read while drawing. */
private class MenuPlacement { var origin = TransformOrigin(0f, 0f) }

/** A trigger whose panel content is composed outside the trigger's layout. */
internal class PickerAnchor {
    var coordinates: LayoutCoordinates? = null

    fun bounds(): IntRect? = coordinates?.takeIf { it.isAttached }?.boundsInWindow()?.let {
        IntRect(it.left.toInt(), it.top.toInt(), it.right.toInt(), it.bottom.toInt())
    }
}

internal fun Modifier.pickerAnchor(anchor: PickerAnchor?): Modifier =
    if (anchor == null) this else onGloballyPositioned { anchor.coordinates = it }

/**
 * An anchored menu: placed below its anchor (above when there is no room), inside the window's safe
 * area and on one side of a separating fold. The panel floats with [floatingShadow]; the popup keeps
 * a transparent margin round it for the shadow, and a tap in that margin closes the menu like any
 * tap outside.
 */
@Composable
internal fun RiffetDropdownMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    offset: DpOffset = DpOffset(0.dp, LocalInterfaceStyle.current.metrics.controlInset / 2),
    scrollState: ScrollState = rememberScrollState(),
    anchor: PickerAnchor? = null,
    panelWidth: Dp? = null,
    scrollContent: Boolean = true,
    embedded: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    // Opened over a page whose keyboard is up, the menu leaves it up: its window does not take focus,
    // so back reaches the page, and closes the menu once the keyboard has gone.
    val keepKeyboard = rememberKeyboardUpWhen(expanded)
    PageBackHandler(enabled = expanded && (keepKeyboard || embedded), onBack = onDismissRequest)
    val visible = remember { MutableTransitionState(false) }
    visible.targetState = expanded
    val window = LocalRiffetWindowInfo.current
    if (visible.currentState || visible.targetState) RiffetMaterialWindow {
        MenuPopup(visible, onDismissRequest, modifier, offset, scrollState, window, keepKeyboard, anchor, panelWidth, scrollContent, embedded, content)
    }
}

@Composable
private fun MenuPopup(
    visible: MutableTransitionState<Boolean>,
    onDismissRequest: () -> Unit,
    modifier: Modifier,
    offset: DpOffset,
    scrollState: ScrollState,
    window: RiffetWindowInfo,
    keepKeyboard: Boolean,
    anchor: PickerAnchor?,
    panelWidth: Dp?,
    scrollContent: Boolean,
    embedded: Boolean,
    content: @Composable ColumnScope.() -> Unit,
) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val motion = LocalRiffetMotion.current
    val menu = style.components.menus
    val surfaces = LocalRiffetSurfaces.current
    val shape = RoundedCornerShape(if (panelWidth == null) metrics.menuRadius else metrics.groupRadius)
    val density = LocalDensity.current
    // Room for the shadow: its blur on every side, and its drop below.
    val anchoredPanel = panelWidth != null
    val sideMargin = if (anchoredPanel) metrics.floatingShadowLiftedRadius else metrics.floatingShadowRadius
    val topMargin = (sideMargin - metrics.floatingShadowOffset).coerceAtLeast(0.dp)
    val bottomMargin = sideMargin + metrics.floatingShadowOffset
    val side = with(density) { sideMargin.roundToPx() }
    val top = with(density) { topMargin.roundToPx() }
    val bottom = with(density) { bottomMargin.roundToPx() }
    val safeInsets = WindowInsets.safeDrawing
    val insetTop = safeInsets.getTop(density)
    val insetBottom = safeInsets.getBottom(density)
    val containerSize = LocalWindowInfo.current.containerSize
    var viewport by remember(window) { mutableStateOf<IntRect?>(null) }
    val placement = remember { MenuPlacement() }
    val xOffset = with(density) { offset.x.roundToPx() }
    val yOffset = with(density) { offset.y.roundToPx() }
    val margin = with(density) { metrics.controlInset.roundToPx() * 2 / 3 }
    val position = remember(window, xOffset, yOffset, margin, side, top, bottom, insetTop, insetBottom, containerSize, anchor) {
        object : PopupPositionProvider {
            override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset {
                val trigger = anchor?.bounds() ?: anchorBounds
                // On Android `Popup` passes `visibleDisplayFrame.size` as `windowSize` (already
                // reduced by the soft keyboard and status bar), while `anchorBounds` and
                // `safeDrawing` insets are in root-window coordinates. Using `containerSize` keeps
                // all three in the same coordinate space and prevents double-subtracting the IME.
                val rootWidth = if (containerSize.width > 0) containerSize.width else windowSize.width
                val rootHeight = if (containerSize.height > 0) containerSize.height else windowSize.height
                var safe = IntRect(0, insetTop, rootWidth, (rootHeight - insetBottom).coerceAtLeast(insetTop))
                for (fold in window.folds) {
                    if (!fold.halfOpened || (!fold.separating && !fold.occluding)) continue
                    val b = fold.bounds
                    if (fold.vertical && b.left > safe.left && b.right < safe.right && b.bottom > safe.top && b.top < safe.bottom) {
                        safe = if (trigger.center.x <= b.left) IntRect(safe.left, safe.top, b.left.toInt(), safe.bottom)
                            else IntRect(b.right.toInt(), safe.top, safe.right, safe.bottom)
                    } else if (!fold.vertical && b.top > safe.top && b.bottom < safe.bottom && b.right > safe.left && b.left < safe.right) {
                        safe = if (trigger.center.y <= b.top) IntRect(safe.left, safe.top, safe.right, b.top.toInt())
                            else IntRect(safe.left, b.bottom.toInt(), safe.right, safe.bottom)
                    }
                }
                val horizontalMargin = minOf(margin, safe.width / 4)
                val verticalMargin = minOf(margin, safe.height / 4)
                safe = IntRect(safe.left + horizontalMargin, safe.top + verticalMargin,
                    safe.right - horizontalMargin, safe.bottom - verticalMargin)
                viewport = safe
                // Placed by the panel, not the popup: the popup is the panel plus the shadow's margin.
                val width = (popupContentSize.width - side * 2).coerceAtLeast(0)
                val height = (popupContentSize.height - top - bottom).coerceAtLeast(0)
                val signedOffset = if (layoutDirection == LayoutDirection.Ltr) xOffset else -xOffset
                val startAligned = if (layoutDirection == LayoutDirection.Ltr) trigger.left + signedOffset
                    else trigger.right - width + signedOffset
                val endAligned = if (layoutDirection == LayoutDirection.Ltr) trigger.right - width + signedOffset
                    else trigger.left + signedOffset
                val maxX = (safe.right - width).coerceAtLeast(safe.left)
                val x = when { startAligned in safe.left..maxX -> startAligned; endAligned in safe.left..maxX -> endAligned; else -> startAligned.coerceIn(safe.left, maxX) }
                val below = trigger.bottom + yOffset
                val above = trigger.top - height - yOffset
                val maxY = (safe.bottom - height).coerceAtLeast(safe.top)
                val y = when { below in safe.top..maxY -> below; above in safe.top..maxY -> above; else -> below.coerceIn(safe.top, maxY) }
                // The panel grows from the anchor's corner nearest to it.
                val fromEnd = x + width / 2 < trigger.center.x
                val fromBottom = y + height / 2 < trigger.center.y
                placement.origin = TransformOrigin(
                    if (popupContentSize.width == 0) 0f else (side + if (fromEnd) width else 0).toFloat() / popupContentSize.width,
                    if (popupContentSize.height == 0) 0f else (top + if (fromBottom) height else 0).toFloat() / popupContentSize.height,
                )
                return IntOffset(x - side, y - top)
            }
        }
    }
    val panelContent: @Composable () -> Unit = {
        RiffetMaterialWindow {
            val transition = rememberTransition(visible, label = "menu")
            val shown by transition.animateFloat(
                transitionSpec = { if (targetState) motion.effects() else tween(motion.SHORT, easing = motion.Standard) },
                label = "menu-shown",
            ) { if (it) 1f else 0f }
            val focusManager = LocalFocusManager.current
            val inputMode = LocalInputModeManager.current
            val focusRequester = remember { FocusRequester() }
            val panel = Modifier.layout { measurable, constraints ->
                val safe = viewport
                val widthCap = minOf(constraints.maxWidth - side * 2, safe?.width ?: constraints.maxWidth, (panelWidth ?: metrics.menuMaxWidth).roundToPx(), 640.dp.roundToPx())
                    .coerceAtLeast(0)
                val availableHeight = minOf(constraints.maxHeight - top - bottom, safe?.height ?: constraints.maxHeight).coerceAtLeast(0)
                val screenHeightCap = ((containerSize.height.takeIf { it > 0 } ?: availableHeight) * menu.maxHeightFraction).toInt()
                val heightCap = minOf(availableHeight, menu.maxHeightDp.dp.roundToPx(), screenHeightCap)
                val child = measurable.measure(constraints.copy(minWidth = minOf(constraints.minWidth, widthCap), maxWidth = widthCap,
                    minHeight = minOf(constraints.minHeight, heightCap), maxHeight = heightCap))
                layout(child.width, child.height) { child.placeRelative(0, 0) }
            }.then(modifier)
                .then(if (style.components.lists.outlinedMenu && panelWidth == null) Modifier.widthIn(min = metrics.menuMinWidth, max = metrics.menuMaxWidth) else Modifier)
                .floatingShadow(shape, lifted = anchoredPanel)
                .clip(shape)
                .riffetMaterial(MaterialRole.MENU, shape, surfaces.floating).selectableGroup()
                .onPreviewKeyEvent { event ->
                    if (event.type == KeyEventType.KeyDown && (event.key == Key.DirectionDown || event.key == Key.DirectionUp)) {
                        inputMode.requestInputMode(InputMode.Keyboard)
                        focusManager.moveFocus(if (event.key == Key.DirectionDown) FocusDirection.Next else FocusDirection.Previous)
                        true
                    } else false
                }.focusRequester(focusRequester).focusGroup()
            LaunchedEffect(focusRequester) { if (!keepKeyboard) focusRequester.requestFocus() }
            Box(
                Modifier
                    .graphicsLayer {
                        alpha = if (viewport == null && !embedded) 0f else shown.coerceIn(0f, 1f)
                        val scale = motion.popScale + (1f - motion.popScale) * shown
                        scaleX = scale
                        scaleY = scale
                        transformOrigin = placement.origin
                    }
                    // The shadow's margin is part of the popup: a tap there closes the menu.
                    .pointerInput(onDismissRequest) {
                        detectTapGestures { tap ->
                            if (tap.x < side || tap.x > size.width - side || tap.y < top || tap.y > size.height - bottom) onDismissRequest()
                        }
                    }
                    .padding(start = sideMargin, end = sideMargin, top = topMargin, bottom = bottomMargin),
            ) {
                val width = if (panelWidth == null) Modifier.width(IntrinsicSize.Max) else Modifier.width(panelWidth)
                val scroll = if (scrollContent) Modifier.verticalScroll(scrollState) else Modifier
                Column(panel.padding(vertical = metrics.menuGroupGap).then(width).then(scroll)) {
                    RiffetMaterialContent { ProvideTextStyle(RiffetMenuText) { content() } }
                }
            }
        }
    }
    if (embedded) {
        val windowInfo = LocalWindowInfo.current
        val origin = remember { mutableStateOf(Offset.Zero) }
        Box(Modifier.fillMaxSize().traceFirstDraw("picker anchored")) {
            Box(Modifier.matchParentSize().clickable(
                interactionSource = remember { MutableInteractionSource() }, indication = null, onClick = onDismissRequest,
            ))
            Layout(
                modifier = Modifier.matchParentSize().onPlaced { origin.value = it.positionInWindow() },
                content = panelContent,
            ) { children, constraints ->
                val item = children.single().measure(constraints.copy(minWidth = 0, minHeight = 0))
                val size = IntSize(item.width, item.height)
                val start = position.calculatePosition(IntRect.Zero, windowInfo.containerSize, layoutDirection, size)
                layout(constraints.maxWidth, constraints.maxHeight) {
                    val parent = origin.value
                    item.place(
                        (start.x - parent.x.toInt()).coerceIn(0, (constraints.maxWidth - item.width).coerceAtLeast(0)),
                        (start.y - parent.y.toInt()).coerceIn(0, (constraints.maxHeight - item.height).coerceAtLeast(0)),
                    )
                }
            }
        }
    } else Popup(popupPositionProvider = position, onDismissRequest = onDismissRequest,
        properties = PopupProperties(focusable = !keepKeyboard, dismissOnBackPress = true, dismissOnClickOutside = true),
        content = panelContent,
    )
}

@Composable
internal fun RiffetMenuItem(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    selected: Boolean = false,
    highlighted: Boolean = false,
    danger: Boolean = false,
    enabled: Boolean = true,
    showCheck: Boolean = false,
    leading: (@Composable RowScope.() -> Unit)? = null,
    trailing: (@Composable RowScope.() -> Unit)? = null,
    content: @Composable RowScope.() -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val style = LocalInterfaceStyle.current
    val recipe = style.components.lists
    val surface = LocalRiffetSurfaces.current
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val rowInset = if (recipe.roundedSelection) metrics.controlInset / 2 else 0.dp
    // A persistent choice is marked by its check; the row fill is only transient feedback.
    val container by animatePremultipliedColorAsState(
        targetValue = if (highlighted || focused) surface.press else surface.press.copy(alpha = 0f),
        animationSpec = motion.effects(),
        label = "menuItem",
    )
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = rowInset)
            .heightIn(min = maxOf(metrics.controlHeight, metrics.menuRowHeight))
            .clip(if (recipe.roundedSelection) RoundedCornerShape(LocalInterfaceStyle.current.rowRadius) else RectangleShape)
            .background(container)
            .then(if (focused && !recipe.roundedSelection) Modifier.border(metrics.focusWidth, surface.focus) else Modifier)
            .then(if (showCheck) Modifier.selectable(selected = selected, enabled = enabled, role = Role.RadioButton,
                interactionSource = source, indication = LocalIndication.current, onClick = onClick)
                else Modifier.clickable(enabled = enabled, role = Role.Button,
                    interactionSource = source, indication = LocalIndication.current, onClick = onClick))
            .then(if (recipe.dividers && !recipe.plainMenuRows) Modifier.drawWithContent {
                drawContent()
                drawLine(surface.hairline, Offset(metrics.rowPadding.toPx(), size.height), Offset(size.width, size.height), strokeWidth = metrics.hairlineWidth.toPx())
            } else Modifier)
            .alpha(if (enabled) 1f else motion.disabledOpacity)
            .padding(horizontal = (metrics.rowPadding - rowInset).coerceAtLeast(0.dp), vertical = metrics.controlInset / 2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // A row that leads with something wider than a glyph — a theme swatch — is what `leading`
        // is for; it wins over `icon` so a caller cannot end up with two leading elements. Either
        // way the 12dp gap is owned here, which is what keeps a swatch row's label on the same
        // vertical line as an icon row's.
        if (leading != null) {
            leading(this)
            Spacer(Modifier.width(metrics.controlInset))
        } else if (icon != null && !recipe.trailingMenuIcons) {
            Icon(icon, contentDescription = null, tint = if (danger) colors.danger else colors.fg2, modifier = Modifier.size(metrics.smallIconSize))
            Spacer(Modifier.width(metrics.controlInset))
        }
        Row(
            modifier = Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            content()
        }
        trailing?.invoke(this)
        if (recipe.trailingMenuIcons && icon != null && leading == null) {
            Spacer(Modifier.width(metrics.rowPadding))
            Icon(icon, contentDescription = null, tint = if (danger) colors.danger else colors.fg,
                modifier = Modifier.size(metrics.smallIconSize))
        }
        // A value row (mobile.md §1.1「菜单」): the chosen one ends on a check in the primary colour, in every style,
        // so every row's text starts on one line.
        if (showCheck) {
            Spacer(Modifier.width(metrics.controlInset))
            // The box stays when unchecked so every row's trailing column lines up.
            Box(Modifier.size(metrics.smallIconSize), contentAlignment = Alignment.Center) {
                if (selected) Icon(RiffetIcons.Check, contentDescription = null, tint = LocalRiffetSurfaces.current.primaryAction, modifier = Modifier.size(metrics.smallIconSize))
            }
        }
    }
}

/**
 * A plain-text row: the common case of [RiffetMenuItem]. [value] makes it a row that opens a further
 * choice: the current value trails in the third tone, and the row has no icon.
 */
@Composable
internal fun RiffetMenuItem(
    text: String,
    onClick: () -> Unit,
    icon: ImageVector? = null,
    danger: Boolean = false,
    enabled: Boolean = true,
    value: String? = null,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    RiffetMenuItem(onClick = onClick, icon = icon.takeIf { value == null }, danger = danger, enabled = enabled) {
        Text(text, style = RiffetMenuText, color = if (danger) colors.danger else colors.fg, maxLines = 1, modifier = Modifier.weight(1f))
        if (value != null) Text(value, style = RiffetMenuText, color = colors.fg3, maxLines = 1,
            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            modifier = Modifier.padding(start = metrics.controlInset).widthIn(max = metrics.menuMinWidth * 3 / 4))
    }
}

/** A menu row's label: the style's menu size (14sp in Material) on one line. */
internal val RiffetMenuText: TextStyle
    @Composable get() = LocalRiffetTypography.current.menu

@Composable
internal fun RiffetMenuLabel(text: String) {
    val metrics = LocalInterfaceStyle.current.metrics
    Text(
        text = text,
        style = LocalRiffetTypography.current.footnote,
        color = LocalRiffetColors.current.fg3,
        modifier = Modifier.padding(horizontal = metrics.rowPadding, vertical = metrics.controlInset / 3),
    )
}

@Composable
internal fun RiffetMenuSeparator() {
    val metrics = LocalInterfaceStyle.current.metrics
    val lists = LocalInterfaceStyle.current.components.lists
    if (!lists.groupSeparatorLine && lists.dividers) {
        // Rows already draw hairlines. Separate action groups with space, not a solid colour band.
        Spacer(Modifier.height(metrics.menuGroupGap))
        return
    }
    Box(Modifier.padding(horizontal = metrics.rowPadding, vertical = metrics.menuGroupGap / 2)
        .fillMaxWidth().height(metrics.hairlineWidth).background(LocalRiffetSurfaces.current.hairline))
}
