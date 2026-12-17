package riffet.ui.workspace

import kotlinx.serialization.Serializable
import riffet.contracts.Session

/*
 * Automatic call split pane lifecycle, ported from `apps/web/src/app/workspace/callSplits.ts`
 * (docs/AGENT-CALLS.md §6, docs/design/DECISIONS.md 2026-12-09).
 *
 * Rules:
 * - Opening a call from its caller opens the callee in an adjacent split pane (`active = true`).
 * - Switching to another session (`!= callerId && != calleeId`) suspends the active split
 *   (`active = false`) so the pane folds automatically, while remembering the last viewed call.
 * - Returning to the original caller restores the remembered callee if it is still a live,
 *   unarchived scoped child (`origin.kind in {call, room}`).
 * - Manually closing the split forgets that entry so returning to the caller will NOT re-open it.
 */

private const val MAX_CALL_SPLITS = 100

@Serializable
data class CallSplitEntry(
    val callerId: String,
    val calleeId: String,
    val active: Boolean = false,
)

/** Whether [session] is a call/room child owned by [callerId]. */
fun isScopedCallChild(session: Session?, callerId: String): Boolean {
    val origin = session?.origin ?: return false
    return (origin.kind == "call" || origin.kind == "room") && origin.sessionId == callerId
}

/** Whether a call target should open in a side split rather than full-page navigation. */
fun canOpenInCallSplit(callee: Session?, callerId: String): Boolean {
    if (callee == null) return false
    if (callee.archivedAt != null) return false
    if (callee.agentMemberId != null) return false
    return isScopedCallChild(callee, callerId)
}

fun activeCallSplit(splits: List<CallSplitEntry>): CallSplitEntry? =
    splits.firstOrNull()?.takeIf { it.active }

/** Records `(callerId, calleeId)` as the single active call split at index 0. */
fun rememberCallSplit(
    splits: List<CallSplitEntry>,
    callerId: String,
    calleeId: String,
    limit: Int = MAX_CALL_SPLITS,
): List<CallSplitEntry> {
    if (callerId.isEmpty() || calleeId.isEmpty() || callerId == calleeId) return splits
    val rest = splits
        .filter { it.callerId != callerId }
        .map { if (it.active) it.copy(active = false) else it }
    return (listOf(CallSplitEntry(callerId = callerId, calleeId = calleeId, active = true)) + rest).take(limit)
}

/** Suspends the active call split when leaving the caller to an unrelated session (or home/page when `nextSessionId == null`). */
fun suspendCallSplit(splits: List<CallSplitEntry>, nextSessionId: String?): List<CallSplitEntry> {
    val current = activeCallSplit(splits) ?: return splits
    if (nextSessionId != null && (nextSessionId == current.callerId || nextSessionId == current.calleeId)) return splits
    return listOf(current.copy(active = false)) + splits.drop(1)
}

/** Restores the last viewed call for [sessionId] when returning to a caller with a suspended split whose callee is in [liveCalleeIds]. */
fun restoreCallSplit(
    splits: List<CallSplitEntry>,
    sessionId: String,
    liveCalleeIds: Set<String>,
): List<CallSplitEntry> {
    if (activeCallSplit(splits)?.callerId == sessionId) return splits
    val match = splits.firstOrNull { it.callerId == sessionId } ?: return splits
    if (match.calleeId !in liveCalleeIds) {
        return splits.filterNot { it.callerId == sessionId }
    }
    return rememberCallSplit(splits, match.callerId, match.calleeId)
}

/** Manual close forgets the matching entry (active or suspended) so it does not auto-reopen. */
fun closeCallSplit(
    splits: List<CallSplitEntry>,
    callerId: String? = null,
    calleeId: String? = null,
): List<CallSplitEntry> {
    if (callerId == null && calleeId == null) {
        return if (activeCallSplit(splits) != null) splits.drop(1) else splits
    }
    return splits.filterNot { entry ->
        (callerId != null && entry.callerId == callerId) || (calleeId != null && entry.calleeId == calleeId)
    }
}

/** Drops any call splits referencing deleted/archived session ids. */
fun pruneCallSplits(splits: List<CallSplitEntry>, removedIds: Set<String>): List<CallSplitEntry> {
    if (splits.isEmpty() || removedIds.isEmpty()) return splits
    return splits.filterNot { it.callerId in removedIds || it.calleeId in removedIds }
}
