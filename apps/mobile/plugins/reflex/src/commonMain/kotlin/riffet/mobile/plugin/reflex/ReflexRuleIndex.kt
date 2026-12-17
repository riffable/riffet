package riffet.mobile.plugin.reflex

/**
 * O(1)-ish `(packageName, activityName)` lookup index over the active rule set.
 *
 * Rules are registered under a handful of constant keys:
 * - package-level key `pkg` (rule has no `activityIds`),
 * - exact activity keys `pkg|activity` (and the simple-class-name form),
 * - wildcard-app keys `*` / `*|activity` for rules with empty `appIds`.
 *
 * Query performs a constant number of hash lookups, then [ReflexRule.appliesTo] re-checks scope.
 */
class ReflexRuleIndex(rules: List<ReflexRule> = emptyList()) {
    private val exact = HashMap<String, MutableList<ReflexRule>>()
    private val byPackage = HashMap<String, MutableList<ReflexRule>>()

    init {
        rebuild(rules)
    }

    fun rebuild(rules: List<ReflexRule>) {
        exact.clear()
        byPackage.clear()
        for (rule in rules) register(rule)
    }

    private fun register(rule: ReflexRule) {
        val appKeys = if (rule.appIds.isEmpty()) listOf(WILDCARD) else rule.appIds
        if (rule.activityIds.isEmpty()) {
            for (app in appKeys) byPackage.getOrPut(app) { ArrayList() } += rule
        } else {
            for (app in appKeys) {
                for (activity in rule.activityIds) {
                    val simple = activity.substringAfterLast('.')
                    exact.getOrPut("$app|$activity") { ArrayList() } += rule
                    if (simple != activity) {
                        exact.getOrPut("$app|$simple") { ArrayList() } += rule
                    }
                }
            }
        }
    }

    fun query(packageName: String?, activityName: String?): List<ReflexRule> {
        val found = LinkedHashSet<ReflexRule>()
        if (packageName != null) {
            byPackage[packageName]?.let { found.addAll(it) }
            byPackage[WILDCARD]?.let { found.addAll(it) }
        } else {
            byPackage[WILDCARD]?.let { found.addAll(it) }
        }
        if (activityName != null) {
            val simple = activityName.substringAfterLast('.')
            if (packageName != null) {
                addExact("$packageName|$activityName", found)
                addExact("$packageName|$simple", found)
            }
            addExact("$WILDCARD|$activityName", found)
            addExact("$WILDCARD|$simple", found)
        }
        return found.filter { it.appliesTo(packageName, activityName) }
    }

    private fun addExact(key: String, out: MutableSet<ReflexRule>) {
        exact[key]?.let { out.addAll(it) }
    }

    private companion object {
        const val WILDCARD = "*"
    }
}
