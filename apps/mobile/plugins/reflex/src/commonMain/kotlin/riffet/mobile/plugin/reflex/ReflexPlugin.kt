package riffet.mobile.plugin.reflex

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.MobilePlugin
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.MobilePluginManifest
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.SettleMode

/** Internal outcome of the arbiter block so the plugin can record the right statistic. */
private sealed interface SlotOutcome {
    data class SafetyBlocked(val code: String?, val reason: String?) : SlotOutcome
    data class Performed(val ok: Boolean, val code: String?) : SlotOutcome
}

/**
 * `:plugins:reflex` — on-device reactive rule engine (clean-room, Apache-2.0).
 *
 * The only action path is: debounced signal -> O(1) page index -> approved+enabled rule ->
 * rate limiter -> fast query / snapshot match -> [riffet.mobile.plugin.ScreenArbiter] reflex slot
 * -> [riffet.mobile.plugin.SafetyGate] -> [riffet.mobile.plugin.Actuator].
 *
 * Remote operations can only propose/import drafts. They are persisted unapproved and disabled;
 * [approveRule] is the sole local-owner approval entry point and is deliberately absent from
 * [MobilePluginManifest.ops].
 */
@OptIn(kotlinx.coroutines.FlowPreview::class)
class ReflexPlugin(
    /** Debounce window for coalescing bursty accessibility signals. */
    private val debounceMs: Long = 60L,
    /** Injectable action delay for deterministic tests. */
    private val actionDelayer: suspend (Long) -> Unit = { ms -> delay(ms) },
    /** Optional scope for the signal collector (tests pass a virtual-time scope). */
    private val externalScope: CoroutineScope? = null,
) : MobilePlugin {

    override val manifest: MobilePluginManifest = MobilePluginManifest(
        id = PLUGIN_ID,
        name = "Reflex 端侧反射",
        version = "0.1.0",
        defaultEnabled = false,
        permissions = setOf(
            HostPermission.EVENTS_READ,
            HostPermission.NODES_QUERY,
            HostPermission.VISION_CAPTURE,
            HostPermission.ACT_DISCRETE,
            HostPermission.ACT_GESTURE,
            HostPermission.SERVER_BRIDGE,
            HostPermission.STORAGE,
        ),
        ops = setOf(
            OP_SNAPSHOT,
            OP_RULES_LIST,
            OP_RULES_PROPOSE,
            OP_RULES_IMPORT_GKD,
            OP_STATS,
        ),
    )

    private val stats = ReflexStatsRecorder()
    private val limiter = ReflexRateLimiter()
    private val ruleIndex = ReflexRuleIndex()

    @Volatile private var host: MobilePluginHost? = null
    @Volatile private var storage: riffet.mobile.plugin.PluginStorage? = null
    @Volatile private var rules: List<ReflexRule> = emptyList()
    private var collectorJob: Job? = null
    private var ownedScope: CoroutineScope? = null
    private var proposeSeq = 0
    @Volatile private var emergencyStopped = false

    /** Attaches host-isolated persistence early so local settings UI can list/approve rules before activation. */
    fun attachStorage(storage: riffet.mobile.plugin.PluginStorage, clockMs: () -> Long = { 0L }) {
        this.storage = storage
        loadRulesFrom(storage, clockMs)
    }

    // --------------------------------------------------------------------- activation

    override suspend fun onActivate(host: MobilePluginHost) {
        this.host = host
        this.storage = host.storage
        emergencyStopped = false
        loadRulesFrom(host.storage, host.clockMs)

        val scope = externalScope ?: CoroutineScope(SupervisorJob() + Dispatchers.Default)
        ownedScope = if (externalScope == null) scope else null
        collectorJob = scope.launch {
            host.signals.signals
                .debounce(debounceMs)
                .collect { signal -> handleSignal(signal) }
        }
        host.log("reflex activated with ${rules.size} rules")
    }

    override suspend fun onDeactivate() {
        collectorJob?.cancel()
        collectorJob = null
        ownedScope?.cancel()
        ownedScope = null
        host = null
    }

    // --------------------------------------------------------------------- signals

    /** Entry point shared by the debounced collector and deterministic tests. */
    suspend fun handleSignal(signal: HostSignal) {
        val h = host ?: return
        if (emergencyStopped || h.safety.isStopped()) return
        when (signal) {
            is HostSignal.ActivityChanged -> {
                limiter.onPageEnter(pageKey(signal.place.packageName, signal.place.activityName), h.clockMs())
                evaluatePlace(signal.place, h)
            }
            is HostSignal.ContentChanged -> {
                val place = h.signals.currentPlace.value
                    ?: ForegroundPlace(
                        packageName = signal.packageName ?: return,
                        activityName = signal.activityName,
                        windowId = signal.windowId,
                    )
                evaluatePlace(place, h)
            }
            is HostSignal.EmergencyStopped -> {
                emergencyStopped = true
            }
            else -> Unit
        }
    }

    private suspend fun evaluatePlace(place: ForegroundPlace, h: MobilePluginHost) {
        val pkg = place.packageName
        val activity = place.activityName
        val candidates = ruleIndex.query(pkg, activity)
        if (candidates.isEmpty()) return

        val engine = ReflexQueryEngine(h.nodes)
        // Capture the fallback tree at most once per signal, shared across all candidate rules.
        var sharedTree: riffet.mobile.plugin.UiTreeSnapshot? = null
        var treeLoaded = false
        suspend fun loadTree(): riffet.mobile.plugin.UiTreeSnapshot? {
            if (!treeLoaded) {
                treeLoaded = true
                sharedTree = runCatching { h.nodes.captureActiveTree() }.getOrNull()
            }
            return sharedTree
        }
        for (rule in candidates) {
            if (!rule.enabled || !rule.approvedByOwner) continue
            if (!rule.appliesTo(pkg, activity)) continue

            val now = h.clockMs()
            val decision = limiter.check(rule, now)
            if (!decision.allowed) {
                stats.record(
                    ReflexEvent(
                        tsMs = now,
                        ruleId = rule.id,
                        outcome = ReflexOutcome.BLOCKED_LIMIT,
                        reason = decision.reason.name,
                        packageName = pkg,
                        activityName = activity,
                    )
                )
                continue
            }

            val compiled = rule.compile()
            val hit = runCatching { engine.resolve(compiled) { loadTree() } }.getOrNull()
            if (hit == null) continue

            executeRule(rule, hit, place, h)
        }
    }

    private suspend fun executeRule(
        rule: ReflexRule,
        hit: ResolvedHit,
        place: ForegroundPlace,
        h: MobilePluginHost,
    ) {
        val now = h.clockMs()
        val target = hit.target
        val label = listOfNotNull(target.text, target.desc, target.shortViewId).firstOrNull()

        val outcome = h.arbiter.tryWithReflexSlot(
            ownerId = manifest.id,
            displayId = place.displayId,
            isObstacleClear = rule.isObstacleClear,
            ruleTag = "reflex:${rule.id}",
        ) {
            val verdict = h.safety.checkAction(
                packageName = place.packageName,
                activityName = place.activityName,
                visibleTexts = hit.safetyTexts(),
                targetLabel = label,
            )
            if (!verdict.allowed) {
                SlotOutcome.SafetyBlocked(verdict.code, verdict.reason)
            } else {
                if (rule.actionDelayMs > 0L) actionDelayer(rule.actionDelayMs)
                val fallback = target.normBounds.takeIf { it.width > 0 && it.height > 0 }?.let {
                    PointNorm(it.centerX, it.centerY)
                }
                val op = ActuatorOp.ClickNode(
                    nodeId = target.id,
                    fallbackPoint = fallback,
                    targetLabel = label,
                )
                val result = h.actuator.perform(op, settle = SettleMode.A11Y_QUIET)
                SlotOutcome.Performed(result.ok, result.code)
            }
        }

        if (outcome == null) {
            stats.record(
                ReflexEvent(
                    tsMs = h.clockMs(), ruleId = rule.id, outcome = ReflexOutcome.BLOCKED_ARBITER,
                    reason = "screen_arbiter_busy", packageName = place.packageName,
                    activityName = place.activityName, viaFastQuery = hit.viaFastQuery,
                )
            )
            return
        }

        when (outcome) {
            is SlotOutcome.SafetyBlocked -> stats.record(
                ReflexEvent(
                    tsMs = h.clockMs(), ruleId = rule.id, outcome = ReflexOutcome.BLOCKED_SAFETY,
                    reason = outcome.code ?: outcome.reason, packageName = place.packageName,
                    activityName = place.activityName, viaFastQuery = hit.viaFastQuery,
                )
            )
            is SlotOutcome.Performed -> if (outcome.ok) {
                limiter.recordAction(rule.id, h.clockMs())
                stats.record(
                    ReflexEvent(
                        tsMs = now, ruleId = rule.id, outcome = ReflexOutcome.HIT,
                        packageName = place.packageName, activityName = place.activityName,
                        viaFastQuery = hit.viaFastQuery,
                    )
                )
            } else {
                stats.record(
                    ReflexEvent(
                        tsMs = h.clockMs(), ruleId = rule.id, outcome = ReflexOutcome.ACTION_FAILED,
                        reason = outcome.code, packageName = place.packageName,
                        activityName = place.activityName, viaFastQuery = hit.viaFastQuery,
                    )
                )
            }
        }
    }

    // --------------------------------------------------------------------- local owner API

    /**
     * Local machine-owner approval + enablement. NOT exposed as a remote op. A server-proposed or
     * GKD-imported rule only becomes executable after this runs on the device.
     */
    suspend fun approveRule(ruleId: String, enabled: Boolean): ReflexRule? = mutateRule(ruleId) {
        it.copy(approvedByOwner = true, enabled = enabled)
    }

    /** Local-only enable/disable without changing approval (used by the native settings UI). */
    suspend fun setEnabledLocal(ruleId: String, enabled: Boolean): ReflexRule? = mutateRule(ruleId) {
        it.copy(enabled = enabled)
    }

    suspend fun deleteRuleLocal(ruleId: String): Boolean {
        val store = host?.storage ?: storage ?: return false
        val removed = rules.any { it.id == ruleId }
        if (!removed) return false
        rules = rules.filterNot { it.id == ruleId }
        ruleIndex.rebuild(rules)
        persistTo(store)
        return true
    }

    fun currentRules(): List<ReflexRule> = rules

    fun statsSnapshot(): ReflexStatsData = stats.snapshot()

    /** Test/diagnostic seam: install a fully-formed rule through the same persist+index path. */
    internal suspend fun installRule(rule: ReflexRule) {
        val h = host ?: error("reflex plugin is not activated")
        upsert(rule, h)
    }

    // --------------------------------------------------------------------- remote ops

    override suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult {
        val h = host ?: return PluginCallResult.Error("NOT_ACTIVATED", "reflex plugin is not active")
        return when (ctx.op) {
            OP_SNAPSHOT -> snapshot(ctx, h)
            OP_RULES_LIST -> rulesList()
            OP_RULES_PROPOSE -> propose(ctx, h)
            OP_RULES_IMPORT_GKD -> importGkd(ctx, h)
            OP_STATS -> statsResult()
            else -> PluginCallResult.Error("UNKNOWN_OP", "Operation '${ctx.op}' is not supported by $PLUGIN_ID")
        }
    }

    private suspend fun snapshot(ctx: PluginCallContext, h: MobilePluginHost): PluginCallResult {
        val place = h.signals.currentPlace.value
        val verdict = h.safety.checkAction(place?.packageName, place?.activityName)
        if (!verdict.allowed) {
            return PluginCallResult.Error(
                verdict.code ?: "DEVICE_NOT_ALLOWED",
                verdict.reason ?: "Snapshot blocked by host safety kernel",
            )
        }
        val tree = runCatching { h.nodes.captureActiveTree() }.getOrNull()
        val includeShot = (ctx.args["includeScreenshot"] as? JsonPrimitive)?.booleanOrNull ?: true

        var fileId: String? = null
        if (includeShot) {
            val frame = runCatching { h.vision.capture(includeJpeg = true, includeLuma = false) }.getOrNull()
            val bytes = frame?.jpegBytes
            if (frame != null && bytes != null) {
                fileId = ctx.uploadFile(
                    "reflex-snapshot-${h.clockMs()}.jpg",
                    "image/jpeg",
                    bytes,
                    frame.width,
                    frame.height,
                )
            }
        }

        val data = buildJsonObject {
            put("capturedAtMs", tree?.capturedAtMs ?: h.clockMs())
            place?.let { p ->
                put("place", buildJsonObject {
                    put("packageName", p.packageName)
                    p.activityName?.let { put("activityName", it) }
                    put("windowId", p.windowId)
                    put("displayId", p.displayId)
                })
            }
            tree?.let { put("tree", compactTree(it)) }
            fileId?.let { put("screenshotFileId", it) }
        }
        return PluginCallResult.Ok(data)
    }

    private fun rulesList(): PluginCallResult {
        val data = buildJsonObject {
            put("count", rules.size)
            putJsonArray("rules") {
                rules.forEach { add(ReflexJson.encodeToJsonElement(ReflexRule.serializer(), it)) }
            }
        }
        return PluginCallResult.Ok(data)
    }

    private suspend fun propose(ctx: PluginCallContext, h: MobilePluginHost): PluginCallResult {
        val draft = ctx.args["rule"] as? JsonObject ?: ctx.args
        val ts = h.clockMs()
        val id = draft.str("id")?.takeIf { it.isNotBlank() }
            ?: "proposed-$ts-${proposeSeq++}"
        if (rules.any { it.id == id && it.approvedByOwner }) {
            return PluginCallResult.Error(
                "RULE_APPROVED_PROTECTED",
                "Cannot overwrite owner-approved rule '$id' remotely; propose a new rule id instead",
            )
        }
        val rule = draft.toReflexRule(id, ts).copy(
            // Hard invariant: remote drafts can never bypass on-device owner approval.
            approvedByOwner = false,
            enabled = false,
        )
        upsert(rule, h)
        return PluginCallResult.Ok(buildJsonObject {
            put("id", rule.id)
            put("approvedByOwner", false)
            put("enabled", false)
        })
    }

    private suspend fun importGkd(ctx: PluginCallContext, h: MobilePluginHost): PluginCallResult {
        val raw = when (val sub = ctx.args["subscription"] ?: ctx.args["json"]) {
            is JsonPrimitive -> sub.content
            is JsonObject -> ReflexJson.encodeToString(sub)
            null -> if (ctx.args["apps"] != null) ReflexJson.encodeToString(ctx.args) else null
            else -> null
        } ?: return PluginCallResult.Error("INVALID_ARGS", "missing GKD subscription JSON")

        val imported = runCatching { GkdSubscriptionImporter.importRules(raw) }.getOrElse {
            return PluginCallResult.Error("INVALID_SUBSCRIPTION", it.message ?: "parse failed")
        }
        if (imported.isEmpty()) {
            return PluginCallResult.Error("INVALID_SUBSCRIPTION", "no rules found in subscription")
        }
        val approvedIds = rules.filter { it.approvedByOwner }.map { it.id }.toSet()
        // Remote GKD imports are drafts: the subscription's own `enable` flag never carries through
        // the remote gate; every accepted rule is disabled and unapproved until the owner acts locally.
        val accepted = imported.filterNot { it.id in approvedIds }.map { it.copy(enabled = false) }
        for (rule in accepted) upsert(rule, h)
        return PluginCallResult.Ok(buildJsonObject {
            put("imported", accepted.size)
            put("skippedProtected", imported.size - accepted.size)
            putJsonArray("ids") { accepted.forEach { add(JsonPrimitive(it.id)) } }
        })
    }

    private fun statsResult(): PluginCallResult {
        val data = stats.snapshot()
        val base = ReflexJson.encodeToJsonElement(ReflexStatsData.serializer(), data) as JsonObject
        val merged = buildJsonObject {
            for ((key, value) in base) put(key, value)
            // Short aliases for consumers that expect hits/clicks/blocked counters.
            put("hits", data.totalHits)
            put("clicks", data.totalActions)
            put("blocked", data.blockedArbiter + data.blockedSafety + data.blockedLimit)
            put("arbiterBlocked", data.blockedArbiter)
            put("safetyBlocked", data.blockedSafety)
        }
        return PluginCallResult.Ok(merged)
    }

    // --------------------------------------------------------------------- storage helpers

    private fun loadRulesFrom(store: riffet.mobile.plugin.PluginStorage, clockMs: () -> Long) {
        val raw = store.getString(KEY_RULES)
        val loaded = if (raw != null) {
            runCatching { ReflexJson.decodeFromString<List<ReflexRule>>(raw) }.getOrDefault(emptyList())
        } else {
            val seeded = ReflexBuiltins.templates(clockMs())
            rules = seeded
            persistTo(store)
            seeded
        }
        rules = loaded
        ruleIndex.rebuild(rules)
    }

    private fun persistTo(store: riffet.mobile.plugin.PluginStorage) {
        store.putString(KEY_RULES, ReflexJson.encodeToString(rules))
    }

    private fun persist(h: MobilePluginHost) = persistTo(h.storage)

    private suspend fun upsert(rule: ReflexRule, h: MobilePluginHost) {
        val next = rules.filterNot { it.id == rule.id } + rule
        rules = next
        ruleIndex.rebuild(rules)
        persist(h)
    }

    private suspend fun mutateRule(ruleId: String, transform: (ReflexRule) -> ReflexRule): ReflexRule? {
        val store = host?.storage ?: storage ?: return null
        val current = rules.firstOrNull { it.id == ruleId } ?: return null
        val updated = transform(current)
        rules = rules.map { if (it.id == ruleId) updated else it }
        ruleIndex.rebuild(rules)
        persistTo(store)
        return updated
    }

    private fun pageKey(pkg: String, activity: String?): String = "$pkg|${activity ?: ""}"

    private fun compactTree(tree: riffet.mobile.plugin.UiTreeSnapshot): JsonObject = buildJsonObject {
        put("screenWidth", tree.screenWidth)
        put("screenHeight", tree.screenHeight)
        tree.rootId?.let { put("rootId", it) }
        put("capturedAtMs", tree.capturedAtMs)
        putJsonArray("nodes") {
            tree.nodes.values.sortedWith(compareBy({ it.depth }, { it.indexInParent })).forEach { n ->
                add(buildJsonObject {
                    put("id", n.id)
                    n.className?.let { put("cls", it) }
                    n.text?.let { put("text", it) }
                    n.desc?.let { put("desc", it) }
                    n.viewId?.let { put("viewId", it) }
                    put("clickable", n.clickable)
                    put("enabled", n.enabled)
                    put("visibleToUser", n.visibleToUser)
                    put("depth", n.depth)
                    put("index", n.indexInParent)
                    put("childCount", n.childCount)
                    n.parentId?.let { put("parentId", it) }
                    if (n.childIds.isNotEmpty()) {
                        putJsonArray("childIds") { n.childIds.forEach { add(JsonPrimitive(it)) } }
                    }
                    put("bounds", buildJsonObject {
                        put("left", n.bounds.left)
                        put("top", n.bounds.top)
                        put("right", n.bounds.right)
                        put("bottom", n.bounds.bottom)
                    })
                })
            }
        }
    }

    companion object {
        const val PLUGIN_ID = "riffet.mobile.reflex"
        const val OP_SNAPSHOT = "snapshot"
        const val OP_RULES_LIST = "rules.list"
        const val OP_RULES_PROPOSE = "rules.propose"
        const val OP_RULES_IMPORT_GKD = "rules.import_gkd"
        const val OP_RULES_SET_ENABLED = "rules.set_enabled"
        const val OP_RULES_DELETE = "rules.delete"
        const val OP_STATS = "stats"
        private const val KEY_RULES = "reflex.rules.v1"
    }
}

/** Lenient mapping of a server draft / JSON object into a rule. Flags are forced by the caller. */
internal fun JsonObject.toReflexRule(fallbackId: String, nowMs: Long): ReflexRule {
    val id = str("id")?.takeIf { it.isNotBlank() } ?: fallbackId
    val name = str("name")?.takeIf { it.isNotBlank() } ?: id
    return ReflexRule(
        id = id,
        name = name,
        category = ReflexCategory.normalize(str("category")),
        enabled = bool("enabled") ?: false,
        approvedByOwner = bool("approvedByOwner") ?: false,
        appIds = strings("appIds"),
        activityIds = strings("activityIds"),
        excludeActivityIds = strings("excludeActivityIds"),
        fastQuery = bool("fastQuery") ?: true,
        matches = strings("matches"),
        anyMatches = strings("anyMatches"),
        excludeMatches = strings("excludeMatches"),
        cdMs = long("cdMs") ?: long("cd") ?: 500L,
        actionDelayMs = long("actionDelayMs") ?: long("actionDelay") ?: 0L,
        matchTimeMs = long("matchTimeMs") ?: long("matchTime"),
        actionMaximum = int("actionMaximum") ?: int("actionMaximumCount"),
        isObstacleClear = bool("isObstacleClear") ?: false,
    )
}
