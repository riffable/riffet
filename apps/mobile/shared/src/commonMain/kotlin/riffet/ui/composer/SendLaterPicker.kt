package riffet.ui.composer

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DatePicker
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.Text
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetIconButton
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.send_later
import riffet_mobile.shared.generated.resources.send_later_change
import riffet_mobile.shared.generated.resources.send_later_clear
import riffet_mobile.shared.generated.resources.send_later_confirm
import riffet_mobile.shared.generated.resources.send_later_custom
import riffet_mobile.shared.generated.resources.send_later_future_required
import riffet_mobile.shared.generated.resources.send_later_preset_10m
import riffet_mobile.shared.generated.resources.send_later_preset_1h
import riffet_mobile.shared.generated.resources.send_later_preset_tomorrow
import riffet_mobile.shared.generated.resources.send_later_title
import riffet_mobile.shared.generated.resources.session_cancel

/** The clock control in the composer footer: presets plus the custom-time sheet. */
@Composable
internal fun SendLaterClockControl(
    scheduledAt: Long?,
    enabled: Boolean,
    busy: Boolean,
    compact: Boolean = false,
    onPick: (Long) -> Unit,
    onClear: () -> Unit,
    onCustom: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    var menuOpen by remember { mutableStateOf(false) }
    val changeLabel = stringResource(Res.string.send_later_change)
    val scheduleLabel = stringResource(Res.string.send_later)
    val clearLabel = stringResource(Res.string.send_later_clear)

    fun pickPreset(preset: SendLaterPreset) {
        menuOpen = false
        onPick(sendLaterPresetAt(preset))
    }

    Box {
        if (scheduledAt != null && !compact) {
            Row(
                modifier = Modifier
                    .heightIn(min = metrics.controlHeight)
                    .clip(RoundedCornerShape(metrics.controlRadius))
                    .background(colors.accent.copy(alpha = 0.12f))
                    .clickable(enabled = enabled && !busy, role = Role.Button, onClickLabel = changeLabel) { menuOpen = true }
                    .padding(start = metrics.controlInset / 2, end = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(RiffetIcons.Clock, contentDescription = null, tint = colors.accent, modifier = Modifier.size(14.dp))
                Text(
                    text = sendLaterLabel(scheduledAt),
                    style = typography.buttonSmall,
                    color = colors.accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 132.dp),
                )
                Box(
                    modifier = Modifier
                        .size(28.dp)
                        .clip(CircleShape)
                        .clickable(enabled = enabled && !busy, role = Role.Button, onClickLabel = clearLabel) { onClear() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(RiffetIcons.Close, contentDescription = clearLabel, tint = colors.accent, modifier = Modifier.size(13.dp))
                }
            }
        } else {
            RiffetIconButton(
                onClick = { menuOpen = true },
                enabled = enabled && !busy,
                modifier = Modifier.width(metrics.buttonHeight),
            ) {
                Icon(
                    RiffetIcons.Clock,
                    contentDescription = if (scheduledAt != null) changeLabel else scheduleLabel,
                    tint = if (scheduledAt != null) colors.accent else colors.fg,
                    modifier = Modifier.size(metrics.iconSize),
                )
            }
        }
        RiffetDropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
            RiffetMenuItem(text = stringResource(Res.string.send_later_preset_10m),
                enabled = enabled && !busy, onClick = { pickPreset(SendLaterPreset.TEN_MINUTES) })
            RiffetMenuItem(text = stringResource(Res.string.send_later_preset_1h),
                enabled = enabled && !busy, onClick = { pickPreset(SendLaterPreset.ONE_HOUR) })
            RiffetMenuItem(text = stringResource(Res.string.send_later_preset_tomorrow),
                enabled = enabled && !busy, onClick = { pickPreset(SendLaterPreset.TOMORROW_NINE) })
            RiffetMenuSeparator()
            RiffetMenuItem(text = stringResource(Res.string.send_later_custom),
                enabled = enabled && !busy, onClick = { menuOpen = false; onCustom() })
            if (scheduledAt != null) {
                RiffetMenuSeparator()
                RiffetMenuItem(text = clearLabel,
                    enabled = enabled && !busy, onClick = { menuOpen = false; onClear() })
            }
        }
    }
}

/** The custom date-and-time sheet; [initial] is the armed time or null for the default. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SendLaterTimeSheet(
    initial: Long?,
    onDismiss: () -> Unit,
    onConfirm: (Long) -> Unit,
) {
    PickerOverlay(title = stringResource(Res.string.send_later_title), onDismiss = onDismiss) {
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        val typography = LocalRiffetTypography.current
        val surfaces = LocalRiffetSurfaces.current
        val initialWall = remember(initial) {
            initial?.let(::sendLaterWallAt) ?: sendLaterWallAt(sendLaterDefaultAt())
        }
        val todayUtc = remember { sendLaterUtcDateMillis(sendLaterWallAt(platformNowMillis())) }
        val dateState = rememberDatePickerState(
            initialSelectedDateMillis = sendLaterUtcDateMillis(initialWall),
            selectableDates = object : SelectableDates {
                override fun isSelectableDate(utcTimeMillis: Long): Boolean = utcTimeMillis >= todayUtc
            },
        )
        val timeState = rememberTimePickerState(
            initialHour = initialWall.hour,
            initialMinute = initialWall.minute,
            is24Hour = true,
        )
        val selectedEpoch = run {
            val dateMillis = dateState.selectedDateMillis ?: return@run null
            val date = sendLaterWallFromUtcDateMillis(dateMillis)
            sendLaterEpochOf(date.copy(hour = timeState.hour, minute = timeState.minute))
        }
        val valid = selectedEpoch != null && selectedEpoch > platformNowMillis()
        val relative = selectedEpoch?.let { sendLaterRelativeLabel(it) }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = metrics.groupInset),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        ) {
            DatePicker(state = dateState, modifier = Modifier.fillMaxWidth())
            TimePicker(state = timeState, modifier = Modifier.fillMaxWidth())

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(metrics.controlRadius))
                    .background(surfaces.press)
                    .padding(horizontal = metrics.controlInset, vertical = metrics.controlInset / 2),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    RiffetIcons.Clock,
                    contentDescription = null,
                    tint = if (valid) colors.fg3 else colors.danger,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = relative ?: stringResource(Res.string.send_later_future_required),
                    style = typography.caption,
                    color = if (valid) colors.fg2 else colors.danger,
                    maxLines = 2,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = metrics.controlInset),
                horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
            ) {
                RiffetButton(
                    text = stringResource(Res.string.session_cancel),
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                RiffetButton(
                    text = stringResource(Res.string.send_later_confirm),
                    onClick = { if (valid && selectedEpoch != null) onConfirm(selectedEpoch) },
                    enabled = valid,
                    primary = true,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}
