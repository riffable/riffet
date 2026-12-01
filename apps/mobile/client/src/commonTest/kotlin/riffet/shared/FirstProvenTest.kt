package riffet.shared

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Finding the server's address (RiffetConnection.reach): every known address at once, a dropped one costs one timeout. */
class FirstProvenTest {
    private val mdns = "http://mac.local:4337"
    private val ip = "http://192.168.1.234:4337"
    private val stale = "http://10.74.48.205:4337"

    @Test
    fun aDroppedAddressCostsOneTimeoutNotOneEach() = runTest {
        // The saved `.local` route resolves to an address this network drops; the paired IP answers.
        val found = firstProven(listOf(mdns, stale, ip)) { url ->
            if (url == ip) { delay(40); true } else { delay(3_000); false }
        }
        assertEquals(ip, found)
        assertTrue(currentTime < 1_000, "took $currentTime ms")
    }

    @Test
    fun aConcreteAddressIsPreferredWhenBothAnswer() = runTest {
        val found = firstProven(listOf(mdns, ip)) { url -> delay(if (url == mdns) 10 else 120); true }
        assertEquals(ip, found)
    }

    @Test
    fun aSlowPreferredAddressDoesNotHoldBackOneThatAnswered() = runTest {
        val found = firstProven(listOf(ip, mdns)) { url -> if (url == mdns) { delay(10); true } else { delay(3_000); true } }
        assertEquals(mdns, found)
        assertTrue(currentTime < 1_000, "took $currentTime ms")
    }

    @Test
    fun noneProvenIsNull() = runTest {
        assertNull(firstProven(listOf(mdns, ip)) { delay(3_000); false })
        assertNull(firstProven(emptyList()) { true })
    }
}
