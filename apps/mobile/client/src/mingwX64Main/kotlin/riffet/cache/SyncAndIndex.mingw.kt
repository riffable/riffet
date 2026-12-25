package riffet.cache

/** Windows desktop uses the same desktop-sized lane windows as macOS. */
internal actual val platformSyncWindow: SyncWindow = SyncWindow.MAC

/** Desktop rebuilds transcript search index in memory from on-disk caches (same as macOS). */
actual fun createTranscriptIndex(serverUrl: String): TranscriptIndex = MemoryTranscriptIndex()
