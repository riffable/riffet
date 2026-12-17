package riffet.mobile.plugin

/** Outcome of a host safety kernel check before any plugin executes an action. */
enum class SafetyDecision {
    ALLOW,
    DENY,
    HANDOFF_OWNER,
}

data class SafetyVerdict(
    val decision: SafetyDecision,
    val code: String? = null,
    val reason: String? = null,
    val category: String? = null,
) {
    val allowed: Boolean get() = decision == SafetyDecision.ALLOW

    companion object {
        val OK = SafetyVerdict(SafetyDecision.ALLOW)
        fun deny(code: String, reason: String, category: String? = null) =
            SafetyVerdict(SafetyDecision.DENY, code = code, reason = reason, category = category)
        fun handoff(reason: String, category: String = "pay") =
            SafetyVerdict(SafetyDecision.HANDOFF_OWNER, code = "DEVICE_HANDOFF_REQUIRED", reason = reason, category = category)
    }
}

/**
 * Pure Kotlin safety guard for mobile plugins — specifically protecting against:
 * 1. Out-of-scope foreground apps (e.g. a card-game plugin must never act outside approved game packages);
 * 2. In-app purchase / billing / top-up overlays appearing over games or normal apps (anti-IAP fuse).
 */
object PluginSafetyRules {
    /** Well-known billing / payment packages that must immediately trip the anti-IAP fuse. */
    val PAYMENT_PACKAGES: Set<String> = setOf(
        "com.android.vending",
        "com.eg.android.AlipayGphone",
        "com.unionpay",
        "com.huawei.hms.iap",
        "com.xiaomi.payment",
        "com.heytap.market",
        "com.oppo.market",
        "com.bbk.appstore",
        "com.sec.android.app.billing",
        "com.paypal.android.p2pmobile",
    )

    private val PAYMENT_ACTIVITY_HINTS = listOf(
        "pay", "wallet", "cashier", "billing", "iap", "checkout", "recharge", "topup",
    )

    private val IAP_TEXT_KEYWORDS = listOf(
        "确认支付", "立即支付", "立即付款", "免密支付", "收银台", "微信支付", "支付宝支付",
        "购买宝石", "立即充值", "首充", "确认购买", "支付方式",
        "confirm payment", "pay now", "google play", "complete purchase", "in-app purchase",
    )

    private val CURRENCY_AMOUNT = Regex("[¥￥$＄]\\s*\\d+(\\.\\d{1,2})?|\\d+(\\.\\d{1,2})?\\s*元")

    /** True if the foreground package or activity looks like a payment/IAP billing surface. */
    fun isPaymentSurface(packageName: String?, activityName: String?): Boolean {
        if (packageName != null && packageName in PAYMENT_PACKAGES) return true
        val act = activityName?.lowercase().orEmpty()
        if (act.isNotEmpty() && PAYMENT_ACTIVITY_HINTS.any { it in act }) return true
        return false
    }

    /** True if visible text on an overlay/window strongly indicates an in-app purchase / charge prompt. */
    fun hasIapPromptText(visibleTexts: Iterable<String>): Boolean {
        var sawAmount = false
        for (raw in visibleTexts) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) continue
            val lower = trimmed.lowercase()
            if (IAP_TEXT_KEYWORDS.any { it in lower }) return true
            if (CURRENCY_AMOUNT.containsMatchIn(trimmed)) sawAmount = true
        }
        return sawAmount && visibleTexts.any { t ->
            val l = t.lowercase()
            "购买" in l || "充值" in l || "付款" in l || "支付" in l || "buy" in l || "pay" in l || "purchase" in l
        }
    }

    /**
     * Evaluates whether a plugin with [appScope] may perform an action on [packageName]/[activityName].
     * [blockedPackages] carries the owner's device-level `BLOCK` apps (e.g. banking apps).
     */
    fun evaluateAction(
        appScope: AppScope,
        blockedPackages: Set<String>,
        packageName: String?,
        activityName: String?,
        visibleTexts: Iterable<String> = emptyList(),
    ): SafetyVerdict {
        if (packageName != null && packageName in blockedPackages) {
            return SafetyVerdict.deny("DEVICE_NOT_ALLOWED", "Package $packageName is blocked on this device")
        }
        if (isPaymentSurface(packageName, activityName) || hasIapPromptText(visibleTexts)) {
            return SafetyVerdict.handoff("Payment or in-app purchase surface detected; handed off to owner")
        }
        if (!appScope.allows(packageName)) {
            return SafetyVerdict.deny(
                "DEVICE_NOT_ALLOWED",
                "Foreground package ${packageName ?: "<unknown>"} is outside this plugin's approved app scope",
            )
        }
        return SafetyVerdict.OK
    }
}

/** Host-enforced safety gate passed to every plugin. */
interface SafetyGate {
    fun checkAction(
        packageName: String?,
        activityName: String?,
        visibleTexts: Iterable<String> = emptyList(),
        targetLabel: String? = null,
    ): SafetyVerdict

    fun isStopped(): Boolean
    fun triggerEmergencyStop(reason: String)
}
