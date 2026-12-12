package riffet.android

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.builtins.ListSerializer
import riffet.contracts.DeviceLease
import riffet.contracts.RiffetJson
import riffet.shared.AppLog
import riffet.shared.DeviceControl
import riffet.shared.DeviceStop
import riffet.shared.DeviceLeaseBook
import riffet.shared.activeDeviceBinding
import riffet.shared.createAppPreferences
import riffet.shared.createDeviceTokenStore

/**
 * Leases as alarms (docs/DEVICES.md §3「预约唤醒」): each wakes the device [LEAD_MILLIS] before its
 * `at`, starts the keep-alive service and redials, so a scheduled call finds the phone online even
 * if the process had been killed. Leases are stored, so a reboot or an update re-arms them.
 *
 * Exact alarms need 闹钟和提醒 (SCHEDULE_EXACT_ALARM, off by default from Android 14); without it
 * the alarm is inexact and may fire late, which the settings page says.
 */
internal class AndroidLeaseScheduler(private val context: Context) {
    private val preferences by lazy { createAppPreferences() }
    private val alarms get() = context.getSystemService(AlarmManager::class.java)
    val book by lazy {
        DeviceLeaseBook(preferences, ::arm, { binding, lease -> alarms?.cancel(pending(binding, lease)) })
    }

    /** Old, unscoped alarms cannot authorize a wake. The server replays live leases on reconnect. */
    fun removeLegacy() {
        val old = preferences.string("device.leases") ?: return
        val leases = runCatching { RiffetJson.instance.decodeFromString(ListSerializer(DeviceLease.serializer()), old) }.getOrNull()
        leases?.forEach { alarms?.cancel(pending(null, it)) }
        preferences.setString("device.leases", null)
    }

    fun exact(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarms?.canScheduleExactAlarms() == true

    private fun arm(binding: String, lease: DeviceLease, at: Long) {
        val manager = alarms ?: return
        val trigger = maxOf(System.currentTimeMillis() + 1_000L, at - LEAD_MILLIS)
        val exact = exact()
        try {
            if (exact) manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pending(binding, lease))
            else manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pending(binding, lease))
        } catch (_: SecurityException) {
            // Revoked between the check and the call.
            manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pending(binding, lease))
        }
        AppLog.log("device", "lease ${lease.id.take(8)} armed in ${(trigger - System.currentTimeMillis()) / 1000}s exact=$exact")
    }

    private fun pending(binding: String?, lease: DeviceLease): PendingIntent = PendingIntent.getBroadcast(
        context,
        lease.id.hashCode(),
        Intent(context, DeviceReceiver::class.java).setAction(DeviceReceiver.ACTION_LEASE)
            .setData(if (binding == null) Uri.parse("riffet://lease/${lease.id}") else Uri.Builder()
                .scheme("riffet").authority("lease").appendPath(binding).appendPath(lease.id).appendPath(lease.at).build()),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private companion object {
        const val LEAD_MILLIS = 60_000L
    }
}

/** This app's own PendingIntents: a lease's alarm and a dismissed device request. Not exported. */
class DeviceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_LEASE -> {
                val path = intent.data?.pathSegments?.takeIf { it.size == 3 } ?: return
                withActiveBinding { binding ->
                    if (binding == path[0] && RiffetDevice.leases.book.consume(binding, path[1], path[2])) {
                        RiffetDevice.wake(context)
                    }
                }
            }
            ACTION_DENY -> intent.getStringExtra(DeviceActionActivity.EXTRA_CALL)?.let { DeviceRequests.complete(it, DeviceActionResult.Denied) }
            ACTION_STOP -> {
                AppLog.log("device", "stop pressed")
                DeviceStop.stop()
                DeviceNotices.controlEnded(context)
            }
        }
    }

    companion object {
        const val ACTION_LEASE = "riffet.device.LEASE"
        const val ACTION_DENY = "riffet.device.DENY"
        const val ACTION_STOP = "riffet.device.STOP"
    }
}

/** Boot and app updates drop every alarm; leases are re-armed and, with the switch on, the connection comes back. */
class DeviceBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val grant = intent.action == AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED
        if (!grant && intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        RiffetDevice.leases.removeLegacy()
        withActiveBinding { binding ->
            RiffetDevice.leases.book.restore(binding)
            if (!grant) RiffetDevice.wake(context)
        }
    }
}

/** The sealed selection is authoritative even when the alarm cold-starts the process. */
private fun BroadcastReceiver.withActiveBinding(action: (String) -> Unit) {
    if (!DeviceControl.allowed.value) return
    val pending = goAsync()
    RiffetHost.launch {
        try {
            val store = RiffetHost.currentStore
            val binding = withTimeoutOrNull(RiffetNotificationReceiver.RECEIVER_BUDGET_MILLIS) {
                createDeviceTokenStore().activeDeviceBinding(RiffetHost.currentOrigin)
            } ?: return@launch
            if (store === RiffetHost.currentStore && DeviceControl.allowed.value && store?.unauthenticated?.value != true) action(binding)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            AppLog.log("device", "lease restore failed ${failure::class.simpleName}")
        } finally {
            pending.finish()
        }
    }
}
