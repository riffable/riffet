package riffet.mobile.plugin.reflex

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/** Wire categories for a reflex rule. The field stays a plain [String] so callers can pass literals. */
object ReflexCategory {
    const val AD_SKIP = "ad_skip"
    const val POPUP_DISMISS = "popup_dismiss"
    const val CONFIRM = "confirm"
    const val CUSTOM = "custom"

    val ALL: Set<String> = setOf(AD_SKIP, POPUP_DISMISS, CONFIRM, CUSTOM)

    fun normalize(raw: String?): String = when (raw?.lowercase()?.trim()) {
        AD_SKIP, "ad-skip", "adskip", "skip" -> AD_SKIP
        POPUP_DISMISS, "popup", "dismiss" -> POPUP_DISMISS
        CONFIRM -> CONFIRM
        else -> CUSTOM
    }
}

/**
 * One declarative reflex rule.
 *
 * Execution gate (enforced by [ReflexPlugin]): `enabled && approvedByOwner` plus app/activity scope
 * and the rate limiter. Server-proposed drafts and GKD imports are always stored with
 * `approvedByOwner = false`; only the local owner UI may approve them.
 */
@Serializable
data class ReflexRule(
    val id: String,
    val name: String,
    val category: String = ReflexCategory.CUSTOM,
    val enabled: Boolean = false,
    val approvedByOwner: Boolean = false,
    val appIds: List<String> = emptyList(),
    val activityIds: List<String> = emptyList(),
    val excludeActivityIds: List<String> = emptyList(),
    val fastQuery: Boolean = true,
    val matches: List<String> = emptyList(),
    val anyMatches: List<String> = emptyList(),
    val excludeMatches: List<String> = emptyList(),
    /** Per-rule cooldown after an action, in milliseconds. */
    val cdMs: Long = 500L,
    /** Delay between a confirmed match and dispatching the click, in milliseconds. */
    val actionDelayMs: Long = 0L,
    /** Maximum age of the current page (ms) in which the rule may fire; null = no window. */
    val matchTimeMs: Long? = null,
    /** Maximum actions allowed per page stay; null = unlimited. */
    val actionMaximum: Int? = null,
    /** Whether this rule is an obstacle clear allowed to run inside an exclusive lease. */
    val isObstacleClear: Boolean = false,
) {
    /** App + activity scoping. Empty lists mean "any". Activity matching tolerates simple class names. */
    fun appliesTo(packageName: String?, activityName: String?): Boolean {
        if (packageName != null && appIds.isNotEmpty() && packageName !in appIds) return false
        if (activityName != null && excludeActivityIds.isNotEmpty() && activityMatches(activityName, excludeActivityIds)) {
            return false
        }
        if (activityIds.isNotEmpty()) {
            if (activityName == null) return false
            if (!activityMatches(activityName, activityIds)) return false
        }
        return true
    }

    private fun activityMatches(activity: String, patterns: List<String>): Boolean =
        patterns.any { pattern ->
            if (pattern.isBlank()) return@any false
            activity == pattern ||
                activity.endsWith(pattern) ||
                activity.substringAfterLast('.') == pattern.substringAfterLast('.')
        }
}

/** A named bundle of rules (GKD subscription or a local pack). */
@Serializable
data class ReflexRulePack(
    val name: String? = null,
    val source: String = "local",
    val rules: List<ReflexRule> = emptyList(),
    val importedAtMs: Long? = null,
)

val ReflexJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    prettyPrint = false
}

/**
 * Clean-room importer for the documented GKD subscription subset:
 * `apps[].{ id, groups[].{ key, name, enable, fastQuery, activityIds, excludeActivityIds, cd,
 * actionDelay, matchTime, actionMaximum, rules[] } }`.
 *
 * Every imported rule is unapproved (`approvedByOwner = false`) regardless of the subscription's
 * `enable` flag; the owner must approve on-device before it can act.
 */
class GkdSubscriptionImporter {

    // Instance call style (`GkdSubscriptionImporter().importRules(json)`).
    fun importRules(subscriptionJson: String): List<ReflexRule> = Companion.importRules(subscriptionJson)
    fun `import`(subscriptionJson: String): List<ReflexRule> = Companion.importRules(subscriptionJson)
    fun importPack(subscriptionJson: String, nowMs: Long? = null, name: String? = null): ReflexRulePack =
        Companion.importPack(subscriptionJson, nowMs, name)
    fun parsePack(subscriptionJson: String, nowMs: Long? = null, name: String? = null): ReflexRulePack =
        Companion.importPack(subscriptionJson, nowMs, name)

    companion object {

    fun importRules(subscriptionJson: String): List<ReflexRule> =
        runCatching { importRules(ReflexJson.parseToJsonElement(subscriptionJson)) }
            .getOrDefault(emptyList())

    /** Convenience alias used by callers that think of the importer as `import(json)`. */
    fun `import`(subscriptionJson: String): List<ReflexRule> = importRules(subscriptionJson)

    /** Alias for [importPack]. */
    fun parsePack(subscriptionJson: String, nowMs: Long? = null, name: String? = null): ReflexRulePack =
        importPack(subscriptionJson, nowMs, name)

    fun importPack(subscriptionJson: String, nowMs: Long? = null, name: String? = null): ReflexRulePack {
        val rules = importRules(subscriptionJson)
        return ReflexRulePack(
            name = name,
            source = "gkd-subscription",
            rules = rules,
            importedAtMs = nowMs,
        )
    }

    fun importRules(root: JsonElement): List<ReflexRule> {
        val rootObj = root as? JsonObject
            ?: return emptyList()
        val apps: JsonArray = when {
            rootObj["apps"] is JsonArray -> rootObj["apps"] as JsonArray
            // Tolerate a bare single app object or a bare groups array.
            rootObj["groups"] is JsonArray -> JsonArray(listOf(root))
            else -> JsonArray(emptyList())
        }

        val rules = ArrayList<ReflexRule>()
        for (appEl in apps) {
            val app = appEl as? JsonObject ?: continue
            val appId = app.str("id")?.takeIf { it.isNotBlank() } ?: app.str("packageName") ?: continue
            val groups = app["groups"] as? JsonArray ?: continue
            groups.forEachIndexed { gIndex, gEl ->
                val group = gEl as? JsonObject ?: return@forEachIndexed
                val gKey = group.int("key") ?: (gIndex + 1)
                val gName = group.str("name")
                val gEnable = group.bool("enable") ?: true
                val gFastQuery = group.bool("fastQuery") ?: true
                val gActivity = group.strings("activityIds")
                val gExcludeActivity = group.strings("excludeActivityIds")
                val gCd = group.long("cd") ?: 0L
                val gActionDelay = group.long("actionDelay") ?: 0L
                val gMatchTime = group.long("matchTime")
                val gActionMaximum = group.int("actionMaximum")

                val ruleArray = group["rules"] as? JsonArray ?: JsonArray(emptyList())
                ruleArray.forEachIndexed { rIndex, rEl ->
                    val ruleObj = rEl as? JsonObject ?: return@forEachIndexed
                    val rKey = ruleObj.int("key") ?: (rIndex + 1)
                    val rawMatches = ruleObj.strings("matches")
                    val rawAny = ruleObj.strings("anyMatches")
                    val rawExclude = ruleObj.strings("excludeMatches")
                    if (rawMatches.isEmpty() && rawAny.isEmpty()) return@forEachIndexed

                    val name = ruleObj.str("name") ?: gName ?: "gkd-$appId-$gKey-$rKey"
                    val category = inferCategory(name, rawMatches + rawAny)
                    val enabled = gEnable && (ruleObj.bool("enable") ?: true)
                    val fastQuery = ruleObj.bool("fastQuery") ?: gFastQuery
                    val id = "gkd:$appId:g$gKey:r$rKey"

                    rules += ReflexRule(
                        id = id,
                        name = name,
                        category = category,
                        enabled = enabled,
                        approvedByOwner = false,
                        appIds = listOf(appId),
                        activityIds = ruleObj.strings("activityIds").ifEmpty { gActivity },
                        excludeActivityIds = ruleObj.strings("excludeActivityIds").ifEmpty { gExcludeActivity },
                        fastQuery = fastQuery,
                        matches = rawMatches,
                        anyMatches = rawAny,
                        excludeMatches = rawExclude,
                        cdMs = ruleObj.long("cd") ?: gCd,
                        actionDelayMs = ruleObj.long("actionDelay") ?: gActionDelay,
                        matchTimeMs = ruleObj.long("matchTime") ?: gMatchTime,
                        actionMaximum = ruleObj.int("actionMaximum") ?: gActionMaximum,
                        isObstacleClear = category == ReflexCategory.AD_SKIP ||
                            category == ReflexCategory.POPUP_DISMISS,
                    )
                }
            }
        }
        return rules
    }

    private fun inferCategory(name: String, selectors: List<String>): String {
        val hay = (name + " " + selectors.joinToString(" ")).lowercase()
        return when {
            listOf("跳过", "跳過", "skip", "开屏", "開屏", "splash", "倒计时", "倒計時", "countdown")
                .any { it in hay } -> ReflexCategory.AD_SKIP
            listOf("权限", "允许", "同意", "确定", "确认", "confirm", "allow", "agree", "ok")
                .any { it in hay } -> ReflexCategory.CONFIRM
            listOf("弹窗", "彈窗", "关闭", "關閉", "close", "dismiss", "稍后", "稍後", "暂不", "暫不", "popup")
                .any { it in hay } -> ReflexCategory.POPUP_DISMISS
            else -> ReflexCategory.CUSTOM
        }
    }
    } // companion object
} // class GkdSubscriptionImporter

/** Curated first-party templates. They ship disabled; the owner enables (and approves) on device. */
class ReflexBuiltins {

    fun templates(nowMs: Long? = null): List<ReflexRule> = Companion.templates(nowMs)
    fun splashSkip(): ReflexRule = Companion.splashSkip()
    fun popupDismiss(): ReflexRule = Companion.popupDismiss()

    companion object {

    const val SPLASH_SKIP_ID = "builtin.splash.skip"
    const val POPUP_DISMISS_ID = "builtin.popup.dismiss"

    fun templates(nowMs: Long? = null): List<ReflexRule> = listOf(splashSkip(), popupDismiss())

    /** Generic splash "跳过 / Skip" anchor rule across all non-blocked apps. */
    fun splashSkip(): ReflexRule = ReflexRule(
        id = SPLASH_SKIP_ID,
        name = "通用开屏跳过",
        category = ReflexCategory.AD_SKIP,
        enabled = false,
        approvedByOwner = false,
        appIds = emptyList(),
        fastQuery = true,
        anyMatches = listOf(
            "[text='跳过']",
            "[text*='跳过']",
            "[text='Skip']",
            "[text*='Skip']",
            "[id*='skip']",
        ),
        excludeMatches = listOf("[text*='跳过广告']"),
        cdMs = 1_000L,
        actionDelayMs = 0L,
        matchTimeMs = 15_000L,
        actionMaximum = 5,
        isObstacleClear = true,
    )

    /** Generic interstitial/update dialog dismissal via secondary labels. */
    fun popupDismiss(): ReflexRule = ReflexRule(
        id = POPUP_DISMISS_ID,
        name = "通用弹窗关闭",
        category = ReflexCategory.POPUP_DISMISS,
        enabled = false,
        approvedByOwner = false,
        appIds = emptyList(),
        fastQuery = true,
        anyMatches = listOf(
            "[text='关闭']",
            "[text='暂不更新']",
            "[text='以后再说']",
            "[text='稍后']",
            "[text='Close']",
        ),
        cdMs = 1_500L,
        actionDelayMs = 0L,
        matchTimeMs = null,
        actionMaximum = 8,
        isObstacleClear = true,
    )
    } // companion object
} // class ReflexBuiltins

// --- minimal JsonObject accessors that tolerate string-or-array GKD fields ---

internal fun JsonObject.primitive(key: String): JsonPrimitive? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }

internal fun JsonObject.str(key: String): String? = primitive(key)?.content

internal fun JsonObject.bool(key: String): Boolean? = primitive(key)?.let { p ->
    p.booleanOrNull ?: p.content.let { it == "true" || it == "1" }
}

internal fun JsonObject.int(key: String): Int? = primitive(key)?.intOrNull
    ?: primitive(key)?.content?.toIntOrNull()

internal fun JsonObject.long(key: String): Long? = primitive(key)?.longOrNull
    ?: primitive(key)?.content?.toLongOrNull()

internal fun JsonObject.strings(key: String): List<String> {
    return when (val el = this[key]) {
        is JsonPrimitive -> el.takeIf { it !is JsonNull }?.content
            ?.takeIf { it.isNotBlank() }?.let { listOf(it) }.orEmpty()
        is JsonArray -> el.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p !is JsonNull }?.content }
        else -> emptyList()
    }
}
