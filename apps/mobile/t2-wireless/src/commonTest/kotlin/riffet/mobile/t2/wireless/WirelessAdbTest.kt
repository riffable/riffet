package riffet.mobile.t2.wireless

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WirelessAdbTest {

    @Test
    fun adbPacketRoundTripPreservesHeaderPayloadAndMagic() {
        val cnxn = AdbPacket.cnxn("host::riffet-test")
        val encoded = cnxn.encode()
        assertEquals(24 + "host::riffet-test\u0000".length, encoded.size)

        val decoded = AdbPacket.decode(encoded)
        assertEquals(AdbCommand.A_CNXN, decoded.command)
        assertEquals(AdbCommand.PROTOCOL_VERSION, decoded.arg0)
        assertEquals(AdbCommand.MAX_DATA_V1, decoded.arg1)
        assertContentEquals(cnxn.payload, decoded.payload)
    }

    @Test
    fun adbPacketRejectsCorruptedMagicOrChecksum() {
        val open = AdbPacket.open(7, "shell:id")
        val badMagic = open.encode().copyOf().also { it[20] = (it[20].toInt() xor 0xFF).toByte() }
        assertFailsWith<IllegalArgumentException> { AdbPacket.decode(badMagic) }

        val badChecksum = open.encode().copyOf().also { it[24] = (it[24].toInt() xor 0x01).toByte() }
        assertFailsWith<IllegalArgumentException> { AdbPacket.decode(badChecksum) }
    }

    @Test
    fun bootstrapCommandsRejectInjectionAndParseReadyBanner() {
        val token = "0123456789abcdef0123456789abcdef"
        val cmd = T2BootstrapCommands.launchShellCommand(token = token, width = 1080, height = 2340, dpi = 420)
        assertEquals(
            "shell:CLASSPATH=/data/local/tmp/riffet-t2.dex app_process / riffet.t2.T2Daemon --token $token --width 1080 --height 2340 --dpi 420",
            cmd,
        )

        // Reject shell injection in token or dexPath
        assertFailsWith<IllegalArgumentException> { T2BootstrapCommands.launchShellCommand(token = "abc; rm -rf /") }
        assertFailsWith<IllegalArgumentException> { T2BootstrapCommands.launchShellCommand(dexPath = "/tmp/a.dex;id", token = token) }

        assertTrue(T2BootstrapCommands.isValidPairingCode("123456"))
        assertFalse(T2BootstrapCommands.isValidPairingCode("12345"))
        assertFalse(T2BootstrapCommands.isValidPairingCode("12ab56"))

        val ready = T2BootstrapCommands.parseReadyLine(
            """RIFFET_T2_READY {"port":41943,"displayId":12,"width":1080,"height":2340,"dpi":420,"trusted":true,"ownFocus":true,"frameReady":false,"inputReady":true}""",
        )
        assertNotNull(ready)
        assertEquals(41943, ready.port)
        assertEquals(12, ready.displayId)
        assertTrue(ready.trusted)
        assertTrue(ready.ownFocus)
        assertFalse(ready.rfr1V1)
        assertFalse(ready.mtInputV1)
        assertEquals(0, ready.rotation)

        val readyM3 = T2BootstrapCommands.parseReadyLine(
            """RIFFET_T2_READY {"port":41944,"displayId":13,"width":1080,"height":2340,"dpi":420,"trusted":true,"ownFocus":true,"frameReady":true,"inputReady":true,"vstreamV2":true,"rfr1V1":true,"mtInputV1":true,"rotation":1}""",
        )
        assertNotNull(readyM3)
        assertTrue(readyM3.vstreamV2)
        assertTrue(readyM3.rfr1V1)
        assertTrue(readyM3.mtInputV1)
        assertEquals(1, readyM3.rotation)
        assertNull(T2BootstrapCommands.parseReadyLine("random stdout noise"))
    }
}
