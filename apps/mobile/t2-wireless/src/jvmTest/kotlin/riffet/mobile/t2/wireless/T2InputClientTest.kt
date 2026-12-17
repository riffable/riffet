package riffet.mobile.t2.wireless

import kotlinx.coroutines.runBlocking
import java.io.BufferedReader
import java.io.DataOutputStream
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class T2InputClientTest {

    @Test
    fun handshakeThenFireAndForgetLinesAreDelivered() = runBlocking {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val received = mutableListOf<String>()
        val latch = java.util.concurrent.CountDownLatch(3)
        val serverThread = thread {
            server.use { ss ->
                val sock = ss.accept()
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                val handshake = reader.readLine()
                assertTrue(handshake.contains("\"op\":\"input\""), handshake)
                assertTrue(handshake.contains("\"token\":\"input-token\""), handshake)
                val out = DataOutputStream(sock.getOutputStream())
                out.write("{\"ok\":true,\"role\":\"input\"}\n".toByteArray())
                out.flush()
                repeat(3) {
                    received += reader.readLine()
                    latch.countDown()
                }
            }
        }
        try {
            val client = T2InputClient.connect(server.localPort, "input-token")
            client.sendLine("""{"op":"pointer","target":"virtual","phase":"down","x":120,"y":340}""")
            client.sendLine("""{"op":"pointer","target":"virtual","phase":"up","x":120,"y":340}""")
            client.sendLine("""{"op":"key","target":"main","keyCode":4}""")
            assertTrue(latch.await(2, java.util.concurrent.TimeUnit.SECONDS))
            assertEquals("""{"op":"pointer","target":"virtual","phase":"down","x":120,"y":340}""", received[0])
            assertEquals("""{"op":"pointer","target":"virtual","phase":"up","x":120,"y":340}""", received[1])
            assertEquals("""{"op":"key","target":"main","keyCode":4}""", received[2])
            client.close()
        } finally {
            server.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun rejectedHandshakeThrows() = runBlocking {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread {
            server.use { ss ->
                val sock = ss.accept()
                val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.UTF_8))
                reader.readLine()
                val out = DataOutputStream(sock.getOutputStream())
                out.write("{\"ok\":false,\"code\":\"T2_BAD_TOKEN\",\"message\":\"bad token\"}\n".toByteArray())
                out.flush()
                Thread.sleep(300)
            }
        }
        try {
            val error = assertFailsWith<T2InputClient.T2InputException> {
                T2InputClient.connect(server.localPort, "wrong")
            }
            assertEquals("T2_BAD_TOKEN", error.code)
        } finally {
            server.close()
            serverThread.join(2_000)
        }
    }
}
