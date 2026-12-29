package riffet.ui.timeline

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ToolImageSourceTest {
    @Test
    fun previewAndOriginalKeepTheSamePeerAndSnapshot() {
        val original = "https://entry/api/servers/peer/sessions/s-1/media?snapshot=blob%3Aabc#page"
        val preview = imageUrlWithEdge(original, 1080)
        assertEquals("https://entry/api/servers/peer/sessions/s-1/media?snapshot=blob%3Aabc&maxEdge=1080#page", preview)
        assertEquals(original, imageUrlWithEdge(preview, null))
        val rendered = "https://entry/api/attachments/a?render=preview"
        assertEquals(rendered, imageUrlWithEdge(rendered, 1080))
    }

    @Test
    fun classifiesSessionBlobUrisAsServerPaths() {
        val blob = "/api/sessions/s-1/blobs/2787f14f36e8cd732936c31148fc24ad35fbe3c0fd02e90ccb52957b71dc198b"
        assertEquals(
            ImageSource.ServerPath(blob),
            toolImageSource(snapshotPath = null, path = null, dataUrl = blob, projectId = "p-1"),
        )
    }

    @Test
    fun classifiesSnapshotProjectFileDataUrlAndWebSources() {
        assertEquals(
            ImageSource.ServerPath("/api/sessions/s-1/media?snapshot=blob%3Aabc"),
            toolImageSource(snapshotPath = "/api/sessions/s-1/media?snapshot=blob%3Aabc", path = "a.png", dataUrl = "data:image/png;base64,AA==", projectId = "p-1"),
        )
        assertEquals(
            ImageSource.ProjectFile("p-1", "docs/shot.png"),
            toolImageSource(snapshotPath = null, path = "docs/shot.png", dataUrl = "data:image/png;base64,AA==", projectId = "p-1"),
        )
        assertEquals(
            ImageSource.DataUrl("data:image/jpeg;base64,/9j/4AAQ"),
            toolImageSource(snapshotPath = null, path = null, dataUrl = "data:image/jpeg;base64,/9j/4AAQ", projectId = "p-1"),
        )
        assertEquals(
            ImageSource.Web("https://example.com/shot.png"),
            toolImageSource(snapshotPath = null, path = null, dataUrl = "https://example.com/shot.png", projectId = "p-1"),
        )
        assertNull(toolImageSource(snapshotPath = null, path = "outside.png", dataUrl = null, projectId = null))
    }
}
