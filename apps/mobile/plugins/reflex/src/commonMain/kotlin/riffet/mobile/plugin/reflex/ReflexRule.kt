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
        runCatching { importRules(ReflexJson.parseToJsonElement(sanitizeJson5(subscriptionJson))) }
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
    fun countdownSkip(): ReflexRule = Companion.countdownSkip()
    fun popupDismiss(): ReflexRule = Companion.popupDismiss()
    fun teenModeDismiss(): ReflexRule = Companion.teenModeDismiss()
    fun updateDismiss(): ReflexRule = Companion.updateDismiss()
    fun rateDialogDismiss(): ReflexRule = Companion.rateDialogDismiss()
    fun qrLoginConfirm(): ReflexRule = Companion.qrLoginConfirm()

    companion object {

    const val SPLASH_SKIP_ID = "builtin.splash.skip"
    const val COUNTDOWN_SKIP_ID = "builtin.splash.countdown"
    const val POPUP_DISMISS_ID = "builtin.popup.dismiss"
    const val TEEN_MODE_DISMISS_ID = "builtin.teen_mode.dismiss"
    const val UPDATE_DISMISS_ID = "builtin.update.dismiss"
    const val RATE_DIALOG_DISMISS_ID = "builtin.rate_dialog.dismiss"
    const val QR_LOGIN_CONFIRM_ID = "builtin.confirm.qr_login"

    fun templates(nowMs: Long? = null): List<ReflexRule> = listOf(
        splashSkip(),
        countdownSkip(),
        popupDismiss(),
        teenModeDismiss(),
        updateDismiss(),
        rateDialogDismiss(),
        qrLoginConfirm(),
    )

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
            "[text='跳过广告']",
            "[text*='跳过']",
            "[text='Skip']",
            "[text*='Skip']",
            "[desc*='跳过']",
            "[id*='skip']",
        ),
        cdMs = 1_000L,
        actionDelayMs = 0L,
        matchTimeMs = 15_000L,
        actionMaximum = 5,
        isObstacleClear = true,
    )

    /** Countdown skip buttons such as "5s 跳过" / "跳过 3". Regex selectors resolve via tree query. */
    fun countdownSkip(): ReflexRule = ReflexRule(
        id = COUNTDOWN_SKIP_ID,
        name = "倒计时跳过按钮",
        category = ReflexCategory.AD_SKIP,
        enabled = false,
        approvedByOwner = false,
        appIds = emptyList(),
        fastQuery = false,
        anyMatches = listOf(
            "[text~='^\\d+s?\\s*跳过']",
            "[text~='跳过\\s*\\d+']",
            "[desc~='^\\d+s?\\s*跳过']",
        ),
        cdMs = 1_000L,
        actionDelayMs = 0L,
        matchTimeMs = 15_000L,
        actionMaximum = 8,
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
            "[text='下次再说']",
            "[text='稍后']",
            "[text='Close']",
            "[desc='关闭']",
        ),
        cdMs = 1_500L,
        actionDelayMs = 0L,
        matchTimeMs = null,
        actionMaximum = 8,
        isObstacleClear = true,
    )

    /**
     * Teen-mode (青少年模式) entry dialog: acknowledge via "我知道了" or decline via "暂不开启".
     * The context selector must be present on screen so a lone "我知道了" elsewhere is not clicked.
     */
    fun teenModeDismiss(): ReflexRule = ReflexRule(
        id = TEEN_MODE_DISMISS_ID,
        name = "青少年模式弹窗关闭",
        category = ReflexCategory.POPUP_DISMISS,
        enabled = false,
        approvedByOwner = false,
        appIds = emptyList(),
        fastQuery = false,
        matches = listOf(
            // First match supplies the click target (the button); the context match gates the rule.
            "[text~='^(我知道了|知道了|暂不开启|暂不进入|拒绝)$']",
            "[text~='青少年|未成年人|守护模式|儿童模式']",
        ),
        cdMs = 2_000L,
        actionDelayMs = 0L,
        actionMaximum = 3,
        isObstacleClear = true,
    )

    /** In-app version-update dialogs: defer with the secondary label. */
    fun updateDismiss(): ReflexRule = ReflexRule(
        id = UPDATE_DISMISS_ID,
        name = "版本更新弹窗稍后",
        category = ReflexCategory.POPUP_DISMISS,
        enabled = false,
        approvedByOwner = false,
        appIds = emptyList(),
        fastQuery = true,
        anyMatches = listOf(
            "[text='以后再说']",
            "[text='暂不更新']",
            "[text='下次再说']",
            "[text='暂不升级']",
            "[text='稍后更新']",
            "[text='取消更新']",
        ),
        cdMs = 2_000L,
        actionDelayMs = 0L,
        actionMaximum = 4,
        isObstacleClear = true,
    )

    /** App rating prompts: decline via the classic secondary/refusal label. */
    fun rateDialogDismiss(): ReflexRule = ReflexRule(
        id = RATE_DIALOG_DISMISS_ID,
        name = "好评弹窗拒绝",
        category = ReflexCategory.POPUP_DISMISS,
        enabled = false,
        approvedByOwner = false,
        appIds = emptyList(),
        fastQuery = true,
        anyMatches = listOf(
            "[text='残忍拒绝']",
            "[text='暂不评价']",
            "[text='以后再说']",
            "[text='下次再说']",
            "[text='不给好评']",
        ),
        cdMs = 2_000L,
        actionDelayMs = 0L,
        actionMaximum = 4,
        isObstacleClear = true,
    )

    /**
     * Desktop QR-login confirmation (e.g. WeChat/QQ scan-to-login on the phone). This is a
     * confirmation action, never an obstacle clear: it stays off and unapproved until the owner
     * explicitly enables it, and the safety gate still runs.
     */
    fun qrLoginConfirm(): ReflexRule = ReflexRule(
        id = QR_LOGIN_CONFIRM_ID,
        name = "扫码登录确认",
        category = ReflexCategory.CONFIRM,
        enabled = false,
        approvedByOwner = false,
        appIds = emptyList(),
        fastQuery = false,
        matches = listOf(
            "[text~='^(确认登录|允许登录|确认|登录)$']",
            "[text~='扫码登录|扫描二维码|电脑端|桌面端|网页版|Windows|Mac']",
        ),
        cdMs = 3_000L,
        actionDelayMs = 0L,
        actionMaximum = 2,
        isObstacleClear = false,
    )
    } // companion object
} // class ReflexBuiltins

// --- JSON5-lite sanitization for community GKD subscription files ---

/**
 * Lightweight, string-aware cleanup for the JSON5-ish dialect community GKD subscriptions ship in:
 * `//` line comments, `/* ... */` block comments and trailing commas before `}`/`]`.
 *
 * It deliberately does not parse JSON5 (unquoted keys, single quotes, etc.): comments and trailing
 * commas are the common blockers for a strict JSON parser. Comment markers inside string literals are
 * preserved. The output is still best-effort; an unparseable result yields no rules via [GkdSubscriptionImporter].
 */
internal fun sanitizeJson5(raw: String): String {
    val out = StringBuilder(raw.length)
    var i = 0
    val n = raw.length
    // '"' or '\'' while inside a string; JSON5 allows single-quoted strings too.
    var quote = 0.toChar()
    while (i < n) {
        val c = raw[i]
        if (quote != 0.toChar()) {
            out.append(c)
            if (c == '\\' && i + 1 < n) {
                // Keep the escaped character verbatim so an escaped quote does not close the string.
                out.append(raw[i + 1])
                i += 2
                continue
            }
            if (c == quote) quote = 0.toChar()
            i++
            continue
        }
        when {
            c == '"' || c == '\'' -> {
                quote = c
                out.append(c)
                i++
            }
            c == '/' && i + 1 < n && raw[i + 1] == '/' -> {
                i += 2
                while (i < n && raw[i] != '\n' && raw[i] != '\r') i++
            }
            c == '/' && i + 1 < n && raw[i + 1] == '*' -> {
                i += 2
                while (i + 1 < n && !(raw[i] == '*' && raw[i + 1] == '/')) i++
                i = (i + 2).coerceAtMost(n)
            }
            else -> {
                out.append(c)
                i++
            }
        }
    }
    return stripTrailingCommas(out.toString())
}

/** Remove commas directly before a closing brace/bracket, tolerating whitespace and newlines. */
private fun stripTrailingCommas(text: String): String {
    val out = StringBuilder(text.length)
    var i = 0
    val n = text.length
    var quote = 0.toChar()
    while (i < n) {
        val c = text[i]
        if (quote != 0.toChar()) {
            out.append(c)
            if (c == '\\' && i + 1 < n) {
                out.append(text[i + 1])
                i += 2
                continue
            }
            if (c == quote) quote = 0.toChar()
            i++
            continue
        }
        if (c == '"' || c == '\'') {
            quote = c
            out.append(c)
            i++
            continue
        }
        if (c == ',') {
            var j = i + 1
            while (j < n && text[j].isWhitespace()) j++
            if (j < n && (text[j] == '}' || text[j] == ']')) {
                i++ // drop the trailing comma
                continue
            }
        }
        out.append(c)
        i++
    }
    return out.toString()
}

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
