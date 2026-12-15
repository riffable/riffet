package riffet.ui.design

import riffet.ui.theme.EmphasisWeight

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.focus.rememberKeyboardHandoff
import riffet_mobile.shared.generated.resources.*

internal val LocalDialogAction = staticCompositionLocalOf { false }

/** The dialog's confirming action: where actions are filled, it takes the primary fill and the other stays quiet. */
internal val LocalDialogConfirm = compositionLocalOf { false }

/**
 * A confirmation (mobile.md §2.6): the [title] names the action and its object («卸载「x」？»),
 * [message] only a consequence the reader cannot infer (cannot be undone, what else goes with it),
 * and [confirmLabel] is that action's verb, in the danger colour when it destroys something.
 */
@Composable
internal fun ConfirmDialog(
    title: String,
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    message: String? = null,
    danger: Boolean = false,
    enabled: Boolean = true,
    cancelLabel: String = org.jetbrains.compose.resources.stringResource(Res.string.settings_cancel),
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = message?.let { { Text(it) } },
        confirmButton = { RiffetTextButton(onClick = onConfirm, enabled = enabled, danger = danger) { Text(confirmLabel) } },
        dismissButton = { RiffetTextButton(onClick = onDismiss) { Text(cancelLabel) } },
    )
}

/**
 * Callers own operation state. A form has navigation actions; a short alert has an action row.
 *
 * Opened over a page whose keyboard is up, the dialog appears once the page has put the keyboard away
 * ([rememberKeyboardHandoff]), so the page follows the keyboard down instead of dropping in one frame.
 */
@Composable
internal fun AlertDialog(
    onDismissRequest: () -> Unit,
    confirmButton: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    dismissButton: (@Composable () -> Unit)? = null,
    icon: (@Composable () -> Unit)? = null,
    title: (@Composable () -> Unit)? = null,
    text: (@Composable () -> Unit)? = null,
    shape: Shape = RoundedCornerShape(LocalInterfaceStyle.current.metrics.groupRadius),
    containerColor: Color = surfaces.floating,
    iconContentColor: Color = MaterialTheme.colorScheme.secondary,
    titleContentColor: Color = MaterialTheme.colorScheme.onSurface,
    textContentColor: Color = MaterialTheme.colorScheme.onSurfaceVariant,
    tonalElevation: Dp = 0.dp,
    properties: DialogProperties = DialogProperties(),
    wideContent: Boolean = false,
) {
    val handoff = rememberKeyboardHandoff()
    if (handoff.value) return
    val type = LocalRiffetTypography.current
    // The platform's default dialog width caps wide content before the surface is measured.
    val useViewport = wideContent || LocalRiffetWindowInfo.current.hasSeparatingFold
    if (!useViewport && !materialBackdropEnabled && LocalInterfaceStyle.current.components.dialogs.backend == ComponentBackend.MATERIAL) {
        val heading: (@Composable () -> Unit)? = title?.let { slot -> { CompositionLocalProvider(LocalTextStyle provides type.dialogTitle) { slot() } } }
        val body: (@Composable () -> Unit)? = text?.let { slot -> { CompositionLocalProvider(LocalTextStyle provides type.dialogBody) { slot() } } }
        androidx.compose.material3.AlertDialog(
            onDismissRequest, confirmButton, modifier, dismissButton, icon, heading, body,
            shape, containerColor, iconContentColor, titleContentColor, textContentColor, tonalElevation, properties,
        )
        return
    }
    Dialog(onDismissRequest = onDismissRequest, properties = if (useViewport) adaptiveDialogProperties(properties) else properties) {
        RiffetMaterialWindow {
            if (useViewport) {
                Box(Modifier.fillMaxSize()) {
                    if (properties.dismissOnClickOutside) Box(Modifier.matchParentSize()
                        .clickable(remember { MutableInteractionSource() }, indication = null, onClick = onDismissRequest))
                    AdaptiveModalViewport(fullWindowCoordinates = true) {
                        val inset = if (wideContent) LocalInterfaceStyle.current.metrics.dialogInset else 0.dp
                        RiffetDialogContent(confirmButton, modifier.padding(horizontal = inset).pointerInput(Unit) { detectTapGestures(onTap = {}) },
                            dismissButton, icon, title, text, shape, containerColor, iconContentColor, titleContentColor, textContentColor, wideContent)
                    }
                }
            } else {
                RiffetDialogContent(confirmButton, modifier, dismissButton, icon, title, text, shape,
                    containerColor, iconContentColor, titleContentColor, textContentColor, wideContent)
            }
        }
    }
}

/** Window-independent presentation shared by alert and form hosts; no business or dismissal logic. */
@Composable
internal fun RiffetDialogContent(
    confirmButton: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    dismissButton: (@Composable () -> Unit)? = null,
    icon: (@Composable () -> Unit)? = null,
    title: (@Composable () -> Unit)? = null,
    text: (@Composable () -> Unit)? = null,
    shape: Shape = RoundedCornerShape(LocalInterfaceStyle.current.metrics.groupRadius),
    containerColor: Color = surfaces.floating,
    iconContentColor: Color = MaterialTheme.colorScheme.secondary,
    titleContentColor: Color = MaterialTheme.colorScheme.onSurface,
    textContentColor: Color = MaterialTheme.colorScheme.onSurfaceVariant,
    wideContent: Boolean = false,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val style = LocalInterfaceStyle.current
    val type = LocalRiffetTypography.current
    val separator = surfaces.hairline
    val hairline = metrics.hairlineWidth
    if (!style.components.dialogs.stackedActions) {
        BoxWithConstraints(modifier) {
            Surface(Modifier.width(if (wideContent) minOf(metrics.sheetMaxWidth, 640.dp) else maxOf(metrics.alertWidth, 320.dp))
                .heightIn(max = minOf(maxHeight * 0.7f, 640.dp))
                .floatingShadow(shape)
                .riffetMaterial(MaterialRole.DIALOG, shape, containerColor),
                shape = shape, color = Color.Transparent, tonalElevation = 0.dp) {
                RiffetMaterialContent {
                    Column(Modifier.padding(metrics.dialogInset),
                        horizontalAlignment = if (style.components.dialogs.centeredContent) Alignment.CenterHorizontally else Alignment.Start,
                        verticalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                        CompositionLocalProvider(LocalContentColor provides iconContentColor) { icon?.invoke() }
                        CompositionLocalProvider(LocalContentColor provides titleContentColor, LocalTextStyle provides type.dialogTitle) { title?.invoke() }
                        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).fillMaxWidth()) {
                            CompositionLocalProvider(LocalContentColor provides textContentColor, LocalTextStyle provides type.dialogBody) { text?.invoke() }
                        }
                        FlowRow(Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset, Alignment.End)) {
                            CompositionLocalProvider(LocalDialogAction provides true) {
                                dismissButton?.invoke()
                                CompositionLocalProvider(LocalTextStyle provides type.button.copy(fontWeight = EmphasisWeight), LocalDialogConfirm provides true) { confirmButton() }
                            }
                        }
                    }
                }
            }
        }
        return
    }
    val titleStyle = type.dialogTitle.copy(textAlign = TextAlign.Center)
    val messageStyle = type.dialogBody.copy(textAlign = TextAlign.Center)
    val actionStyle = type.button.copy(textAlign = TextAlign.Center)
    val action: @Composable (Boolean, @Composable () -> Unit) -> Unit = { emphasized, slot ->
        CompositionLocalProvider(LocalDialogAction provides true,
            LocalTextStyle provides actionStyle.copy(fontWeight = if (emphasized) EmphasisWeight else FontWeight.Normal)) {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) { slot() }
        }
    }
    BoxWithConstraints(modifier) {
        Surface(Modifier.width(if (wideContent) minOf(metrics.sheetMaxWidth, 640.dp) else metrics.alertWidth).heightIn(max = minOf(maxHeight * 0.7f, 640.dp))
            .floatingShadow(shape)
            .riffetMaterial(MaterialRole.DIALOG, shape, containerColor),
            shape = shape, color = Color.Transparent, tonalElevation = 0.dp, shadowElevation = 0.dp) {
            RiffetMaterialContent {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    if (wideContent) {
                        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).heightIn(min = maxOf(metrics.controlHeight, metrics.rowHeight)), verticalAlignment = Alignment.CenterVertically) {
                            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) { dismissButton?.let { action(false, it) } }
                            Box(Modifier.weight(1.7f).padding(vertical = metrics.controlInset), contentAlignment = Alignment.Center) {
                                CompositionLocalProvider(LocalContentColor provides titleContentColor, LocalTextStyle provides titleStyle) { title?.invoke() }
                            }
                            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) { action(true, confirmButton) }
                        }
                        Box(Modifier.fillMaxWidth().height(hairline).background(separator))
                        CompositionLocalProvider(LocalContentColor provides textContentColor,
                            LocalTextStyle provides type.dialogBody.copy(textAlign = TextAlign.Start)) {
                            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).fillMaxWidth().padding(metrics.dialogInset)) { text?.invoke() }
                        }
                    } else {
                        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).fillMaxWidth().padding(metrics.dialogInset),
                            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy((metrics.controlInset / 4))) {
                            if (icon != null) CompositionLocalProvider(LocalContentColor provides iconContentColor) { icon() }
                            CompositionLocalProvider(LocalContentColor provides titleContentColor, LocalTextStyle provides titleStyle) { title?.invoke() }
                            CompositionLocalProvider(LocalContentColor provides textContentColor, LocalTextStyle provides messageStyle) { text?.invoke() }
                        }
                        Box(Modifier.fillMaxWidth().height(hairline).background(separator))
                        // Slots may emit several actions; keep every action in flow order.
                        action(true, confirmButton)
                        if (dismissButton != null) {
                            Box(Modifier.fillMaxWidth().height(hairline).background(separator))
                            action(false, dismissButton)
                        }
                    }
                }
            }
        }
    }
}
