package riffet.netcap

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class WgTunnelConfigJsonTest {
    @Test
    fun encodesAllFieldsWithRustExpectedNames() {
        val json = WgTunnelConfig(
            privateKey = "priv",
            peerPublicKey = "peer",
            presharedKey = "psk",
            endpointHost = "vpn.example.com",
            endpointPort = 80,
            protocol = "tcp",
            protocolMode = 1,
            mtu = 1380,
            dns = listOf("10.8.8.18"),
            allowedCidrs = listOf("10.0.0.0/8"),
            addresses = listOf("10.255.202.158/19"),
            handshakeIdentifier = "CorpLink v1 vpn@feilian-----------",
            persistentKeepalive = 10,
        ).toJson()

        // Field names must match crates/riffet-wg/src/config.rs serde aliases exactly.
        listOf(
            "\"privateKey\":\"priv\"",
            "\"peerPublicKey\":\"peer\"",
            "\"presharedKey\":\"psk\"",
            "\"endpointHost\":\"vpn.example.com\"",
            "\"endpointPort\":80",
            "\"protocol\":\"tcp\"",
            "\"protocolMode\":1",
            "\"mtu\":1380",
            "\"dns\":[\"10.8.8.18\"]",
            "\"allowedCidrs\":[\"10.0.0.0/8\"]",
            "\"addresses\":[\"10.255.202.158/19\"]",
            "\"handshakeIdentifier\":\"CorpLink v1 vpn@feilian-----------\"",
            "\"persistentKeepalive\":10",
        ).forEach { fragment ->
            assertTrue(json.contains(fragment), "missing $fragment in $json")
        }
    }

    @Test
    fun omitsNullableValuesAsNullAndEscapesSpecialChars() {
        val json = WgTunnelConfig(
            privateKey = "p",
            peerPublicKey = "q",
            endpointHost = "h",
            endpointPort = 51820,
            handshakeIdentifier = "a\"b\\c\n",
        ).toJson()

        assertTrue(json.contains("\"presharedKey\":null"), json)
        assertTrue(json.contains("\"protocolMode\":null"), json)
        assertTrue(json.contains("\"handshakeIdentifier\":\"a\\\"b\\\\c\\n\""), json)
        // Defaults are present.
        assertTrue(json.contains("\"protocol\":\"udp\""), json)
        assertTrue(json.contains("\"mtu\":1280"), json)
        assertTrue(json.contains("\"persistentKeepalive\":10"), json)
    }

    @Test
    fun emptyListsEncodeAsEmptyArrays() {
        val json = WgTunnelConfig("p", "q", endpointHost = "h", endpointPort = 1).toJson()
        assertEquals(
            "{\"privateKey\":\"p\",\"peerPublicKey\":\"q\",\"presharedKey\":null," +
                "\"endpointHost\":\"h\",\"endpointPort\":1,\"protocol\":\"udp\"," +
                "\"protocolMode\":null,\"mtu\":1280,\"dns\":[],\"allowedCidrs\":[]," +
                "\"addresses\":[],\"handshakeIdentifier\":null,\"persistentKeepalive\":10}",
            json,
        )
    }
}
