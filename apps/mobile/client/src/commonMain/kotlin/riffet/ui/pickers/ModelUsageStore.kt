package riffet.ui.pickers

import kotlin.time.Clock
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import riffet.contracts.MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS
import riffet.contracts.MODEL_PICKER_BUDGET_STORED_SCOPES
import riffet.contracts.NativeBackendUsage
import riffet.contracts.RiffetJson
import riffet.shared.AppPreferences

/**
 * The last successful quota/load read per scope (`backend|project|provider`), kept on this device so
 * the model picker shows figures at once and replaces them with the fresh read.
 *
 * At most [MODEL_PICKER_BUDGET_STORED_SCOPES] scopes, least recently written dropped first; a scope
 * older than [MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS] is not shown. A failed or corrupt stored value reads as absent.
 */
class ModelUsageStore internal constructor(
    private val preferences: AppPreferences,
    private val now: () -> Long,
) {
    constructor(preferences: AppPreferences) : this(preferences, { Clock.System.now().toEpochMilliseconds() })

    @Serializable
    private class Entry(val scope: String, val at: Long, val usage: NativeBackendUsage)

    /** Reuse the decoded list until another surface writes a new one. */
    private var entries: List<Entry>? = null
    private var storedEntries: String? = null

    private fun read(): List<Entry> {
        val stored = preferences.string(KEY)
        val decoded = entries?.takeIf { stored == storedEntries } ?: stored
            ?.let { text -> runCatching { RiffetJson.instance.decodeFromString<List<Entry>>(text) }.getOrNull() }
            .orEmpty()
        storedEntries = stored
        val oldest = now() - MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS
        return decoded.filter { it.at >= oldest }.also { entries = it }
    }

    fun load(scope: String): NativeBackendUsage? = read().firstOrNull { it.scope == scope }?.usage?.copy(summary = null)

    fun save(scope: String, usage: NativeBackendUsage) {
        val kept = read().filter { it.scope != scope } + Entry(scope, now(), usage.copy(summary = null))
        write(kept.takeLast(MODEL_PICKER_BUDGET_STORED_SCOPES))
    }

    fun invalidate(scope: String) {
        val previous = read()
        val kept = previous.filter { it.scope != scope }
        if (kept.size != previous.size) write(kept)
    }

    private fun write(kept: List<Entry>) {
        val stored = RiffetJson.instance.encodeToString(kept)
        preferences.setString(KEY, stored)
        storedEntries = stored
        entries = kept
    }

    /** Forgets every stored figure, e.g. after a provider credential changed. */
    fun clear() {
        entries = emptyList()
        storedEntries = null
        preferences.setString(KEY, null)
    }

    private companion object {
        const val KEY = "model-usage-v1"
    }
}
