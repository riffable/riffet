package riffet.ui.composer

import androidx.compose.runtime.Composable
import org.jetbrains.compose.resources.stringResource
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.send_later_date_time
import riffet_mobile.shared.generated.resources.send_later_rel_days
import riffet_mobile.shared.generated.resources.send_later_rel_hm
import riffet_mobile.shared.generated.resources.send_later_rel_hours
import riffet_mobile.shared.generated.resources.send_later_rel_minutes
import riffet_mobile.shared.generated.resources.send_later_today_time
import riffet_mobile.shared.generated.resources.send_later_tomorrow_time

/*
 * The composer's "send later": one-shot follow-ups created through `RiffetApi.createFollowUp`,
 * mirroring apps/web/src/app/automations/SendLater.tsx and automation.ts presets.
 * Calendar/timezone arithmetic lives in the platform-backed SendLaterTime bridge.
 */

/** The three one-time presets the web offers beside the custom picker. */
enum class SendLaterPreset { TEN_MINUTES, ONE_HOUR, TOMORROW_NINE }

private const val MINUTE_MS = 60_000L
private const val HOUR_MS = 60 * MINUTE_MS
private const val DAY_MS = 24 * HOUR_MS

/** The instant a preset resolves to. Tomorrow's preset is 09:00 local. */
fun sendLaterPresetAt(preset: SendLaterPreset, now: Long = platformNowMillis()): Long = when (preset) {
    SendLaterPreset.TEN_MINUTES -> now + 10 * MINUTE_MS
    SendLaterPreset.ONE_HOUR -> now + HOUR_MS
    SendLaterPreset.TOMORROW_NINE -> {
        val today = sendLaterWallAt(now)
        val tomorrow = sendLaterWallFromUtcDateMillis(sendLaterUtcDateMillis(today) + DAY_MS)
        sendLaterEpochOf(tomorrow.copy(hour = 9, minute = 0))
    }
}

/** The custom picker's initial value: one hour out, on a whole minute (web resolveInitialDate). */
fun sendLaterDefaultAt(now: Long = platformNowMillis()): Long =
    ((now + HOUR_MS) / MINUTE_MS) * MINUTE_MS

/** Whole minutes ahead, at least one; used by the picker's relative hint. */
internal fun sendLaterMinutesAhead(at: Long, now: Long = platformNowMillis()): Long =
    ((at - now + MINUTE_MS - 1) / MINUTE_MS).coerceAtLeast(1)

/** A compact "今天 14:30" / "12月20日 14:30" label for the armed chip and send description. */
@Composable
internal fun sendLaterLabel(at: Long): String {
    val wall = sendLaterWallAt(at)
    val time = "${wall.hour.toString().padStart(2, '0')}:${wall.minute.toString().padStart(2, '0')}"
    val now = platformNowMillis()
    val today = sendLaterWallAt(now)
    val tomorrow = sendLaterWallFromUtcDateMillis(sendLaterUtcDateMillis(today) + DAY_MS)
    return when {
        wall.year == today.year && wall.month == today.month && wall.day == today.day ->
            stringResource(Res.string.send_later_today_time, time)
        wall.year == tomorrow.year && wall.month == tomorrow.month && wall.day == tomorrow.day ->
            stringResource(Res.string.send_later_tomorrow_time, time)
        else -> stringResource(Res.string.send_later_date_time, wall.month, wall.day, time)
    }
}

/** The relative hint under the picker, e.g. "1 小时 5 分钟后". Null when the time is in the past. */
@Composable
internal fun sendLaterRelativeLabel(at: Long): String? {
    if (at <= platformNowMillis()) return null
    val minutes = sendLaterMinutesAhead(at)
    return when {
        minutes < 60 -> stringResource(Res.string.send_later_rel_minutes, minutes)
        minutes < 24 * 60 -> {
            val hours = minutes / 60
            val rem = minutes % 60
            if (rem == 0L) stringResource(Res.string.send_later_rel_hours, hours)
            else stringResource(Res.string.send_later_rel_hm, hours, rem)
        }
        else -> stringResource(Res.string.send_later_rel_days, minutes / (24 * 60))
    }
}
