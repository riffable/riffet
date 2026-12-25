package riffet.mobile.plugin

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Priority classes for coordinating shared displays across remote sessions and mobile plugins. */
enum class LeasePriority(val rank: Int) {
    /** Low-priority reactive plugins (e.g. GKD ad-skip / popup dismissal). */
    BACKGROUND_REFLEX(10),

    /** Exclusive foreground controllers (remote `screen-agent` batches or visual gesture sequences). */
    FOREGROUND_EXCLUSIVE(50),

    /** Owner emergency stop or safety confirmation sheet. */
    CRITICAL(100),
}

/**
 * Coordinates screen ownership per `displayId` without holding a coarse lock across human
 * confirmation dialogs (docs/MOBILE-PLUGINS.md §2.1).
 *
 * Key invariants:
 * - Only one [LeasePriority.FOREGROUND_EXCLUSIVE] holder executes per display at a time.
 * - Background reflex rules use [tryWithReflexSlot] (non-blocking): if an exclusive holder is active
 *   and did not opt into `allowObstacleClear`, reflex skips immediately instead of queuing stale taps.
 * - When an obstacle-clearing reflex rule DOES run during an exclusive lease, it records itself so
 *   the exclusive holder reports `intervenedBy` cleanly.
 */
class ScreenArbiter {
    private class DisplayState {
        val exclusiveMutex = Mutex()
        val stateMutex = Mutex()
        var activeOwner: String? = null
        var activePriority: LeasePriority? = null
        var allowObstacleClear: Boolean = false
        var persistentLease: Boolean = false
        val interventions = mutableListOf<String>()
    }

    private val registryMutex = Mutex()
    private val displays = mutableMapOf<Int, DisplayState>()

    private suspend fun display(displayId: Int): DisplayState =
        registryMutex.withLock { displays.getOrPut(displayId) { DisplayState() } }

    /**
     * Runs [block] holding an exclusive foreground lease on [displayId].
     * Returns the block's result together with any reflex interventions recorded while active.
     */
    suspend fun <T> withExclusiveLease(
        ownerId: String,
        displayId: Int = 0,
        priority: LeasePriority = LeasePriority.FOREGROUND_EXCLUSIVE,
        allowObstacleClear: Boolean = false,
        block: suspend () -> T,
    ): Pair<T, List<String>> {
        val d = display(displayId)
        return d.exclusiveMutex.withLock {
            d.stateMutex.withLock {
                d.activeOwner = ownerId
                d.activePriority = priority
                d.allowObstacleClear = allowObstacleClear
                d.interventions.clear()
            }
            try {
                val result = block()
                val recorded = d.stateMutex.withLock { d.interventions.toList() }
                result to recorded
            } finally {
                d.stateMutex.withLock {
                    if (d.activeOwner == ownerId) {
                        d.activeOwner = null
                        d.activePriority = null
                        d.allowObstacleClear = false
                        d.interventions.clear()
                    }
                }
            }
        }
    }

    /**
     * Non-blocking check + execution slot for [LeasePriority.BACKGROUND_REFLEX] rules.
     * Returns `null` immediately if the display is held by an exclusive controller that does not
     * allow obstacle clearing (or if another reflex click is currently in flight).
     */
    suspend fun <T> tryWithReflexSlot(
        ownerId: String,
        displayId: Int = 0,
        isObstacleClear: Boolean = true,
        ruleTag: String? = null,
        block: suspend () -> T,
    ): T? {
        val d = display(displayId)
        val canRun = d.stateMutex.withLock {
            when (d.activePriority) {
                null -> true
                LeasePriority.FOREGROUND_EXCLUSIVE -> isObstacleClear && d.allowObstacleClear
                LeasePriority.BACKGROUND_REFLEX, LeasePriority.CRITICAL -> false
            }
        }
        if (!canRun) return null

        val acquiredIdle = d.exclusiveMutex.tryLock()
        if (acquiredIdle) {
            d.stateMutex.withLock {
                d.activeOwner = ownerId
                d.activePriority = LeasePriority.BACKGROUND_REFLEX
            }
            return try {
                block()
            } finally {
                d.stateMutex.withLock {
                    if (d.activeOwner == ownerId) {
                        d.activeOwner = null
                        d.activePriority = null
                    }
                }
                d.exclusiveMutex.unlock()
            }
        }

        val allowedInterstitial = d.stateMutex.withLock {
            d.activePriority == LeasePriority.FOREGROUND_EXCLUSIVE && isObstacleClear && d.allowObstacleClear
        }
        if (!allowedInterstitial) return null

        val value = block()
        if (ruleTag != null) {
            d.stateMutex.withLock {
                if (d.activePriority == LeasePriority.FOREGROUND_EXCLUSIVE) {
                    d.interventions += ruleTag
                }
            }
        }
        return value
    }

    /**
     * Non-blocking acquisition of a persistent exclusive lease across multiple remote calls (e.g.
     * `realtime-canvas` holding the main display mutually exclusively with audit mode).
     * Returns `false` immediately if any exclusive controller or reflex slot currently holds [displayId].
     */
    suspend fun tryAcquireLease(
        ownerId: String,
        displayId: Int = 0,
        priority: LeasePriority = LeasePriority.FOREGROUND_EXCLUSIVE,
        allowObstacleClear: Boolean = false,
    ): Boolean {
        val d = display(displayId)
        if (!d.exclusiveMutex.tryLock()) return false
        d.stateMutex.withLock {
            d.activeOwner = ownerId
            d.activePriority = priority
            d.allowObstacleClear = allowObstacleClear
            d.persistentLease = true
            d.interventions.clear()
        }
        return true
    }

    /** Releases a persistent lease previously acquired by [ownerId] via [tryAcquireLease]. */
    suspend fun releaseLease(ownerId: String, displayId: Int = 0): Boolean {
        val d = display(displayId)
        val shouldUnlock = d.stateMutex.withLock {
            if (!d.persistentLease || d.activeOwner != ownerId) return@withLock false
            d.activeOwner = null
            d.activePriority = null
            d.allowObstacleClear = false
            d.persistentLease = false
            d.interventions.clear()
            true
        }
        if (shouldUnlock) {
            d.exclusiveMutex.unlock()
        }
        return shouldUnlock
    }

    /** Snapshot of who currently owns [displayId], for diagnostics and tests. */
    suspend fun currentOwner(displayId: Int = 0): Pair<String?, LeasePriority?> {
        val d = display(displayId)
        return d.stateMutex.withLock { d.activeOwner to d.activePriority }
    }

    /** Convenience owner-id snapshot for [displayId], or `null` when idle. */
    suspend fun activeOwner(displayId: Int = 0): String? = currentOwner(displayId).first
}
