package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.LeasePriority
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.RectNorm
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TurnGamePluginTest {
    private val json = Json { ignoreUnknownKeys = true }

    private fun args(raw: String): JsonObject = json.parseToJsonElement(raw).jsonObject

    private fun ctx(op: String, args: JsonObject, uploads: MutableList<UploadedFile>): PluginCallContext =
        PluginCallContext(
            callId = "call-1",
            sessionId = "sess-1",
            op = op,
            args = args,
            deadlineEpochMs = Long.MAX_VALUE,
        ) { name, mimeType, bytes, width, height ->
            uploads += UploadedFile(name, mimeType, bytes, width, height)
            "file-${uploads.size}"
        }

    private suspend fun activatedPlugin(
        initialPlace: riffet.mobile.plugin.ForegroundPlace? = riffet.mobile.plugin.ForegroundPlace(HS_PACKAGE, HS_ACTIVITY),
    ): Pair<TurnGamePlugin, FakeMobilePluginHost> {
        val host = FakeMobilePluginHost(initialPlace)
        val plugin = TurnGamePlugin()
        plugin.onActivate(host)
        return plugin to host
    }

    private fun PluginCallResult.data(): JsonObject =
        assertIs<PluginCallResult.Ok>(this).data

    private fun PluginCallResult.errorCode(): String =
        assertIs<PluginCallResult.Error>(this).code

    /** Uniform-luma frame (optionally repainted per pixel) with a tiny JPEG so uploads succeed. */
    private fun lumaFrame(
        width: Int = 32,
        height: Int = 18,
        fill: Int,
        paint: ((Int, Int) -> Int)? = null,
    ): CapturedFrame {
        val luma = ByteArray(width * height) { i ->
            val x = i % width
            val y = i / width
            (paint?.invoke(x, y) ?: fill).coerceIn(0, 255).toByte()
        }
        return CapturedFrame(
            jpegBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte()),
            width = width,
            height = height,
            luma = GrayFrame(width, height, luma, timestampMs = 1_700_000_000_000L),
            timestampMs = 1_700_000_000_000L,
        )
    }

    private fun JsonObject.rect(key: String): RectNorm =
        json.decodeFromJsonElement(RectNorm.serializer(), this[key]!!)

    // -- manifest / approval -----------------------------------------------------------------

    @Test
    fun `manifest declares exact id permissions ops and empty allowlist by default`() = runTest {
        val (plugin, _) = activatedPlugin()
        val m = plugin.manifest
        assertEquals("riffet.mobile.turn-game", m.id)
        assertEquals(
            setOf(
                riffet.mobile.plugin.HostPermission.EVENTS_READ,
                riffet.mobile.plugin.HostPermission.VISION_CAPTURE,
                riffet.mobile.plugin.HostPermission.ACT_GESTURE,
                riffet.mobile.plugin.HostPermission.APP_LAUNCH,
                riffet.mobile.plugin.HostPermission.SERVER_BRIDGE,
                riffet.mobile.plugin.HostPermission.STORAGE,
            ),
            m.permissions,
        )
        assertEquals(
            setOf("profiles.list", "profiles.upsert", "observe_board", "wait_turn", "play", "status"),
            m.ops,
        )
        assertEquals(AppScope.Allowlist(emptySet()), m.appScope)
        assertTrue(m.appScope.allows(HS_PACKAGE) == false)
    }

    @Test
    fun `setApprovedPackages updates live manifest scope and persists to storage`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        assertEquals(AppScope.Allowlist(setOf(HS_PACKAGE)), plugin.manifest.appScope)
        assertEquals(setOf(HS_PACKAGE), plugin.getApprovedPackages())
        assertTrue(host.storage.keys().any { it.startsWith("turngame.approvedPackages") })

        // A freshly activated plugin over the same host storage reloads the owner approval.
        val second = TurnGamePlugin()
        second.onActivate(host)
        assertEquals(setOf(HS_PACKAGE), second.getApprovedPackages())
    }

    @Test
    fun `setApprovedPackages before activation survives onActivate`() = runTest {
        val host = FakeMobilePluginHost(ForegroundPlace(HS_PACKAGE, HS_ACTIVITY))
        val plugin = TurnGamePlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE)) // owner approval can arrive before bind
        plugin.onActivate(host)
        assertEquals(setOf(HS_PACKAGE), plugin.getApprovedPackages())

        val result = plugin.onRemoteCall(ctx("observe_board", args("""{}"""), mutableListOf()))
        assertTrue(result is PluginCallResult.Ok)
    }

    @Test
    fun `profiles list exposes the three built-in templates`() = runTest {
        val (plugin, _) = activatedPlugin()
        val result = plugin.onRemoteCall(ctx("profiles.list", JsonObject(emptyMap()), mutableListOf()))
        val arr = result.data()["profiles"] as kotlinx.serialization.json.JsonArray
        val ids = arr.map { it.jsonObject["id"]!!.jsonPrimitive.content }
        assertEquals(listOf("hearthstone", "doudizhu", "mahjong"), ids)
    }

    @Test
    fun `profiles upsert persists custom coordinates and overrides built-in resolution`() = runTest {
        val (plugin, host) = activatedPlugin()
        val customRoi = """{"left":10,"top":20,"right":30,"bottom":40}"""
        val upsertArgs = args(
            """{"profile":{"id":"hearthstone","name":"HS custom","packageNames":["$HS_PACKAGE"],
               "orientation":"landscape","turnWatchRois":[$customRoi]}}""".trimIndent(),
        )
        val upsert = plugin.onRemoteCall(ctx("profiles.upsert", upsertArgs, mutableListOf()))
        assertEquals("hearthstone", upsert.data()["profileId"]!!.jsonPrimitive.content)
        assertTrue(host.storage.keys().any { it == "turngame.profile.hearthstone" })

        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val uploads = mutableListOf<UploadedFile>()
        val wait = plugin.onRemoteCall(
            ctx("wait_turn", args("""{"profileId":"hearthstone"}"""), uploads),
        )
        assertTrue(wait is PluginCallResult.Ok)
        // The custom ROI replaced the built-in watch region.
        val roiCall = host.vision.roiWaits.single()
        assertEquals(1, roiCall.rois.size)
        assertEquals(10, roiCall.rois.single().left)
        assertEquals(40, roiCall.rois.single().bottom)
    }

    // -- observe_board -----------------------------------------------------------------------

    @Test
    fun `observe_board captures caches baseline and uploads jpeg`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val uploads = mutableListOf<UploadedFile>()

        val result = plugin.onRemoteCall(
            ctx("observe_board", args("""{"maxEdge":512,"profileId":"hearthstone"}"""), uploads),
        )
        val data = result.data()
        assertEquals("file-1", data["fileId"]!!.jsonPrimitive.content)
        assertEquals(32, data["width"]!!.jsonPrimitive.int)
        assertEquals(18, data["height"]!!.jsonPrimitive.int)
        assertEquals(HS_PACKAGE, data["packageName"]!!.jsonPrimitive.content)
        assertEquals("hearthstone", data["profileId"]!!.jsonPrimitive.content)
        assertEquals(1_700_000_000_000L, data["timestampMs"]!!.jsonPrimitive.long)

        val capture = host.vision.captures.single()
        assertEquals(512, capture.maxEdge)
        assertTrue(capture.includeJpeg)
        assertEquals(1, uploads.size)
        assertEquals("image/jpeg", uploads.single().mimeType)
        assertTrue(uploads.single().bytes.isNotEmpty())

        // The cached baseline GrayFrame is handed to waitRoiChange on the next call.
        host.vision.roiOutcome = riffet.mobile.plugin.RoiChangeOutcome(changed = false, timedOut = true)
        plugin.onRemoteCall(ctx("wait_turn", args("""{"profileId":"hearthstone"}"""), mutableListOf()))
        val roiCall = host.vision.roiWaits.single()
        assertNotNull(roiCall.baseline)
        assertTrue(roiCall.baseline === host.vision.frame!!.luma)
    }

    // -- wait_turn ---------------------------------------------------------------------------

    @Test
    fun `wait_turn wakes on roi change and uploads the settled frame`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val changedFrame = testCapturedFrame(seed = 9, withJpeg = true)
        host.vision.roiOutcome = riffet.mobile.plugin.RoiChangeOutcome(
            changed = true,
            triggeredRoiIndex = 1,
            diffRatio = 0.183,
            frame = changedFrame,
            elapsedMs = 1240,
            timedOut = false,
        )
        val uploads = mutableListOf<UploadedFile>()
        val result = plugin.onRemoteCall(
            ctx(
                "wait_turn",
                args("""{"profileId":"hearthstone","minChangeRatio":0.1,"pollIntervalMs":250,"timeoutMs":8000}"""),
                uploads,
            ),
        )
        val d = result.data()
        assertTrue(d["changed"]!!.jsonPrimitive.boolean)
        assertEquals(1, d["triggeredRoiIndex"]!!.jsonPrimitive.int)
        assertEquals(0.183, d["diffRatio"]!!.jsonPrimitive.double, 1e-9)
        assertEquals(1240, d["elapsedMs"]!!.jsonPrimitive.long)
        assertFalse(d["timedOut"]!!.jsonPrimitive.boolean)
        assertEquals("file-1", d["fileId"]!!.jsonPrimitive.content)
        assertEquals(1, uploads.size)

        val call = host.vision.roiWaits.single()
        assertEquals(0.1, call.minChangedRatio, 1e-9)
        assertEquals(250, call.pollIntervalMs)
        assertEquals(8000, call.timeoutMs)
        // Default profile ROI list (end-turn button + hand).
        assertEquals(2, call.rois.size)
    }

    @Test
    fun `wait_turn reports timeout without error`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        host.vision.roiOutcome = riffet.mobile.plugin.RoiChangeOutcome(
            changed = false, elapsedMs = 30_000, timedOut = true,
        )
        val result = plugin.onRemoteCall(ctx("wait_turn", args("""{}"""), mutableListOf()))
        val d = result.data()
        assertFalse(d["changed"]!!.jsonPrimitive.boolean)
        assertTrue(d["timedOut"]!!.jsonPrimitive.boolean)
        assertEquals(30_000L, d["elapsedMs"]!!.jsonPrimitive.long)
    }

    @Test
    fun `wait_turn accepts explicit rois`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        plugin.onRemoteCall(
            ctx("wait_turn", args("""{"rois":[[100,100,200,200],[0,0,999,999]]}"""), mutableListOf()),
        )
        val rois = host.vision.roiWaits.single().rois
        assertEquals(2, rois.size)
        assertEquals(100, rois[0].left)
        assertEquals(200, rois[0].right)
    }

    // -- wait_turn lumaCondition -------------------------------------------------------------

    @Test
    fun `wait_turn lumaCondition above matches a lit ROI without calling waitRoiChange`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        host.vision.frame = lumaFrame(fill = 240)
        val uploads = mutableListOf<UploadedFile>()

        val result = plugin.onRemoteCall(
            ctx(
                "wait_turn",
                args(
                    """{"profileId":"hearthstone","pollIntervalMs":50,"timeoutMs":200,
                       "lumaCondition":{"roi":[852,388,978,612],"mode":"above","threshold":180}}""",
                ),
                uploads,
            ),
        )
        val d = result.data()
        assertTrue(d["changed"]!!.jsonPrimitive.boolean)
        assertTrue(d["lumaMatched"]!!.jsonPrimitive.boolean)
        assertEquals(240.0, d["lumaMean"]!!.jsonPrimitive.double, 1e-6)
        assertEquals("above", d["lumaMode"]!!.jsonPrimitive.content)
        assertEquals(180.0, d["lumaThreshold"]!!.jsonPrimitive.double, 1e-9)
        assertFalse(d["timedOut"]!!.jsonPrimitive.boolean)
        assertEquals("file-1", d["fileId"]!!.jsonPrimitive.content)
        // Geometry is echoed for the server's includeHandCrop auto-crops.
        assertEquals(GameProfiles.HEARTHSTONE.turnButtonRoi, d.rect("turnButtonRoi"))
        // The luma loop polls capture itself and never enters the host change waiter.
        assertTrue(host.vision.roiWaits.isEmpty())
        assertEquals(1, uploads.size)
    }

    @Test
    fun `wait_turn lumaCondition below matches a dark ROI`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        host.vision.frame = lumaFrame(fill = 10)

        val result = plugin.onRemoteCall(
            ctx(
                "wait_turn",
                args(
                    """{"pollIntervalMs":50,"timeoutMs":200,
                       "lumaCondition":{"roi":[0,0,999,999],"mode":"below","threshold":60}}""",
                ),
                mutableListOf(),
            ),
        )
        val d = result.data()
        assertTrue(d["changed"]!!.jsonPrimitive.boolean)
        assertTrue(d["lumaMatched"]!!.jsonPrimitive.boolean)
        assertEquals(10.0, d["lumaMean"]!!.jsonPrimitive.double, 1e-6)
        assertFalse(d["timedOut"]!!.jsonPrimitive.boolean)
    }

    @Test
    fun `wait_turn lumaCondition times out and reports the measured mean`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        host.vision.frame = lumaFrame(fill = 12)

        val result = plugin.onRemoteCall(
            ctx(
                "wait_turn",
                args(
                    """{"pollIntervalMs":50,"timeoutMs":150,"stableAfterChangeMs":0,
                       "lumaCondition":{"roi":[0,0,999,999],"mode":"above","threshold":180}}""",
                ),
                mutableListOf(),
            ),
        )
        val d = result.data()
        assertFalse(d["changed"]!!.jsonPrimitive.boolean)
        assertFalse(d["lumaMatched"]!!.jsonPrimitive.boolean)
        assertTrue(d["timedOut"]!!.jsonPrimitive.boolean)
        assertEquals(12.0, d["lumaMean"]!!.jsonPrimitive.double, 1e-6)
        assertTrue(host.vision.roiWaits.isEmpty())
    }

    @Test
    fun `wait_turn rejects malformed lumaCondition as invalid argument`() = runTest {
        val (plugin, _) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val result = plugin.onRemoteCall(
            ctx("wait_turn", args("""{"lumaCondition":{"roi":[0,0,1,1],"mode":"sideways","threshold":1}}"""), mutableListOf()),
        )
        assertEquals("INVALID_ARGUMENT", result.errorCode())
    }

    @Test
    fun `observe_board echoes profile hand board and turnButton rois`() = runTest {
        val (plugin, _) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val result = plugin.onRemoteCall(
            ctx("observe_board", args("""{"profileId":"hearthstone"}"""), mutableListOf()),
        )
        val d = result.data()
        assertEquals(GameProfiles.HEARTHSTONE.handRoi, d.rect("handRoi"))
        assertEquals(GameProfiles.HEARTHSTONE.boardRoi, d.rect("boardRoi"))
        assertEquals(GameProfiles.HEARTHSTONE.turnButtonRoi, d.rect("turnButtonRoi"))
    }

    // -- play --------------------------------------------------------------------------------

    @Test
    fun `play executes drag arc select-and-play and tap then frame-stable settle`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val ownerDuring = mutableListOf<String?>()
        val priorityDuring = mutableListOf<LeasePriority?>()
        var reflexBlockedDuringLease: Boolean? = null
        host.actuator.onPerform = {
            val (owner, priority) = host.arbiter.currentOwner()
            ownerDuring += owner
            priorityDuring += priority
            val reflexResult = host.arbiter.tryWithReflexSlot("reflex-rule") { "ran" }
            reflexBlockedDuringLease = reflexResult == null
        }

        val playArgs = args(
            """
            {"actions":[
              {"type":"drag_card","from":{"x":500,"y":850},"to":{"x":500,"y":300},"arcHeight":-80,"durationMs":380,"label":"play minion"},
              {"type":"select_and_play","cardPoints":[{"x":200,"y":900},{"x":300,"y":900}],"confirmPoint":{"x":870,"y":760},"tapDelayMs":0},
              {"type":"tap","point":{"x":905,"y":500},"holdMs":50,"label":"end turn"}
            ]}
            """.trimIndent(),
        )
        val uploads = mutableListOf<UploadedFile>()
        val result = plugin.onRemoteCall(ctx("play", playArgs, uploads))
        val d = result.data()
        assertEquals(3, d["executed"]!!.jsonPrimitive.int)
        assertEquals("frame_stable", d["settleMode"]!!.jsonPrimitive.content)
        assertEquals("file-1", d["fileId"]!!.jsonPrimitive.content)

        // Lease is held as FOREGROUND_EXCLUSIVE with obstacle clearing disabled for every op.
        assertTrue(ownerDuring.all { it == TurnGamePlugin.PLUGIN_ID })
        assertTrue(priorityDuring.all { it == LeasePriority.FOREGROUND_EXCLUSIVE })
        assertEquals(true, reflexBlockedDuringLease)
        val (afterOwner, _) = host.arbiter.currentOwner()
        assertNull(afterOwner)

        val ops = host.actuator.ops
        assertEquals(5, ops.size) // 1 drag + 2 card taps + 1 confirm + 1 tap
        val drag = assertIs<ActuatorOp.DragStroke>(ops[0])
        val stroke = drag.stroke
        assertEquals(11, stroke.points.size) // default 10 segments -> 11 points
        assertEquals(riffet.mobile.plugin.PointNorm(500, 850), stroke.points.first())
        assertEquals(riffet.mobile.plugin.PointNorm(500, 300), stroke.points.last())
        // Negative arc lifts the midpoint above the straight line.
        val mid = stroke.points[stroke.points.size / 2]
        val linearMidY = (850 + 300) / 2
        assertTrue(mid.y < linearMidY, "arc midpoint y=${mid.y} should be above linear $linearMidY")
        assertEquals(380L, stroke.durationMs)

        // SelectAndPlay: two card selections then confirm.
        assertIs<ActuatorOp.TapPoint>(ops[1]).let { assertEquals(riffet.mobile.plugin.PointNorm(200, 900), it.point) }
        assertIs<ActuatorOp.TapPoint>(ops[2]).let { assertEquals(riffet.mobile.plugin.PointNorm(300, 900), it.point) }
        assertIs<ActuatorOp.TapPoint>(ops[3]).let { assertEquals(riffet.mobile.plugin.PointNorm(870, 760), it.point) }
        // Final Tap with its holdMs.
        val endTurn = assertIs<ActuatorOp.TapPoint>(ops[4])
        assertEquals(riffet.mobile.plugin.PointNorm(905, 500), endTurn.point)
        assertEquals(50L, endTurn.holdMs)
        assertEquals("end turn", endTurn.targetLabel)

        // FRAME_STABLE settle ran once with the profile's default settle timeout.
        val stable = host.vision.stableWaits.single()
        assertEquals(2000L, stable.timeoutMs)
        assertEquals(1, uploads.size)
    }

    @Test
    fun `play delay settle sleeps then captures when requested`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val result = plugin.onRemoteCall(
            ctx(
                "play",
                args("""{"settleMode":"delay","settleTimeoutMs":10,"actions":[{"type":"tap","point":{"x":100,"y":100}}]}"""),
                mutableListOf(),
            ),
        )
        assertTrue(result is PluginCallResult.Ok)
        // DELAY mode captures a fresh frame after sleeping.
        assertTrue(host.vision.captures.any { it.includeJpeg })
    }

    @Test
    fun `play none settle with observeAfter false uploads nothing`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val uploads = mutableListOf<UploadedFile>()
        val result = plugin.onRemoteCall(
            ctx(
                "play",
                args("""{"settleMode":"none","observeAfter":false,"actions":[{"type":"tap","point":{"x":1,"y":1}}]}"""),
                uploads,
            ),
        )
        val d = result.data()
        assertEquals(1, d["executed"]!!.jsonPrimitive.int)
        assertTrue(d["fileId"] is kotlinx.serialization.json.JsonNull)
        assertTrue(uploads.isEmpty())
        assertTrue(host.vision.stableWaits.isEmpty())
    }

    @Test
    fun `play rejects malformed actions`() = runTest {
        val (plugin, _) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val result = plugin.onRemoteCall(ctx("play", args("""{"actions":[]}"""), mutableListOf()))
        assertEquals("INVALID_ARGUMENT", result.errorCode())
    }

    @Test
    fun `play rejects more than 64 actions at the edge`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val actions = (1..65).joinToString(",") { """{"type":"tap","point":{"x":1,"y":1}}""" }
        val result = plugin.onRemoteCall(
            ctx("play", args("""{"actions":[$actions]}"""), mutableListOf()),
        )
        assertEquals("INVALID_ARGUMENT", result.errorCode())
        // The hard cap fires before any gesture is dispatched.
        assertTrue(host.actuator.ops.isEmpty())
    }

    // -- security red lines ------------------------------------------------------------------

    @Test
    fun `unapproved foreground package is rejected before any capture or action`() = runTest {
        val host = FakeMobilePluginHost(ForegroundPlace("com.some.other.game", "MainActivity"))
        val plugin = TurnGamePlugin()
        plugin.onActivate(host)
        plugin.setApprovedPackages(setOf(HS_PACKAGE)) // hearthstone approved, but it is not foreground

        val observe = plugin.onRemoteCall(ctx("observe_board", args("""{}"""), mutableListOf()))
        assertEquals("DEVICE_NOT_ALLOWED", observe.errorCode())
        val wait = plugin.onRemoteCall(ctx("wait_turn", args("""{}"""), mutableListOf()))
        assertEquals("DEVICE_NOT_ALLOWED", wait.errorCode())
        val play = plugin.onRemoteCall(
            ctx("play", args("""{"actions":[{"type":"tap","point":{"x":1,"y":1}}]}"""), mutableListOf()),
        )
        assertEquals("DEVICE_NOT_ALLOWED", play.errorCode())

        assertTrue(host.vision.captures.isEmpty())
        assertTrue(host.vision.roiWaits.isEmpty())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `empty approval set denies even the matching package by default`() = runTest {
        val (plugin, host) = activatedPlugin() // no setApprovedPackages
        val result = plugin.onRemoteCall(ctx("observe_board", args("""{}"""), mutableListOf()))
        assertEquals("DEVICE_NOT_ALLOWED", result.errorCode())
        assertTrue(host.vision.captures.isEmpty())
    }

    @Test
    fun `payment overlay mid-play trips hard fuse and stops remaining actions`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        host.actuator.onPerform = { op ->
            // After the first tap the game surfaces a recharge/pay page.
            if (host.actuator.ops.size == 1) {
                host.signals.setPlace(HS_PACKAGE, PAY_ACTIVITY)
            }
        }
        val result = plugin.onRemoteCall(
            ctx(
                "play",
                args(
                    """{"actions":[
                        {"type":"tap","point":{"x":100,"y":100}},
                        {"type":"tap","point":{"x":200,"y":200}}
                    ]}""",
                ),
                mutableListOf(),
            ),
        )
        assertEquals("DEVICE_HANDOFF_REQUIRED", result.errorCode())
        // Only the first action was dispatched; the second was blocked.
        assertEquals(1, host.actuator.ops.size)
        // No settle / result upload after the fuse.
        assertTrue(host.vision.stableWaits.isEmpty())
        // The kernel gate itself observed the payment activity.
        assertTrue(host.safety.checks.any { it.activityName == PAY_ACTIVITY })
    }

    @Test
    fun `emergency stop aborts remaining actions`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        host.actuator.onPerform = {
            if (host.actuator.ops.size == 1) host.safety.triggerEmergencyStop("owner pressed stop")
        }
        val result = plugin.onRemoteCall(
            ctx(
                "play",
                args(
                    """{"actions":[
                        {"type":"tap","point":{"x":100,"y":100}},
                        {"type":"tap","point":{"x":200,"y":200}},
                        {"type":"tap","point":{"x":300,"y":300}}
                    ]}""",
                ),
                mutableListOf(),
            ),
        )
        assertEquals("DEVICE_STOPPED", result.errorCode())
        assertEquals(1, host.actuator.ops.size)
    }

    @Test
    fun `pre-existing emergency stop blocks observe and play`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        host.safety.triggerEmergencyStop("physical stop")
        val observe = plugin.onRemoteCall(ctx("observe_board", args("""{}"""), mutableListOf()))
        assertEquals("DEVICE_STOPPED", observe.errorCode())
        val play = plugin.onRemoteCall(
            ctx("play", args("""{"actions":[{"type":"tap","point":{"x":1,"y":1}}]}"""), mutableListOf()),
        )
        assertEquals("DEVICE_STOPPED", play.errorCode())
        assertTrue(host.actuator.ops.isEmpty())
    }

    @Test
    fun `unknown op returns unsupported error`() = runTest {
        val (plugin, _) = activatedPlugin()
        val result = plugin.onRemoteCall(ctx("frobnicate", JsonObject(emptyMap()), mutableListOf()))
        assertEquals("DEVICE_FAILED", result.errorCode())
    }

    @Test
    fun `status reports approval and baseline state`() = runTest {
        val (plugin, host) = activatedPlugin()
        plugin.setApprovedPackages(setOf(HS_PACKAGE))
        val result = plugin.onRemoteCall(ctx("status", JsonObject(emptyMap()), mutableListOf()))
        val d = result.data()
        assertEquals(HS_PACKAGE, (d["approvedPackages"] as kotlinx.serialization.json.JsonArray).single().jsonPrimitive.content)
        assertFalse(d["hasBaseline"]!!.jsonPrimitive.boolean)
        host.vision.frame = testCapturedFrame()
        plugin.onRemoteCall(ctx("observe_board", args("""{}"""), mutableListOf()))
        val status = plugin.onRemoteCall(ctx("status", JsonObject(emptyMap()), mutableListOf())).data()
        assertTrue(status["hasBaseline"]!!.jsonPrimitive.boolean)
    }
}
