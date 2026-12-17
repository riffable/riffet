package riffet.android

import android.app.Notification
import android.app.RemoteInput
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import riffet.contracts.DeviceErrorCode
import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.NotificationSignal
import riffet.mobile.plugin.PostedNotification
import riffet.shared.AppLog
import java.util.concurrent.ConcurrentHashMap

/**
 * Optional Android [NotificationListenerService] (docs/MOBILE-PLUGINS.md §1.4):
 * reads status-bar notifications for `:plugins:notifications`, suppresses blocked apps via host
 * safety rules, and executes background [RemoteInput] direct replies without waking the screen.
 */
class RiffetNotificationListenerService : NotificationListenerService() {

    private data class ReplyHandle(
        val action: Notification.Action,
        val remoteInput: RemoteInput,
    )

    private val replyHandles = ConcurrentHashMap<String, ReplyHandle>()

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        AppLog.log(TAG, "notification listener connected")
        runCatching {
            activeNotifications?.forEach { indexReplyHandle(it) }
        }
        MobilePluginManager.syncServiceState()
    }

    override fun onListenerDisconnected() {
        if (instance === this) instance = null
        replyHandles.clear()
        AppLog.log(TAG, "notification listener disconnected")
        MobilePluginManager.syncServiceState()
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null || sbn.packageName == packageName) return
        val posted = toPosted(sbn)
        indexReplyHandle(sbn)
        if (_events.subscriptionCount.value > 0) {
            _events.tryEmit(NotificationSignal.Posted(posted, SystemClock.uptimeMillis()))
        }
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        if (sbn == null || sbn.packageName == packageName) return
        replyHandles.remove(sbn.key)
        if (_events.subscriptionCount.value > 0) {
            _events.tryEmit(NotificationSignal.Removed(sbn.key, sbn.packageName, SystemClock.uptimeMillis()))
        }
    }

    fun snapshotActive(): List<PostedNotification> = runCatching {
        activeNotifications
            ?.filter { it.packageName != packageName }
            ?.map { sbn ->
                indexReplyHandle(sbn)
                toPosted(sbn)
            }
            .orEmpty()
    }.getOrDefault(emptyList())

    fun sendDirectReply(key: String, text: String): ActResult {
        val handle = replyHandles[key] ?: run {
            activeNotifications?.firstOrNull { it.key == key }?.let { indexReplyHandle(it) }
            replyHandles[key]
        } ?: return ActResult.failure(DeviceErrorCode.FAILED, "No direct-reply RemoteInput for notification '$key'")

        val intent = Intent()
        val bundle = Bundle().apply { putCharSequence(handle.remoteInput.resultKey, text) }
        RemoteInput.addResultsToIntent(arrayOf(handle.remoteInput), intent, bundle)
        return runCatching {
            handle.action.actionIntent.send(this, 0, intent)
            ActResult.success()
        }.getOrElse { err ->
            ActResult.failure(DeviceErrorCode.FAILED, "RemoteInput send failed: ${err.message}")
        }
    }

    fun dismissNotification(key: String): ActResult = runCatching {
        cancelNotification(key)
        replyHandles.remove(key)
        ActResult.success()
    }.getOrElse { err ->
        ActResult.failure(DeviceErrorCode.FAILED, "Dismiss failed: ${err.message}")
    }

    private fun indexReplyHandle(sbn: StatusBarNotification) {
        val actions = sbn.notification?.actions ?: return
        for (action in actions) {
            val input = action.remoteInputs?.firstOrNull() ?: continue
            if (action.actionIntent != null) {
                replyHandles[sbn.key] = ReplyHandle(action, input)
                return
            }
        }
    }

    private fun toPosted(sbn: StatusBarNotification): PostedNotification {
        val n = sbn.notification
        val extras = n?.extras
        val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
        val text = (extras?.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: extras?.getCharSequence(Notification.EXTRA_TEXT))?.toString()
        val sub = extras?.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()
        val actions = n?.actions.orEmpty()
        val canReply = actions.any { !it.remoteInputs.isNullOrEmpty() && it.actionIntent != null }
        return PostedNotification(
            key = sbn.key,
            packageName = sbn.packageName,
            title = title,
            text = text,
            subText = sub,
            category = n?.category,
            postedAtMs = sbn.postTime,
            ongoing = sbn.isOngoing,
            canDirectReply = canReply,
            actionTitles = actions.mapNotNull { it.title?.toString()?.takeIf(String::isNotBlank) },
        )
    }

    companion object {
        private const val TAG = "notif-listener"

        @Volatile
        var instance: RiffetNotificationListenerService? = null
            private set

        private val _events = MutableSharedFlow<NotificationSignal>(
            extraBufferCapacity = 64,
            onBufferOverflow = BufferOverflow.DROP_OLDEST,
        )
        val events: SharedFlow<NotificationSignal> = _events.asSharedFlow()

        fun isPermissionGranted(context: Context): Boolean {
            val flat = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners").orEmpty()
            val expected = ComponentName(context, RiffetNotificationListenerService::class.java).flattenToString()
            return flat.split(':').any { it.equals(expected, ignoreCase = true) }
        }
    }
}
