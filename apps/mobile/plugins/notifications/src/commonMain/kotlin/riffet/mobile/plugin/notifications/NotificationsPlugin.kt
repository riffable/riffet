package riffet.mobile.plugin.notifications

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import riffet.mobile.plugin.DeviceEventEnvelope
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.MobilePlugin
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.MobilePluginManifest
import riffet.mobile.plugin.NotificationSignal
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PluginStorage
import riffet.mobile.plugin.PostedNotification

private val NotifJson = Json { ignoreUnknownKeys = true; encodeDefaults = true }

/** A declarative notification -> server trigger rule (approved locally on-device before firing). */
@Serializable
data class NotificationTriggerRule(
    val id: String,
    val name: String,
    val packageIds: List<String> = emptyList(),
    val keyword: String? = null,
    val titleContains: String? = null,
    val sessionId: String? = null,
    val cooldownMs: Long = 10_000L,
    val approvedByOwner: Boolean = false,
    val enabled: Boolean = false,
)

/** Extracts 4..8 digit verification codes from notification text without leaking surrounding secrets. */
object OtpExtractor {
    private val OTP_CONTEXT = Regex("(验证码|校验码|动态码|安全码|code|otp|verification|pin)", RegexOption.IGNORE_CASE)
    private val DIGITS = Regex("(?<!\\d)(\\d{4,8})(?!\\d)")

    fun extract(title: String?, text: String?): String? {
        val combined = listOfNotNull(title, text).joinToString(" ").trim()
        if (combined.isEmpty() || !OTP_CONTEXT.containsMatchIn(combined)) return null
        return DIGITS.find(combined)?.groupValues?.getOrNull(1)
    }
}

/**
 * Headless notification hub plugin (`riffet.mobile.notifications`):
 * - Reads active notifications (skipping blocked banking/payment apps via host `SafetyGate`);
 * - Extracts OTP codes cleanly without opening SMS/IM apps;
 * - Sends background `RemoteInput` direct replies (strictly limited to owner-approved reply packages);
 * - Pushes owner-approved notification trigger events proactively to the Riffet server via `EventPushPort`.
 */
class NotificationsPlugin(
    private val externalScope: CoroutineScope? = null,
) : MobilePlugin {

    override val manifest: MobilePluginManifest = MobilePluginManifest(
        id = PLUGIN_ID,
        name = "通知与快捷回复",
        version = "0.1.0",
        defaultEnabled = false,
        permissions = setOf(
            HostPermission.NOTIFICATIONS_READ,
            HostPermission.NOTIFICATIONS_REPLY,
            HostPermission.EVENT_PUSH,
            HostPermission.SERVER_BRIDGE,
            HostPermission.STORAGE,
        ),
        ops = setOf(
            OP_LIST,
            OP_EXTRACT_OTP,
            OP_REPLY,
            OP_DISMISS,
            OP_TRIGGERS_LIST,
            OP_TRIGGERS_PROPOSE,
        ),
    )

    private var host: MobilePluginHost? = null
    private var storage: PluginStorage? = null
    private var ownedScope: CoroutineScope? = null
    private var collectorJob: Job? = null

    private var triggers: List<NotificationTriggerRule> = emptyList()
    private val replyAllowlist: MutableSet<String> = mutableSetOf()
    private val lastFiredMs: MutableMap<String, Long> = mutableMapOf()

    fun attachStorage(store: PluginStorage) {
        storage = store
        loadFrom(store)
    }

    override suspend fun onActivate(host: MobilePluginHost) {
        this.host = host
        this.storage = host.storage
        loadFrom(host.storage)
        val port = host.notifications
        if (port != null) {
            val scope = externalScope ?: CoroutineScope(SupervisorJob() + Dispatchers.Default)
            ownedScope = if (externalScope == null) scope else null
            collectorJob = scope.launch {
                port.events.collect { signal -> handleNotificationSignal(signal) }
            }
        }
        host.log("notifications plugin activated (${triggers.size} triggers, ${replyAllowlist.size} reply packages)")
    }

    override suspend fun onDeactivate() {
        collectorJob?.cancel()
        collectorJob = null
        ownedScope?.cancel()
        ownedScope = null
        host = null
    }

    // ---- On-device owner approval seams --------------------------------------------------------

    fun setReplyAllowlist(packages: Set<String>) {
        replyAllowlist.clear()
        replyAllowlist.addAll(packages.mapNotNull { it.trim().takeIf(String::isNotEmpty) })
        (host?.storage ?: storage)?.putString(KEY_REPLY_ALLOWLIST, NotifJson.encodeToString(replyAllowlist.sorted()))
    }

    fun getReplyAllowlist(): Set<String> = replyAllowlist.toSet()

    fun approveTrigger(triggerId: String, enabled: Boolean): NotificationTriggerRule? {
        val store = host?.storage ?: storage ?: return null
        val cur = triggers.firstOrNull { it.id == triggerId } ?: return null
        val updated = cur.copy(approvedByOwner = true, enabled = enabled)
        triggers = triggers.map { if (it.id == triggerId) updated else it }
        store.putString(KEY_TRIGGERS, NotifJson.encodeToString(triggers))
        return updated
    }

    fun currentTriggers(): List<NotificationTriggerRule> = triggers

    // ---- Proactive trigger pipeline (Phone -> Server) ------------------------------------------

    internal suspend fun handleNotificationSignal(signal: NotificationSignal) {
        val h = host ?: return
        if (signal !is NotificationSignal.Posted) return
        val n = signal.notification
        if (!h.safety.checkAction(n.packageName, null).allowed) return
        val push = h.eventPush ?: return
        val now = h.clockMs()

        for (rule in triggers) {
            if (!rule.approvedByOwner || !rule.enabled) continue
            if (rule.packageIds.isNotEmpty() && n.packageName !in rule.packageIds) continue
            if (!rule.titleContains.isNullOrBlank() && !(n.title.orEmpty().contains(rule.titleContains, ignoreCase = true))) continue
            if (!rule.keyword.isNullOrBlank()) {
                val hay = "${n.title.orEmpty()} ${n.text.orEmpty()}"
                if (!hay.contains(rule.keyword, ignoreCase = true)) continue
            }
            val prev = lastFiredMs[rule.id] ?: 0L
            if (now - prev < rule.cooldownMs.coerceAtLeast(1000L)) continue

            lastFiredMs[rule.id] = now
            val payload = buildJsonObject {
                put("triggerId", rule.id)
                put("triggerName", rule.name)
                put("key", n.key)
                put("packageName", n.packageName)
                n.title?.let { put("title", it.take(120)) }
                n.text?.let { put("text", it.take(400)) }
                put("canDirectReply", n.canDirectReply)
                put("postedAtMs", n.postedAtMs)
            }
            push.push(
                DeviceEventEnvelope(
                    pluginId = PLUGIN_ID,
                    kind = "notification.trigger",
                    payload = payload,
                    sessionId = rule.sessionId,
                    createdAtMs = now,
                ),
            )
        }
    }

    // ---- Remote ops ----------------------------------------------------------------------------

    override suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult {
        val h = host ?: return PluginCallResult.Error("DEVICE_FAILED", "notifications plugin is not activated")
        return when (ctx.op) {
            OP_LIST -> listOp(h, ctx.args)
            OP_EXTRACT_OTP -> extractOtpOp(h, ctx.args)
            OP_REPLY -> replyOp(h, ctx.args)
            OP_DISMISS -> dismissOp(h, ctx.args)
            OP_TRIGGERS_LIST -> triggersListOp()
            OP_TRIGGERS_PROPOSE -> triggersProposeOp(h, ctx.args)
            else -> PluginCallResult.Error("UNKNOWN_OP", "Operation '${ctx.op}' is not supported by $PLUGIN_ID")
        }
    }

    private suspend fun listOp(h: MobilePluginHost, args: JsonObject): PluginCallResult {
        val port = h.notifications?.takeIf { it.available }
            ?: return PluginCallResult.Error("DEVICE_CAPABILITY_MISSING", "Notification listener permission is not enabled on this device")
        val pkgFilter = args.str("packageName")
        val query = args.str("query")
        val limit = (args.int("limit") ?: 30).coerceIn(1, 100)
        val filtered = port.activeNotifications()
            .filter { n -> h.safety.checkAction(n.packageName, null).allowed }
            .filter { n -> pkgFilter == null || n.packageName == pkgFilter }
            .filter { n -> query == null || "${n.title.orEmpty()} ${n.text.orEmpty()}".contains(query, ignoreCase = true) }
            .sortedByDescending { it.postedAtMs }
            .take(limit)
        return PluginCallResult.Ok(
            buildJsonObject {
                put("count", filtered.size)
                put("notifications", JsonArray(filtered.map { NotifJson.encodeToJsonElement(PostedNotification.serializer(), it) }))
            },
        )
    }

    private suspend fun extractOtpOp(h: MobilePluginHost, args: JsonObject): PluginCallResult {
        val port = h.notifications?.takeIf { it.available }
            ?: return PluginCallResult.Error("DEVICE_CAPABILITY_MISSING", "Notification listener permission is not enabled on this device")
        val maxAgeMs = (args.long("maxAgeMs") ?: 300_000L).coerceIn(5_000L, 3_600_000L)
        val now = h.clockMs()
        val match = port.activeNotifications()
            .filter { n -> h.safety.checkAction(n.packageName, null).allowed }
            .filter { n -> n.postedAtMs == 0L || now - n.postedAtMs <= maxAgeMs }
            .sortedByDescending { it.postedAtMs }
            .firstNotNullOfOrNull { n ->
                OtpExtractor.extract(n.title, n.text)?.let { code -> Triple(code, n.packageName, n.postedAtMs) }
            }
        return PluginCallResult.Ok(
            buildJsonObject {
                put("found", match != null)
                if (match != null) {
                    put("code", match.first)
                    put("packageName", match.second)
                    put("postedAtMs", match.third)
                }
            },
        )
    }

    private suspend fun replyOp(h: MobilePluginHost, args: JsonObject): PluginCallResult {
        val port = h.notifications?.takeIf { it.available }
            ?: return PluginCallResult.Error("DEVICE_CAPABILITY_MISSING", "Notification listener permission is not enabled on this device")
        val key = args.str("key") ?: return PluginCallResult.Error("INVALID_ARGUMENT", "key is required")
        val text = args.str("text") ?: return PluginCallResult.Error("INVALID_ARGUMENT", "text is required")
        if (text.length > 2000) return PluginCallResult.Error("INVALID_ARGUMENT", "text exceeds 2000 characters")

        val target = port.activeNotifications().firstOrNull { it.key == key }
            ?: return PluginCallResult.Error("DEVICE_FAILED", "Notification '$key' is no longer active")
        if (!target.canDirectReply) {
            return PluginCallResult.Error("DEVICE_FAILED", "Notification '$key' does not support direct reply")
        }
        val verdict = h.safety.checkAction(target.packageName, null)
        if (!verdict.allowed) {
            return PluginCallResult.Error(verdict.code ?: "DEVICE_NOT_ALLOWED", verdict.reason ?: "Blocked by safety kernel")
        }
        if (target.packageName !in replyAllowlist) {
            return PluginCallResult.Error(
                "DEVICE_NOT_ALLOWED",
                "Direct reply to ${target.packageName} requires owner approval in Riffet device settings",
            )
        }
        val result = port.reply(key, text)
        return if (result.ok) {
            PluginCallResult.Ok(buildJsonObject { put("replied", true); put("packageName", target.packageName) })
        } else {
            PluginCallResult.Error(result.code ?: "DEVICE_FAILED", result.message ?: "Direct reply failed")
        }
    }

    private suspend fun dismissOp(h: MobilePluginHost, args: JsonObject): PluginCallResult {
        val port = h.notifications?.takeIf { it.available }
            ?: return PluginCallResult.Error("DEVICE_CAPABILITY_MISSING", "Notification listener permission is not enabled on this device")
        val key = args.str("key") ?: return PluginCallResult.Error("INVALID_ARGUMENT", "key is required")
        val target = port.activeNotifications().firstOrNull { it.key == key }
            ?: return PluginCallResult.Error("DEVICE_FAILED", "Notification '$key' is no longer active")
        val verdict = h.safety.checkAction(target.packageName, null)
        if (!verdict.allowed) {
            return PluginCallResult.Error(verdict.code ?: "DEVICE_NOT_ALLOWED", verdict.reason ?: "Blocked by safety kernel")
        }
        val result = port.dismiss(key)
        return if (result.ok) {
            PluginCallResult.Ok(buildJsonObject { put("dismissed", true); put("key", key) })
        } else {
            PluginCallResult.Error(result.code ?: "DEVICE_FAILED", result.message ?: "Dismiss failed")
        }
    }

    private fun triggersListOp(): PluginCallResult = PluginCallResult.Ok(
        buildJsonObject {
            put("count", triggers.size)
            put("triggers", JsonArray(triggers.map { NotifJson.encodeToJsonElement(NotificationTriggerRule.serializer(), it) }))
            putJsonArray("replyAllowlist") { replyAllowlist.sorted().forEach { add(JsonPrimitive(it)) } }
        },
    )

    private fun triggersProposeOp(h: MobilePluginHost, args: JsonObject): PluginCallResult {
        val draft = args["trigger"] as? JsonObject ?: args
        val id = draft.str("id") ?: "notif-trigger-${h.clockMs()}"
        if (triggers.any { it.id == id && it.approvedByOwner }) {
            return PluginCallResult.Error("RULE_APPROVED_PROTECTED", "Cannot overwrite approved trigger '$id'")
        }
        val name = draft.str("name") ?: id
        val pkgIds = (draft["packageIds"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank) }
            .orEmpty()
        val rule = NotificationTriggerRule(
            id = id,
            name = name,
            packageIds = pkgIds,
            keyword = draft.str("keyword"),
            titleContains = draft.str("titleContains"),
            sessionId = draft.str("sessionId"),
            cooldownMs = (draft.long("cooldownMs") ?: 10_000L).coerceIn(1_000L, 3_600_000L),
            approvedByOwner = false,
            enabled = false,
        )
        triggers = triggers.filterNot { it.id == id } + rule
        h.storage.putString(KEY_TRIGGERS, NotifJson.encodeToString(triggers))
        return PluginCallResult.Ok(
            buildJsonObject {
                put("id", rule.id)
                put("approvedByOwner", false)
                put("enabled", false)
            },
        )
    }

    private fun loadFrom(store: PluginStorage) {
        store.getString(KEY_TRIGGERS)?.let { raw ->
            triggers = runCatching { NotifJson.decodeFromString<List<NotificationTriggerRule>>(raw) }.getOrDefault(emptyList())
        }
        store.getString(KEY_REPLY_ALLOWLIST)?.let { raw ->
            replyAllowlist.clear()
            runCatching { NotifJson.decodeFromString<List<String>>(raw) }.getOrDefault(emptyList()).forEach { replyAllowlist += it }
        }
    }

    private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull
    private fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull

    companion object {
        const val PLUGIN_ID = "riffet.mobile.notifications"
        const val OP_LIST = "list"
        const val OP_EXTRACT_OTP = "extract_otp"
        const val OP_REPLY = "reply"
        const val OP_DISMISS = "dismiss"
        const val OP_TRIGGERS_LIST = "triggers.list"
        const val OP_TRIGGERS_PROPOSE = "triggers.propose"

        private const val KEY_TRIGGERS = "notifications.triggers"
        private const val KEY_REPLY_ALLOWLIST = "notifications.replyAllowlist"
    }
}
