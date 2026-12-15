package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.HttpTimeoutConfig
import io.ktor.client.plugins.timeout
import io.ktor.client.request.prepareGet
import io.ktor.client.statement.bodyAsChannel
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentLength
import io.ktor.utils.io.readBuffer
import kotlinx.io.readByteArray
import riffet.contracts.UPDATE_CHECK_BUDGET_CHANGELOG_BYTES
import riffet.contracts.UPDATE_CHECK_BUDGET_CHANGELOG_READ_MS

/** Public resources only. Never inherit a paired server's certificate pins, cookies or credentials. */
object AndroidUpdateSource {
    private const val SITE = "https://riffable.github.io/riffet"
    private val http = HttpClient {
        install(HttpTimeout) {
            requestTimeoutMillis = UPDATE_CHECK_BUDGET_CHANGELOG_READ_MS.toLong()
            connectTimeoutMillis = UPDATE_CHECK_BUDGET_CHANGELOG_READ_MS.toLong()
        }
    }

    suspend fun manifest(): String = text("android.json")

    suspend fun notes(version: String, language: String): String = text("android/$version/$language.md")

    private suspend fun text(path: String): String = http.prepareGet("$SITE/$path").execute { response ->
        check(response.status == HttpStatusCode.OK)
        val bytes = response.bodyAsChannel().readBuffer(UPDATE_CHECK_BUDGET_CHANGELOG_BYTES + 1).readByteArray()
        require(bytes.isNotEmpty() && bytes.size <= UPDATE_CHECK_BUDGET_CHANGELOG_BYTES)
        bytes.decodeToString(throwOnInvalidSequence = true)
    }

    suspend fun download(url: String, size: Long, writer: DownloadWriter) {
        http.prepareGet(url) {
            // The time limit applies to inactivity, not the entire APK.
            timeout {
                requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS
                socketTimeoutMillis = UPDATE_CHECK_BUDGET_CHANGELOG_READ_MS.toLong()
            }
        }.execute { response ->
            check(response.status == HttpStatusCode.OK)
            response.contentLength()?.let { check(it == size) }
            var remaining = size
            response.copyBody(DownloadWriter { bytes, offset, count ->
                remaining -= count
                check(remaining >= 0)
                writer.write(bytes, offset, count)
            }, null)
            check(remaining == 0L)
        }
    }
}
