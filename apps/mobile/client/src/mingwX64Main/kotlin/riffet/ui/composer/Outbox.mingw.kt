package riffet.ui.composer

import kotlinx.cinterop.ExperimentalForeignApi
import platform.windows.DeleteFileW
import riffet.cache.WindowsStorageRoot
import riffet.cache.winEnsureDir
import riffet.cache.winListFiles
import riffet.cache.winReadUtf8
import riffet.cache.winWriteUtf8Atomic

/**
 * Durable per-entry atomic file outbox under `%LOCALAPPDATA%\Riffet\outbox\<serverHash>\`.
 * Mirrors the macOS/iOS atomic file outbox strategy so pending messages survive crashes.
 */
actual fun createOutboxStore(serverUrl: String?): OutboxStore {
    val scope = serverUrl?.takeIf { it.isNotBlank() }?.let(::sanitizeScope) ?: "default"
    return WinFileOutboxStore("${WindowsStorageRoot.resolve()}\\outbox\\$scope")
}

private fun sanitizeScope(raw: String): String {
    var hash = 0x811c9dc5u
    for (byte in raw.encodeToByteArray()) {
        hash = (hash xor byte.toUByte().toUInt()) * 16777619u
    }
    return hash.toString(16).padStart(8, '0')
}

private fun safeKey(part: String): String =
    part.map { c -> if (c.isLetterOrDigit() || c == '-' || c == '_') c else '_' }.joinToString("")

private class WinFileOutboxStore(private val rootDir: String) : OutboxStore {
    private fun sessionDir(sessionId: String): String = "$rootDir\\${safeKey(sessionId)}"

    private fun entryPath(sessionId: String, commandId: String): String =
        "${sessionDir(sessionId)}\\${safeKey(commandId)}.json"

    override fun list(sessionId: String): List<OutboxEntry> {
        val dir = sessionDir(sessionId)
        return winListFiles(dir)
            .filter { it.endsWith(".json") }
            .mapNotNull { name -> winReadUtf8("$dir\\$name")?.let(OutboxJson::decode) }
    }

    override fun save(entry: OutboxEntry) {
        val dir = sessionDir(entry.sessionId)
        winEnsureDir(dir)
        winWriteUtf8Atomic(entryPath(entry.sessionId, entry.body.commandId), OutboxJson.encode(entry))
    }

    @OptIn(ExperimentalForeignApi::class)
    override fun remove(sessionId: String, commandId: String) {
        DeleteFileW(entryPath(sessionId, commandId))
    }
}
