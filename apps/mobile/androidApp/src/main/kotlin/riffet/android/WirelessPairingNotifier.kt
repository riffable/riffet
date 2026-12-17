package riffet.android

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Build
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import riffet.shared.AppLanguages
import riffet.shared.AppLog

/**
 * Shizuku-style notification with inline [RemoteInput] for Android 11+ Wireless Debugging pairing.
 *
 * Uses two distinct notification IDs:
 * - [WAITING_ID] (silent/ongoing while waiting for the system pairing dialog);
 * - [READY_ID] (fresh `IMPORTANCE_HIGH`, non-ongoing, own group, `SEMANTIC_ACTION_REPLY`) once
 *   `_adb-tls-pairing._tcp` is discovered, so ColorOS/One UI/AOSP pops an expanded heads-up banner
 *   with the inline "输入配对码" button directly over the system pairing dialog.
 */
internal object WirelessPairingNotifier {
    const val WAITING_ID = 41
    const val READY_ID = 42
    const val ACTION_SUBMIT_CODE = "riffet.android.action.WIRELESS_PAIR_CODE"
    const val EXTRA_PORT = "port"
    const val REMOTE_INPUT_KEY = "pairing_code"

    private const val CHANNEL_ATTENTION = "riffet.attention"
    private const val CHANNEL_TURNS = "riffet.turns"
    private const val GROUP_WIRELESS_PAIR = "riffet.wireless.pair"

    private fun localized(context: Context): Context = AppLanguages.localize(context.applicationContext)

    private fun openAppIntent(context: Context): PendingIntent {
        val intent = Intent(context, RiffetActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(
            context,
            READY_ID,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun replyAction(context: Context, port: Int): Notification.Action {
        val loc = localized(context)
        val intent = Intent(context, WirelessPairingReceiver::class.java).apply {
            action = ACTION_SUBMIT_CODE
            putExtra(EXTRA_PORT, port)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        val pending = PendingIntent.getBroadcast(context, READY_ID + 1, intent, flags)
        val remoteInput = RemoteInput.Builder(REMOTE_INPUT_KEY)
            .setLabel(loc.getString(riffet.shared.R.string.host_wireless_notif_input_hint))
            .build()
        val builder = Notification.Action.Builder(
            Icon.createWithResource(context, riffet.shared.R.drawable.ic_stat_riffet),
            loc.getString(riffet.shared.R.string.host_wireless_notif_input_action),
            pending,
        )
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(false)
            .setSemanticAction(Notification.Action.SEMANTIC_ACTION_REPLY)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setAuthenticationRequired(false)
        }
        return builder.build()
    }

    private fun manager(context: Context): NotificationManager? {
        runCatching { RiffetHost.notifier } // ensure channels exist
        return context.applicationContext.getSystemService(NotificationManager::class.java)
    }

    fun showWaiting(context: Context) {
        val mgr = manager(context) ?: return
        val loc = localized(context)
        mgr.cancel(READY_ID)
        val n = Notification.Builder(loc, CHANNEL_TURNS)
            .setSmallIcon(riffet.shared.R.drawable.ic_stat_riffet)
            .setContentTitle(loc.getString(riffet.shared.R.string.host_wireless_notif_waiting_title))
            .setContentText(loc.getString(riffet.shared.R.string.host_wireless_notif_waiting_body))
            .setGroup(GROUP_WIRELESS_PAIR)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
        mgr.notify(WAITING_ID, n)
    }

    fun showReadyToReply(context: Context, port: Int) {
        val mgr = manager(context) ?: return
        val loc = localized(context)
        // Cancel the waiting slot and post a fresh IMPORTANCE_HIGH non-ongoing notification so OEM
        // shades (ColorOS / One UI) expand the RemoteInput action immediately as a heads-up banner.
        mgr.cancel(WAITING_ID)
        mgr.cancel(READY_ID)
        val body = loc.getString(riffet.shared.R.string.host_wireless_notif_found_body)
        val n = Notification.Builder(loc, CHANNEL_ATTENTION)
            .setSmallIcon(riffet.shared.R.drawable.ic_stat_riffet)
            .setContentTitle(loc.getString(riffet.shared.R.string.host_wireless_notif_found_title))
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setGroup(GROUP_WIRELESS_PAIR)
            .setSortKey("0")
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
            .addAction(replyAction(context, port))
            .setOngoing(false)
            .setAutoCancel(false)
            .build()
        mgr.notify(READY_ID, n)
    }

    fun showPaired(context: Context) {
        val mgr = manager(context) ?: return
        val loc = localized(context)
        mgr.cancel(WAITING_ID)
        val n = Notification.Builder(loc, CHANNEL_ATTENTION)
            .setSmallIcon(riffet.shared.R.drawable.ic_stat_riffet)
            .setContentTitle(loc.getString(riffet.shared.R.string.host_wireless_notif_paired_title))
            .setContentText(loc.getString(riffet.shared.R.string.host_wireless_notif_paired_body))
            .setContentIntent(openAppIntent(context))
            .setGroup(GROUP_WIRELESS_PAIR)
            .setAutoCancel(true)
            .setOngoing(false)
            .build()
        mgr.notify(READY_ID, n)
    }

    fun showFailed(context: Context, port: Int?, reason: String) {
        val mgr = manager(context) ?: return
        val loc = localized(context)
        mgr.cancel(WAITING_ID)
        val builder = Notification.Builder(loc, CHANNEL_ATTENTION)
            .setSmallIcon(riffet.shared.R.drawable.ic_stat_riffet)
            .setContentTitle(loc.getString(riffet.shared.R.string.host_wireless_notif_failed_title))
            .setContentText(reason)
            .setStyle(Notification.BigTextStyle().bigText(reason))
            .setGroup(GROUP_WIRELESS_PAIR)
            .setAutoCancel(true)
            .setOngoing(false)
        if (port != null && port in 1..65535) {
            builder.addAction(replyAction(context, port))
        }
        mgr.notify(READY_ID, builder.build())
    }

    fun cancel(context: Context) {
        val mgr = context.applicationContext.getSystemService(NotificationManager::class.java) ?: return
        mgr.cancel(WAITING_ID)
        mgr.cancel(READY_ID)
    }
}

/** Handles the 6-digit pairing code typed directly into [WirelessPairingNotifier]'s shade reply box. */
class WirelessPairingReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != WirelessPairingNotifier.ACTION_SUBMIT_CODE) return
        val raw = RemoteInput.getResultsFromIntent(intent)
            ?.getCharSequence(WirelessPairingNotifier.REMOTE_INPUT_KEY)
            ?.toString()
            .orEmpty()
        val digits = raw.filter(Char::isDigit)
        val port = intent.getIntExtra(WirelessPairingNotifier.EXTRA_PORT, 0)
            .takeIf { it in 1..65535 }
            ?: WirelessAdbBootstrap.state.value.pairingEndpoint?.port
            ?: 0

        if (digits.length != 6 || port !in 1..65535) {
            val loc = AppLanguages.localize(context.applicationContext)
            WirelessPairingNotifier.showFailed(
                context,
                port.takeIf { it in 1..65535 },
                loc.getString(riffet.shared.R.string.host_wireless_err_bad_code),
            )
            return
        }

        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val result = WirelessAdbBootstrap.pairWithCode(context.applicationContext, port, digits)
                if (result.isSuccess) {
                    WirelessPairingNotifier.showPaired(context.applicationContext)
                } else {
                    val msg = result.exceptionOrNull()?.message
                        ?: AppLanguages.localize(context.applicationContext)
                            .getString(riffet.shared.R.string.host_wireless_err_failed)
                    WirelessPairingNotifier.showFailed(context.applicationContext, port, msg)
                }
            } catch (e: Throwable) {
                AppLog.log("t2-wireless", "notification pairing failed: ${e.message}")
            } finally {
                pending.finish()
            }
        }
    }
}
