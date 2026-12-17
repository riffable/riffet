package riffet.mobile.plugin.notifications

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.Actuator
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.DeviceEventEnvelope
import riffet.mobile.plugin.EventPushPort
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.NodeQueryPort
import riffet.mobile.plugin.NotificationPort
import riffet.mobile.plugin.NotificationSignal
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PluginStorage
import riffet.mobile.plugin.PostedNotification
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.RoiChangeOutcome
import riffet.mobile.plugin.SafetyGate
import riffet.mobile.plugin.SafetyVerdict
import riffet.mobile.plugin.ScreenArbiter
import riffet.mobile.plugin.SettleMode
import riffet.mobile.plugin.SignalBus
import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot
import riffet.mobile.plugin.VisionPipe
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NotificationsPluginTest {

    private class FakeNotifPort : NotificationPort {
        override var available: Boolean = true
        val flow = MutableSharedFlow<NotificationSignal>(extraBufferCapacity = 16)
        override val events: SharedFlow<NotificationSignal> = flow
        val items = mutableListOf<PostedNotification>()
        val replies = mutableListOf<Pair<String, String>>()
        val dismissed = mutableListOf<String>()
        override suspend fun activeNotifications(): List<PostedNotification> = items.toList()
        override suspend fun reply(key: String, text: String): ActResult {
            replies += key to text
            return ActResult.success()
        }
        override suspend fun dismiss(key: String): ActResult {
            dismissed += key
            items.removeAll { it.key == key }
            return ActResult.success()
        }
    }

    private class FakePush : EventPushPort {
        val pushed = mutableListOf<DeviceEventEnvelope>()
        override suspend fun push(event: DeviceEventEnvelope): Boolean {
            pushed += event
            return true
        }
    }

    private class FakeStorage : PluginStorage {
        private val map = LinkedHashMap<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String?) { if (value == null) map.remove(key) else map[key] = value }
        override fun keys(): Set<String> = map.keys.toSet()
    }

    private fun fakeHost(
        notif: FakeNotifPort = FakeNotifPort(),
        push: FakePush = FakePush(),
        blocked: Set<String> = setOf("com.eg.android.AlipayGphone"),
        clock: () -> Long = { 10_000L },
    ): MobilePluginHost = object : MobilePluginHost {
        override val pluginId = NotificationsPlugin.PLUGIN_ID
        override val signals = object : SignalBus {
            override val signals = MutableSharedFlow<HostSignal>()
            override val currentPlace: StateFlow<ForegroundPlace?> = MutableStateFlow(null)
            override val locked: StateFlow<Boolean> = MutableStateFlow(false)
        }
        override val nodes = object : NodeQueryPort {
            override suspend fun findByViewId(viewId: String) = emptyList<UiNode>()
            override suspend fun findByText(text: String) = emptyList<UiNode>()
            override suspend fun captureActiveTree(maxNodes: Int, maxDepth: Int): UiTreeSnapshot? = null
        }
        override val vision = object : VisionPipe {
            override suspend fun capture(maxEdge: Int, includeJpeg: Boolean, includeLuma: Boolean): CapturedFrame? = null
            override suspend fun waitFrameStable(roi: RectNorm, maxChangedRatio: Double, stableMs: Long, pollIntervalMs: Long, timeoutMs: Long): CapturedFrame? = null
            override suspend fun waitRoiChange(baseline: GrayFrame?, rois: List<RectNorm>, minChangedRatio: Double, stableAfterChangeMs: Long, pollIntervalMs: Long, timeoutMs: Long) = RoiChangeOutcome(false)
        }
        override val actuator = object : Actuator {
            override suspend fun perform(op: ActuatorOp, settle: SettleMode, settleTimeoutMs: Long, settleRoi: RectNorm) = ActResult.success()
        }
        override val arbiter = ScreenArbiter()
        override val safety = object : SafetyGate {
            override fun checkAction(packageName: String?, activityName: String?, visibleTexts: Iterable<String>, targetLabel: String?): SafetyVerdict =
                if (packageName in blocked) SafetyVerdict.deny("DEVICE_NOT_ALLOWED", "blocked") else SafetyVerdict.OK
            override fun isStopped() = false
            override fun triggerEmergencyStop(reason: String) = Unit
        }
        override val storage = FakeStorage()
        override val notifications = notif
        override val eventPush = push
        override val clockMs = clock
        override fun log(message: String) = Unit
    }

    private fun ctx(op: String, args: kotlinx.serialization.json.JsonObject = buildJsonObject {}) =
        PluginCallContext("c1", "s1", op, args, Long.MAX_VALUE) { _, _, _, _, _ -> "f1" }

    @Test
    fun otpExtractorFindsCodesAndIgnoresNonOtpNumbers() {
        assertEquals("482910", OtpExtractor.extract("短信", "您的登录验证码是 482910，5分钟内有效"))
        assertEquals("7391", OtpExtractor.extract("GitHub", "Your verification code: 7391"))
        assertNull(OtpExtractor.extract("快递通知", "您有 123456 件包裹正在派送"))
    }

    @Test
    fun listFiltersBlockedAppsAndExtractOtpWorks() = runTest {
        val notif = FakeNotifPort()
        notif.items += PostedNotification("k-bank", "com.eg.android.AlipayGphone", "支付宝", "付款码 999999", postedAtMs = 9500L)
        notif.items += PostedNotification("k-sms", "com.android.mms", "短信", "【Riffet】验证码 528391", postedAtMs = 9000L, canDirectReply = true)

        val plugin = NotificationsPlugin()
        plugin.onActivate(fakeHost(notif = notif))

        val list = plugin.onRemoteCall(ctx("list")) as PluginCallResult.Ok
        assertEquals(1, (list.data["count"] as JsonPrimitive).content.toInt())
        assertFalse(list.data.toString().contains("AlipayGphone"))

        val otp = plugin.onRemoteCall(ctx("extract_otp")) as PluginCallResult.Ok
        assertEquals("528391", (otp.data["code"] as JsonPrimitive).content)
        plugin.onDeactivate()
    }

    @Test
    fun replyEnforcesOwnerAllowlistBeforeCallingRemoteInput() = runTest {
        val notif = FakeNotifPort()
        notif.items += PostedNotification("k-wx", "com.tencent.mm", "张三", "晚上吃饭吗", postedAtMs = 9900L, canDirectReply = true)

        val plugin = NotificationsPlugin()
        plugin.onActivate(fakeHost(notif = notif))

        // Unapproved package -> blocked
        val denied = plugin.onRemoteCall(ctx("reply", buildJsonObject { put("key", "k-wx"); put("text", "好呀") }))
        assertTrue(denied is PluginCallResult.Error)
        assertEquals("DEVICE_NOT_ALLOWED", (denied as PluginCallResult.Error).code)
        assertTrue(notif.replies.isEmpty())

        // Owner approves on device -> background RemoteInput reply succeeds
        plugin.setReplyAllowlist(setOf("com.tencent.mm"))
        val ok = plugin.onRemoteCall(ctx("reply", buildJsonObject { put("key", "k-wx"); put("text", "好呀") }))
        assertTrue(ok is PluginCallResult.Ok)
        assertEquals(listOf("k-wx" to "好呀"), notif.replies)
        plugin.onDeactivate()
    }

    @Test
    fun approvedTriggerPushesEventToServerWithCooldown() = runTest {
        var now = 10_000L
        val notif = FakeNotifPort()
        val push = FakePush()
        val plugin = NotificationsPlugin()
        plugin.onActivate(fakeHost(notif = notif, push = push, clock = { now }))

        // Propose draft trigger -> unapproved, must not fire
        val prop = plugin.onRemoteCall(
            ctx(
                "triggers.propose",
                buildJsonObject {
                    put("id", "alert-1")
                    put("name", "线上告警")
                    putJsonArray("packageIds") { add(JsonPrimitive("com.ss.android.lark")) }
                    put("keyword", "P0")
                    put("cooldownMs", 5000L)
                },
            ),
        )
        assertTrue(prop is PluginCallResult.Ok)

        val posted = PostedNotification("k1", "com.ss.android.lark", "监控群", "P0 服务延迟飙升", postedAtMs = now)
        plugin.handleNotificationSignal(NotificationSignal.Posted(posted, now))
        assertTrue(push.pushed.isEmpty())

        // Owner approves trigger -> fires once, cooldown suppresses immediate burst
        plugin.approveTrigger("alert-1", enabled = true)
        plugin.handleNotificationSignal(NotificationSignal.Posted(posted, now))
        assertEquals(1, push.pushed.size)
        assertEquals("notification.trigger", push.pushed.first().kind)

        now += 1000L
        plugin.handleNotificationSignal(NotificationSignal.Posted(posted, now))
        assertEquals(1, push.pushed.size)

        now += 6000L
        plugin.handleNotificationSignal(NotificationSignal.Posted(posted, now))
        assertEquals(2, push.pushed.size)
        plugin.onDeactivate()
    }
}
