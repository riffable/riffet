package riffet.mobile.plugin

import kotlinx.coroutines.flow.SharedFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/**
 * A live system notification visible to the host's optional `NotificationListenerService`.
 * Sensitive notification text stays on-device unless a plugin explicitly forwards a filtered event.
 */
@Serializable
data class PostedNotification(
    val key: String,
    val packageName: String,
    val title: String? = null,
    val text: String? = null,
    val subText: String? = null,
    val category: String? = null,
    val postedAtMs: Long = 0L,
    val ongoing: Boolean = false,
    /** True when the notification exposes an Android `RemoteInput` direct-reply action. */
    val canDirectReply: Boolean = false,
    /** Labels of available action buttons (e.g. "回复", "标记已读"). */
    val actionTitles: List<String> = emptyList(),
)

/** Notification lifecycle signals emitted when `NotificationListenerService` is bound. */
sealed interface NotificationSignal {
    val timestampMs: Long

    data class Posted(
        val notification: PostedNotification,
        override val timestampMs: Long,
    ) : NotificationSignal

    data class Removed(
        val key: String,
        val packageName: String,
        override val timestampMs: Long,
    ) : NotificationSignal
}

/**
 * Host port wrapping Android's optional `NotificationListenerService` (docs/MOBILE-PLUGINS.md §1.4).
 * Lets plugins read/filter notifications, dismiss noise, and send background `RemoteInput` replies
 * without waking the screen or simulating taps.
 */
interface NotificationPort {
    val available: Boolean
    val events: SharedFlow<NotificationSignal>

    /** Current active status-bar notifications (empty when permission is not granted). */
    suspend fun activeNotifications(): List<PostedNotification>

    /** Sends a direct reply through the notification's `RemoteInput` action (no UI/screen needed). */
    suspend fun reply(key: String, text: String): ActResult

    /** Dismisses a single cancelable notification by [key]. */
    suspend fun dismiss(key: String): ActResult
}

/**
 * Proactive Phone -> Server push channel for device triggers, floating-capsule snapshots,
 * and filtered notification alerts. Reuses the paired device's authenticated channel.
 */
@Serializable
data class DeviceEventEnvelope(
    val pluginId: String,
    val kind: String,
    val payload: JsonObject = JsonObject(emptyMap()),
    val sessionId: String? = null,
    val createdAtMs: Long = 0L,
)

interface EventPushPort {
    /** Sends a structured event to the paired Riffet server; returns true when accepted. */
    suspend fun push(event: DeviceEventEnvelope): Boolean
}
