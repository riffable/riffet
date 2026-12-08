package riffet.ui.app

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.zIndex
import riffet.ui.design.AdaptiveConversationMinWidth
import riffet.ui.design.AdaptiveDetailsWidth
import riffet.ui.design.AdaptiveDockedSidebarMinWidth
import riffet.ui.design.AdaptiveSettingsSheetInset
import riffet.ui.design.AdaptiveSettingsSheetMaxWidth
import riffet.ui.design.AdaptiveSidebarWidth
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces

@Immutable
internal data class TabletPanes(val sidebarDocked: Boolean, val detailsDocked: Boolean, val canDockDetails: Boolean)

internal val LocalTabletPanes = compositionLocalOf<TabletPanes?> { null }
internal val LocalTabletSettingsDismiss = compositionLocalOf<(() -> Unit)?> { null }

/** The panes have one mount each. Docking changes their space and layer, and the conversation keeps its slot. */
@Composable
internal fun TabletWorkbenchPanes(
    startOpen: Boolean,
    onStartOpenChange: (Boolean) -> Unit,
    endOpen: Boolean,
    onEndOpenChange: (Boolean) -> Unit,
    endEnabled: Boolean,
    startDrawer: @Composable () -> Unit,
    endDrawer: @Composable () -> Unit,
    content: @Composable () -> Unit,
) {
    val scrim = LocalRiffetSurfaces.current.scrim
    val safe = systemBarsPadding()
    val verticalBars = PaddingValues(top = safe.calculateTopPadding(), bottom = safe.calculateBottomPadding())
    LaunchedEffect(endEnabled, endOpen) {
        if (!endEnabled && endOpen) onEndOpenChange(false)
    }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val canDockSidebar = maxWidth >= AdaptiveDockedSidebarMinWidth
        val widthBesideDetails = maxWidth - AdaptiveDetailsWidth
        val canDockDetails = canDockSidebar && widthBesideDetails >= AdaptiveConversationMinWidth
        val detailsDocked = endOpen && endEnabled && canDockDetails
        val sidebarDocked = canDockSidebar && (!detailsDocked || widthBesideDetails - AdaptiveSidebarWidth >= AdaptiveConversationMinWidth)
        val panes = TabletPanes(sidebarDocked, detailsDocked, canDockDetails)
        val floatingStart = startOpen && !sidebarDocked
        val floatingEnd = endOpen && endEnabled && !detailsDocked && !floatingStart
        val floating = floatingStart || floatingEnd
        CompositionLocalProvider(LocalTabletPanes provides panes) {
            Box(
                Modifier.fillMaxSize()
                    .padding(start = if (sidebarDocked) AdaptiveSidebarWidth else 0.dp, end = if (detailsDocked) AdaptiveDetailsWidth else 0.dp)
                    .then(if (floating) Modifier.clearAndSetSemantics {} else Modifier),
                propagateMinConstraints = true,
            ) { content() }
            if (floating) Box(
                Modifier.matchParentSize().zIndex(1f).coverSystemBars().background(scrim)
                    .clickable(remember { MutableInteractionSource() }, indication = null) {
                        if (floatingStart) onStartOpenChange(false) else onEndOpenChange(false)
                    },
            )
            if (sidebarDocked || floatingStart) {
                Box(Modifier.align(Alignment.CenterStart).zIndex(if (floatingStart) 2f else 0f)
                    .width(AdaptiveSidebarWidth).fillMaxHeight().coverSystemBars(verticalBars)
                    .then(if (floating && !floatingStart) Modifier.clearAndSetSemantics {} else Modifier)) {
                    DrawerSheet(AdaptiveSidebarWidth, Modifier, if (floatingStart) ({ onStartOpenChange(false) }) else null,
                        navigation = true, content = startDrawer)
                }
            }
            if (detailsDocked || floatingEnd) {
                Box(Modifier.align(Alignment.CenterEnd).zIndex(if (floatingEnd) 2f else 0f)
                    .width(AdaptiveDetailsWidth).fillMaxHeight().coverSystemBars(verticalBars)
                    .then(if (floating && !floatingEnd) Modifier.clearAndSetSemantics {} else Modifier)) {
                    DrawerSheet(AdaptiveDetailsWidth, Modifier, if (floatingEnd) ({ onEndOpenChange(false) }) else null,
                        content = endDrawer)
                }
            }
        }
    }
}

@Composable
internal fun TabletSettingsSheet(onDismiss: () -> Unit, content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.metrics.composerRadius)
    val safe = systemBarsPadding()
    Dialog(onDismissRequest = onDismiss, properties = adaptiveDialogProperties(DialogProperties())) {
        BoxWithConstraints(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            val windowed = maxWidth >= AdaptiveDockedSidebarMinWidth
            val panel = if (windowed) {
                Box(Modifier.matchParentSize().clickable(remember { MutableInteractionSource() }, indication = null, onClick = onDismiss))
                Modifier.padding(AdaptiveSettingsSheetInset)
                    .widthIn(max = AdaptiveSettingsSheetMaxWidth)
                    .width(maxWidth - AdaptiveSettingsSheetInset * 2)
                    .fillMaxHeight().clip(shape).pointerInput(Unit) {}
            } else Modifier.fillMaxSize().background(pageColor()).padding(safe)
            Box(panel.background(pageColor()), propagateMinConstraints = true) {
                CompositionLocalProvider(LocalTabletSettingsDismiss provides onDismiss, content = content)
            }
        }
    }
}
