package riffet.ui.pickers

import riffet.contracts.AccountUsage
import riffet.contracts.ModelDailyQuota
import riffet.contracts.ModelQuota
import riffet.contracts.ModelStatus
import riffet.contracts.UsageAmount
import riffet.contracts.UsageCredits
import riffet.contracts.UsageWindow
import riffet.i18n.L10n
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformUtcOffsetMillis

/* Account usage, quota and load as the native clients phrase them. */

enum class LoadTone { DANGER, WARNING, MUTED }

fun windowName(minutes: Int?): String = when {
    minutes == null || minutes == 0 -> L10n.uiText("usage.windowQuota")
    minutes == 1440 -> L10n.uiText("usage.windowDaily")
    minutes == 10080 -> L10n.uiText("usage.windowWeekly")
    minutes in 40320..44640 -> L10n.uiText("usage.windowMonthly")
    minutes % 60 == 0 -> L10n.uiText("usage.windowHours", minutes / 60)
    else -> L10n.uiText("usage.windowMinutes", minutes)
}

private val WEEKDAY_KEYS = arrayOf(
    "usage.sunday", "usage.monday", "usage.tuesday", "usage.wednesday",
    "usage.thursday", "usage.friday", "usage.saturday",
)

/** When a window resets: relative within a day, weekday + clock within 6 days, date + clock beyond. */
fun resetLabel(iso: String?, now: Long = platformNowMillis(), offsetOf: (Long) -> Long = ::platformUtcOffsetMillis): String? {
    val at = iso?.let(::parseIsoMillis) ?: return null
    val left = at - now
    if (left <= 0) return L10n.uiText("usage.resetSoon")
    val mins = maxOf(1L, (left + 30_000) / 60_000)
    if (mins < 60) return L10n.uiText("usage.resetInMinutes", mins)
    val hrs = (left + 1_800_000) / 3_600_000
    if (hrs < 24) return L10n.uiText("usage.resetInHours", hrs)
    val local = at + offsetOf(at)
    val days = local.floorDiv(86_400_000L)
    val minuteOfDay = local.mod(86_400_000L) / 60_000L
    val clock = "${(minuteOfDay / 60).toString().padStart(2, '0')}:${(minuteOfDay % 60).toString().padStart(2, '0')}"
    if (left < 6 * 86_400_000L) {
        val weekday = L10n.uiText(WEEKDAY_KEYS[(days + 4).mod(7)])
        return L10n.uiText("usage.resetOnWeekday", weekday, clock)
    }
    val (_, month, day) = civilFromDays(days)
    return L10n.uiText("usage.resetOnDate", month, day, clock)
}

/** Above 100% the provider queues requests, which is what a reader needs to see. */
fun loadTone(percent: Int): LoadTone = when {
    percent > 100 -> LoadTone.DANGER
    percent >= 80 -> LoadTone.WARNING
    else -> LoadTone.MUTED
}

fun quotaLabel(quota: ModelQuota): String = when {
    quota.depleted -> "Quota used up"
    quota.remaining != null && quota.limit != null -> "${quota.remaining} of ${quota.limit} left"
    else -> "${remainingPercent(quota.usedPercent)}% left"
}

/** Quotas read as what is left, which is what decides whether to keep using a model. */
fun remainingPercent(used: Int): Int = (100 - used).coerceAtLeast(0)

/** Up to two decimals, without a trailing `.0`: 9.5, 9.25, 10. */
fun formatQuotaAmount(value: Double): String {
    val cents = kotlin.math.round(kotlin.math.abs(value) * 100).toLong()
    val whole = groupThousands(cents / 100)
    val fraction = cents % 100
    val text = when {
        fraction == 0L -> whole
        fraction % 10 == 0L -> "$whole.${fraction / 10}"
        else -> "$whole.${fraction.toString().padStart(2, '0')}"
    }
    return if (value < 0) "-$text" else text
}

fun formatCostMultiplier(value: Double?): String? {
    if (value == null || !value.isFinite() || value < 0) return null
    return "${quotaFigure(value)}×"
}

private val USAGE_DECIMAL = Regex("""\d+(?:\.\d+)?""")
private fun quotaFigure(value: Double, text: String = value.toString()): String =
    if (value == 0.0 || value >= 0.01 && value < 1e13) formatQuotaAmount(value) else text

/** Keep the wire values exact. Round ordinary figures for display and keep the text at the extremes. */
fun formatWindowAmount(amount: UsageAmount?): String? {
    if (amount == null || amount.unit.isBlank()) return null
    fun figure(raw: String): String? {
        if (!USAGE_DECIMAL.matches(raw)) return null
        val number = raw.toDoubleOrNull() ?: return raw
        return quotaFigure(number, raw)
    }
    val remaining = figure(amount.remaining) ?: return null
    val limit = figure(amount.limit) ?: return null
    return "$remaining / $limit ${amount.unit}"
}

/** A daily allowance reads separately from the shared weekly quota beside it. */
fun dailyQuotaLabel(quota: ModelDailyQuota): String =
    "Daily ${formatQuotaAmount(quota.remaining)}/${formatQuotaAmount(quota.limit)} left"

/** Exhausting the daily allowance lowers priority; the model stays usable. */
fun dailyQuotaLowPriorityLabel(): String = "Low priority"

/** Why a model has no quota figure: the provider meters it but its snapshot did not arrive. */
fun quotaUnavailable(status: ModelStatus): Boolean =
    (status.quotaLimited == true && status.quota == null) ||
        (!status.dailyQuotaKey.isNullOrBlank() && status.dailyQuota == null)

fun quotaUnavailableLabel(): String = "Quota unavailable"

/** A unit-bearing balance is separate from the metered allowance. */
fun hasSupplementalCredits(credits: UsageCredits?): Boolean =
    credits != null && !credits.unit.isNullOrBlank() && (credits.unlimited || credits.balance?.let { it.isFinite() && it > 0 } == true)

/** Credit text for a windowless account or an explicit supplemental balance. */
fun accountCreditsLabel(account: AccountUsage): String? {
    val credits = account.credits ?: return null
    if (account.windows.isNotEmpty() && !hasSupplementalCredits(credits)) return null
    val balance = credits.balance?.takeIf { it.isFinite() }
    return when {
        credits.unlimited -> "Unlimited credits"
        balance != null && !credits.unit.isNullOrBlank() -> "${quotaFigure(balance)} ${credits.unit}"
        balance != null -> "${groupThousands(balance.toLong())} credits"
        else -> null
    }
}

/** Whether the account carries any actionable quota reading for pickers. */
fun hasAccountQuota(account: AccountUsage?): Boolean =
    account != null && (account.windows.isNotEmpty() || account.limitReached || accountCreditsLabel(account) != null)

/** The account's plan as a reader names it: `max_5x` reads `Max 5x`. */
fun planName(account: AccountUsage): String? =
    account.plan?.takeIf { it.isNotBlank() }?.replace('_', ' ')?.replaceFirstChar { it.uppercaseChar() }

/** The metered window with the least left, the one that runs out first; null when none is metered. */
fun tightestWindow(account: AccountUsage): UsageWindow? = account.windows.maxByOrNull { it.usedPercent }

/** A window's share left on one line, `5h 33% left`. */
fun windowLeftLabel(window: UsageWindow): String {
    val minutes = window.windowMinutes
    val left = remainingPercent(window.usedPercent)
    return when {
        minutes == null || minutes == 0 -> L10n.uiText("usage.left", left)
        minutes == 1440 -> L10n.uiText("usage.dailyLeft", left)
        minutes == 10080 -> L10n.uiText("usage.weeklyLeft", left)
        minutes in 40320..44640 -> L10n.uiText("usage.monthlyLeft", left)
        minutes % 60 == 0 -> L10n.uiText("usage.hoursLeft", minutes / 60, left)
        else -> L10n.uiText("usage.minutesLeft", minutes, left)
    }
}

/** Below this share left, a window turns to warning; at none it is danger. */
const val LOW_QUOTA_LEFT = 20

/** One line for provider settings: plan, metered windows, limit status and credit balance. */
fun accountSummary(account: AccountUsage, now: Long = platformNowMillis(), offsetOf: (Long) -> Long = ::platformUtcOffsetMillis): String {
    val plan = planName(account)
    val windows = account.windows.map { windowSummary(it, now, offsetOf) }
    val hasZeroWindow = account.windows.any { remainingPercent(it.usedPercent) <= 0 }
    val limit = if (account.limitReached && !hasZeroWindow) "Limit reached" else null
    val credits = if (limit == null || hasSupplementalCredits(account.credits)) accountCreditsLabel(account) else null
    return (listOfNotNull(plan) + windows + listOfNotNull(limit, credits)).joinToString(" · ")
}

private fun windowSummary(window: UsageWindow, now: Long, offsetOf: (Long) -> Long): String =
    listOfNotNull(
        L10n.uiText("usage.windowSummary", windowName(window.windowMinutes), remainingPercent(window.usedPercent)),
        formatWindowAmount(window.amount),
        resetLabel(window.resetsAt, now, offsetOf),
    ).joinToString(" · ")

private fun groupThousands(value: Long): String = value.toString().reversed().chunked(3).joinToString(",").reversed()

fun withoutUsageSupplement(usage: riffet.contracts.NativeBackendUsage?): riffet.contracts.NativeBackendUsage? =
    usage?.let { if (it.summary == null) it else it.copy(summary = null) }

data class UsageSupplementItem(val label: String, val value: String)

/** The plugin-supplied items share the existing account and app language. */
fun usageSupplement(usage: riffet.contracts.NativeBackendUsage?, creditsValue: (riffet.contracts.UsageCredits) -> String?): List<UsageSupplementItem> =
    usage?.summary?.items.orEmpty().mapNotNull { item ->
        when (item.kind) {
            "credits" -> usage?.account?.takeIf { it.windows.isNotEmpty() || it.limitReached }?.credits?.takeIf { it.unit.isNullOrBlank() }?.let(creditsValue)
                ?.let { UsageSupplementItem("Credits", it) }
            "count" -> {
                val label = riffet.shared.localizedPluginText(item.label, L10n.locale)?.takeIf { it.isNotBlank() }
                val count = item.count?.takeIf { it >= 0 }
                if (label != null && count != null) UsageSupplementItem(label, groupThousands(count)) else null
            }
            else -> null
        }
    }.distinct()

/** `YYYY-MM-DDTHH:MM:SS(.fff)Z`, the only shape the server sends; anything else is no time. */
fun parseIsoMillis(value: String): Long? {
    val match = ISO_INSTANT.find(value) ?: return null
    val parts = match.groupValues
    val days = daysFromCivil(parts[1].toInt(), parts[2].toInt(), parts[3].toInt())
    val millis = parts[7].padEnd(3, '0').ifEmpty { "000" }.toInt()
    return ((days * 24 + parts[4].toLong()) * 60 + parts[5].toLong()) * 60_000 + parts[6].toLong() * 1000 + millis
}

private val ISO_INSTANT = Regex("""^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3})\d*)?Z$""")

// Howard Hinnant's civil-date algorithms: proleptic Gregorian, days since 1970-01-01.
private fun daysFromCivil(year: Int, month: Int, day: Int): Long {
    val y = (if (month <= 2) year - 1 else year).toLong()
    val era = y.floorDiv(400)
    val yoe = y - era * 400
    val doy = (153 * (if (month > 2) month - 3 else month + 9) + 2) / 5 + day - 1
    val doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
    return era * 146097 + doe - 719468
}

private fun civilFromDays(days: Long): Triple<Int, Int, Int> {
    val z = days + 719468
    val era = z.floorDiv(146097)
    val doe = z - era * 146097
    val yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
    val doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
    val mp = (5 * doy + 2) / 153
    val day = (doy - (153 * mp + 2) / 5 + 1).toInt()
    val month = (if (mp < 10) mp + 3 else mp - 9).toInt()
    return Triple((yoe + era * 400 + if (month <= 2) 1 else 0).toInt(), month, day)
}
