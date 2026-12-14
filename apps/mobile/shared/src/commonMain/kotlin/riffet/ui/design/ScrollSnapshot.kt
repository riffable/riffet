package riffet.ui.design

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import riffet.ui.theme.LocalTabSwitching

@Composable
internal fun rememberListSettled(listState: LazyListState): State<Boolean> =
    remember(listState) { derivedStateOf { !listState.isScrollInProgress } }

internal fun <T> scrollSnapshot(
    shown: T,
    next: T,
    settled: Boolean,
    publishWhileScrolling: (T, T) -> Boolean,
): T = if (shown === next || settled || publishWhileScrolling(shown, next)) next else shown

/** Read incoming snapshots outside composition. Ending a fling re-reads the latest value even
 * when the producer has already gone quiet. A different scope starts with its current snapshot. */
@Composable
internal fun <T> rememberScrollSnapshot(
    listState: LazyListState,
    scopeKey: Any?,
    latest: () -> T,
    publishWhileScrolling: (shown: T, next: T) -> Boolean,
): State<T> {
    val settled by rememberListSettled(listState)
    val tabSwitching by rememberUpdatedState(LocalTabSwitching.current)
    val read by rememberUpdatedState(latest)
    val priority by rememberUpdatedState(publishWhileScrolling)
    val shown = remember(listState, scopeKey) {
        mutableStateOf(Snapshot.withoutReadObservation { latest() }, referentialEqualityPolicy())
    }
    LaunchedEffect(shown) {
        snapshotFlow { scrollSnapshot(shown.value, read(), settled && !tabSwitching(), priority) }
            .collect { shown.value = it }
    }
    return shown
}
