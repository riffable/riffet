package riffet.ui.app

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import riffet.ui.platform.AndroidImageFiles

/** Keep access and deletion observers alive across Activity recreation. */
object ImageFileBinding {
    fun install(owner: InstalledWorkbench) {
        AndroidImageFiles.install(owner.imageScope, owner.api, owner.scope)
        owner.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            owner.store.unauthenticated.first { it }
            release(owner)
        }
        owner.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            owner.store.removedSessions.collect { removed ->
                if (!owner.store.unauthenticated.value) {
                    AndroidImageFiles.invalidate(owner.imageScope, removed)
                }
            }
        }
    }

    fun release(owner: InstalledWorkbench) = AndroidImageFiles.release(owner.imageScope)
}
