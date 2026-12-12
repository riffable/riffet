package riffet.ui.state

import riffet.contracts.ANDROID_TEMPO_RUN_MS_INDEX_WRITE
import riffet.contracts.ANDROID_TEMPO_RUN_MS_PREFETCH_BUILD
import riffet.contracts.ANDROID_TEMPO_RUN_MS_PREFETCH_PLAN
import riffet.contracts.ANDROID_TEMPO_RUN_MS_PREFETCH_READ
import riffet.contracts.ANDROID_TEMPO_RUN_MS_PREFETCH_SAVE
import riffet.contracts.ANDROID_TEMPO_RUN_MS_SHORTCUT_UPDATE

/** Bounded, restart-free units of optional work. Never call with a cache lock held.
 * Each producer already serializes its own passes. The store owns cancellation and stale checks. */
interface BackgroundWork {
    enum class Slice(val budgetMs: Int) {
        SHORTCUT_UPDATE(ANDROID_TEMPO_RUN_MS_SHORTCUT_UPDATE),
        PREFETCH_PLAN(ANDROID_TEMPO_RUN_MS_PREFETCH_PLAN),
        PREFETCH_READ(ANDROID_TEMPO_RUN_MS_PREFETCH_READ),
        PREFETCH_BUILD(ANDROID_TEMPO_RUN_MS_PREFETCH_BUILD),
        PREFETCH_SAVE(ANDROID_TEMPO_RUN_MS_PREFETCH_SAVE),
        INDEX_WRITE(ANDROID_TEMPO_RUN_MS_INDEX_WRITE),
    }

    suspend fun <T> run(slice: Slice, block: suspend () -> T): T

    object Direct : BackgroundWork {
        override suspend fun <T> run(slice: Slice, block: suspend () -> T): T = block()
    }
}
