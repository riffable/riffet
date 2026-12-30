package riffet.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.RectPx
import riffet.shared.ScreenNode
import riffet.shared.ScreenRead
import riffet.shared.ScreenWindow

class ScreenObserverTest {
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun cancelledScreenshotUsesItsSlotButCancelledWaitDoesNot() = runTest {
        val shots = ScreenshotThrottle(350) { testScheduler.currentTime }
        val watch = launch(start = CoroutineStart.UNDISPATCHED) {
            shots.capture { awaitCancellation() }
        }
        watch.cancelAndJoin()
        val queued = launch { shots.capture { error("Still inside the screenshot interval") } }
        delay(100)
        queued.cancelAndJoin()
        assertEquals(350L, shots.capture { testScheduler.currentTime })
    }

    private val place = ForegroundPlace("test.app", windowId = 3)
    private val toolbar = ScreenNode(editable = true, text = "example.test", right = 100, bottom = 15)
    private val content = ScreenNode(className = "android.webkit.WebView", top = 15, right = 100, bottom = 90)
    private val root = ScreenNode(right = 100, bottom = 100, children = listOf(toolbar, content))
    private val app = ScreenWindow(3, "app", place.packageName, active = true, root = root)
    private fun read(vararg windows: ScreenWindow) = ScreenRead(windows.toList(), 100, 100)

    @Test
    fun supplementsOnlyAnUnreadableBodyAndPreservesItsDisplayCoordinates() {
        assertEquals(RectPx(0, 15, 100, 90), read(app).autoScreenshotArea(place))
        assertEquals(RectPx(0, 0, 100, 100), read(app.copy(root = root.copy(children = emptyList()))).autoScreenshotArea(place))
        val readable = ScreenNode(text = "Read article", top = 30, right = 90, bottom = 45)
        for (body in listOf(content.copy(top = 55), content.copy(children = listOf(readable)), content.copy(clickable = true))) {
            assertNull(read(app.copy(root = root.copy(children = listOf(toolbar, body)))).autoScreenshotArea(place))
        }
    }

    @Test
    fun suppressesUnknownSurfacesSecretsAndTransientLayers() {
        for (window in listOf(app.copy(root = null), app.copy(truncated = true), app.copy(active = false),
            app.copy(id = 5), app.copy(packageName = "other.app"))) {
            assertNull(read(window).autoScreenshotArea(place))
        }
        for (layer in listOf("ime", "overlay", "app", "other", "system")) {
            val cover = ScreenWindow(4, layer, null, active = layer == "system", root = null)
            assertNull(read(cover, app).autoScreenshotArea(place))
        }
        for (field in listOf(toolbar.copy(password = true), toolbar.copy(focused = true), ScreenNode(text = "unknown bounds"))) {
            assertNull(read(app.copy(root = root.copy(children = listOf(field, content)))).autoScreenshotArea(place))
        }
        assertNull(read(app).autoScreenshotArea(place.copy(displayId = 1)))
        assertNull(read(app).autoScreenshotArea(place.copy(activityName = "test.CheckoutActivity")))
    }
}
