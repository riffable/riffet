package riffet.ui.platform

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ImagePolicyTest {
    @Test
    fun onlyVersionedEntryResourcesAreEligible() {
        val base = "https://entry"
        val path = "sessions/s/media?snapshot=blob%3A" + "a".repeat(64)
        val url = "$base/api/$path"
        assertTrue(cacheableImageRoute(base, url))
        assertTrue(cacheableImageRoute(base, "$url&maxEdge=1080"))
        assertTrue(cacheableImageRoute(base, "$base/api/attachments/4f177060-b104-4c6c-bbd4-145ec3cb8480"))
        assertFalse(cacheableImageRoute(base, "$base/api/servers/peer/$path"))
        assertFalse(cacheableImageRoute(base, "https://other/api/$path"))
        assertFalse(cacheableImageRoute(base, "$base/api/projects/p/file/image?path=shot.png"))
        assertFalse(cacheableImageRoute(base, "$base/api/sessions/s/media?snapshot=mutable"))
        assertFalse(cacheableImageRoute(base, "$url&path=shot.png"))
        assertFalse(cacheableImageRoute(base, "$url&snapshot=mutable"))
    }

    @Test
    fun conflictingOrMissingCacheDirectivesCannotPersistAResponse() {
        assertEquals(60L, imageMaxAgeSeconds(listOf("private, max-age=60")))
        assertNull(imageMaxAgeSeconds(emptyList()))
        assertNull(imageMaxAgeSeconds(listOf("private, max-age=60", "NO-STORE")))
        assertNull(imageMaxAgeSeconds(listOf("max-age=60, no-cache")))
        assertNull(imageMaxAgeSeconds(listOf("max-age=0")))
        assertNull(imageMaxAgeSeconds(listOf("max-age=10", "max-age=20")))
    }
}
