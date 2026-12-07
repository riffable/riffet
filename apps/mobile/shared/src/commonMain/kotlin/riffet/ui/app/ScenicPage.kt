package riffet.ui.app

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue

/**
 * Whether the tab root in view draws its own scene down to the bottom edge (a new-session page's 天空, mobile.md
 * §9.13), so the bar does not fade the page's colour in under itself. The tab shell ([TabChrome]) creates it and
 * lives with it; only the active tab root claims it ([ClaimScenicPage]), and the claim goes when the page stops
 * being active or leaves.
 */
@Stable
internal class ScenicPageClaim {
    var claimed: Boolean by mutableStateOf(false)
        private set
    private var owner: Any? = null

    fun claim(owner: Any) {
        this.owner = owner
        claimed = true
    }

    fun release(owner: Any) {
        if (this.owner !== owner) return
        this.owner = null
        claimed = false
    }
}

/** Claims [ScenicPageClaim] while this page is the active tab root; drops it as soon as it is not, and on leaving. */
@Composable
internal fun ClaimScenicPage() {
    val claim = LocalTabChrome.current?.scenic ?: return
    val active = LocalPageActive.current
    val owner = remember { Any() }
    SideEffect { if (active) claim.claim(owner) else claim.release(owner) }
    DisposableEffect(claim) { onDispose { claim.release(owner) } }
}
