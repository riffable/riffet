package riffet.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import riffet.shared.AppLog
import riffet.ui.voice.VoiceCallForegroundBridge

private const val CALL_CHANNEL_ID = "riffet_voice_call"
private const val CALL_NOTIFICATION_ID = 4339
private const val CALL_TAG = "VoiceCallService"

/**
 * Microphone-typed foreground service keeping explicit hands-free `Call` sessions alive while the
 * screen locks or the app briefly backgrounds (`docs/design/full-duplex-voice.md` §4).
 *
 * Promotes to foreground inside `onCreate()` (matching `RiffetSyncService`) so a fast `stopService`
 * race can never trigger `ForegroundServiceDidNotStartInTimeException` on Android 12–16.
 */
class VoiceCallService : Service() {
    private var promoted = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        promoted = promote()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP || !promoted) {
            stopSelf()
            return START_NOT_STICKY
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        AppLog.log(CALL_TAG, "fgs timed out type=$fgsType")
        stopSelf()
    }

    override fun onDestroy() {
        synchronized(stateLock) { started = false }
        if (promoted) {
            runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        }
        promoted = false
        super.onDestroy()
    }

    private fun promote(): Boolean {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            AppLog.log(CALL_TAG, "skip foreground: missing RECORD_AUDIO")
            stopSelf()
            return false
        }
        return try {
            val notification = buildNotification()
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(CALL_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else {
                startForeground(CALL_NOTIFICATION_ID, notification)
            }
            true
        } catch (error: Throwable) {
            AppLog.log(CALL_TAG, "startForeground refused: ${error::class.simpleName} ${error.message}")
            stopSelf()
            false
        }
    }

    private fun buildNotification(): Notification {
        if (Build.VERSION.SDK_INT >= 26) {
            val manager = getSystemService(NotificationManager::class.java)
            if (manager?.getNotificationChannel(CALL_CHANNEL_ID) == null) {
                val channel = NotificationChannel(
                    CALL_CHANNEL_ID,
                    getString(R.string.voice_call_channel),
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    setShowBadge(false)
                }
                manager?.createNotificationChannel(channel)
            }
        }
        val openIntent = Intent(this, RiffetActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            Notification.Builder(this, CALL_CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setSmallIcon(riffet.shared.R.drawable.ic_stat_riffet)
            .setContentTitle(getString(R.string.voice_call_active))
            .setOngoing(true)
            .setContentIntent(openPending)
            .build()
    }

    companion object {
        private const val ACTION_START = "riffet.android.voice.START"
        private const val ACTION_STOP = "riffet.android.voice.STOP"
        private val stateLock = Any()
        @Volatile private var started = false

        fun install() {
            VoiceCallForegroundBridge.setActive = { context, active ->
                synchronized(stateLock) {
                    runCatching {
                        if (active) {
                            if (!started && context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                                val intent = Intent(context, VoiceCallService::class.java).apply { action = ACTION_START }
                                started = true
                                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
                                else context.startService(intent)
                            }
                        } else if (started) {
                            started = false
                            context.stopService(Intent(context, VoiceCallService::class.java))
                        }
                    }.onFailure {
                        started = false
                        AppLog.log(CALL_TAG, "service transition($active) failed: ${it::class.simpleName} ${it.message}")
                    }
                }
            }
        }
    }
}
