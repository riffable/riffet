package riffet.cache

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.alloc
import kotlinx.cinterop.allocArray
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.ptr
import kotlinx.cinterop.toKStringFromUtf16
import kotlinx.cinterop.usePinned
import kotlinx.cinterop.value
import platform.posix.FILE
import platform.posix.SEEK_END
import platform.posix.SEEK_SET
import platform.posix.fclose
import platform.posix.fopen
import platform.posix.fread
import platform.posix.fseek
import platform.posix.ftell
import platform.posix.fwrite
import platform.windows.CreateDirectoryW
import platform.windows.DeleteFileW
import platform.windows.FILE_ATTRIBUTE_DIRECTORY
import platform.windows.FindClose
import platform.windows.FindFirstFileW
import platform.windows.FindNextFileW
import platform.windows.GetEnvironmentVariableW
import platform.windows.INVALID_HANDLE_VALUE
import platform.windows.MAX_PATH
import platform.windows.MOVEFILE_REPLACE_EXISTING
import platform.windows.MOVEFILE_WRITE_THROUGH
import platform.windows.MoveFileExW
import platform.windows.RemoveDirectoryW
import platform.windows.WCHARVar
import platform.windows.WIN32_FIND_DATAW
import kotlin.concurrent.Volatile

/** Overridable root for the Windows host (`%LOCALAPPDATA%\Riffet` by default). */
object WindowsStorageRoot {
    @Volatile
    var baseDir: String? = null

    fun resolve(): String {
        baseDir?.takeIf { it.isNotBlank() }?.let { return it.trimEnd('\\', '/') }
        val localAppData = readEnvVar("LOCALAPPDATA")
            ?: readEnvVar("USERPROFILE")?.let { "$it\\AppData\\Local" }
            ?: "."
        return "${localAppData.trimEnd('\\', '/')}\\Riffet"
    }
}

@OptIn(ExperimentalForeignApi::class)
internal fun readEnvVar(name: String): String? = memScoped {
    val size = 32768
    val buf = allocArray<WCHARVar>(size)
    val len = GetEnvironmentVariableW(name, buf, size.toUInt()).toInt()
    if (len in 1 until size) buf.toKStringFromUtf16() else null
}

actual fun createLocalFiles(): LocalFiles = WinDirectoryLocalFiles("${WindowsStorageRoot.resolve()}\\cache")

actual fun createLogFiles(): LocalFiles = WinDirectoryLocalFiles("${WindowsStorageRoot.resolve()}\\logs")

internal fun winJoinPath(root: String, relative: String): String {
    val cleanRel = relative.replace('/', '\\').trimStart('\\')
    return if (cleanRel.isEmpty()) root else "${root.trimEnd('\\')}\\$cleanRel"
}

@OptIn(ExperimentalForeignApi::class)
internal fun winEnsureParentDirs(fullPath: String) {
    val idx = fullPath.lastIndexOf('\\')
    if (idx <= 0) return
    winEnsureDir(fullPath.substring(0, idx))
}

@OptIn(ExperimentalForeignApi::class)
internal fun winEnsureDir(dirPath: String) {
    val normalized = dirPath.replace('/', '\\').trimEnd('\\')
    if (normalized.isEmpty()) return
    // Walk segments so nested directories are created safely.
    val parts = normalized.split('\\')
    val sb = StringBuilder()
    for (i in parts.indices) {
        if (i > 0) sb.append('\\')
        sb.append(parts[i])
        val current = sb.toString()
        if (current.isEmpty() || current.endsWith(':')) continue
        CreateDirectoryW(current, null)
    }
}

@OptIn(ExperimentalForeignApi::class)
internal fun winReadUtf8(path: String): String? {
    val file = fopen(path, "rb") ?: return null
    try {
        if (fseek(file, 0, SEEK_END) != 0) return null
        val size = ftell(file)
        if (size <= 0) return if (size == 0) "" else null
        if (fseek(file, 0, SEEK_SET) != 0) return null
        val bytes = ByteArray(size)
        val read = bytes.usePinned { pinned ->
            fread(pinned.addressOf(0), 1u, size.toULong(), file).toInt()
        }
        return if (read >= 0) bytes.decodeToString(0, read) else null
    } finally {
        fclose(file)
    }
}

@OptIn(ExperimentalForeignApi::class)
internal fun winWriteUtf8Atomic(path: String, text: String) {
    winEnsureParentDirs(path)
    val tmp = "$path.tmp"
    val bytes = text.encodeToByteArray()
    val file: kotlinx.cinterop.CPointer<FILE> = fopen(tmp, "wb")
        ?: error("Cannot open temp file for writing: $tmp")
    try {
        if (bytes.isNotEmpty()) {
            bytes.usePinned { pinned ->
                val written = fwrite(pinned.addressOf(0), 1u, bytes.size.toULong(), file)
                if (written.toInt() != bytes.size) error("Short write to $tmp")
            }
        }
    } finally {
        if (fclose(file) != 0) {
            DeleteFileW(tmp)
            error("Cannot flush temporary file: $tmp")
        }
    }
    if (MoveFileExW(tmp, path, (MOVEFILE_REPLACE_EXISTING or MOVEFILE_WRITE_THROUGH).toUInt()) == 0) {
        DeleteFileW(tmp)
        error("MoveFileExW failed for $path")
    }
}

@OptIn(ExperimentalForeignApi::class)
internal fun winAppendUtf8(path: String, text: String) {
    winEnsureParentDirs(path)
    val bytes = text.encodeToByteArray()
    val file = fopen(path, "ab") ?: error("Cannot open file for append: $path")
    try {
        if (bytes.isNotEmpty()) {
            bytes.usePinned { pinned ->
                fwrite(pinned.addressOf(0), 1u, bytes.size.toULong(), file)
            }
        }
    } finally {
        fclose(file)
    }
}

@OptIn(ExperimentalForeignApi::class)
internal fun winFileSize(path: String): Long {
    val file = fopen(path, "rb") ?: return 0L
    try {
        if (fseek(file, 0, SEEK_END) != 0) return 0L
        val sz = ftell(file).toLong()
        return if (sz > 0L) sz else 0L
    } finally {
        fclose(file)
    }
}

@OptIn(ExperimentalForeignApi::class)
internal fun winListFiles(dir: String): List<String> = memScoped {
    val data = alloc<WIN32_FIND_DATAW>()
    val pattern = "${dir.trimEnd('\\')}\\*"
    val handle = FindFirstFileW(pattern, data.ptr)
    if (handle == INVALID_HANDLE_VALUE) return emptyList()
    val out = ArrayList<String>()
    try {
        do {
            val name = data.cFileName.toKStringFromUtf16()
            val isDir = (data.dwFileAttributes.toInt() and FILE_ATTRIBUTE_DIRECTORY) != 0
            if (!isDir && name != "." && name != "..") {
                out += name
            }
        } while (FindNextFileW(handle, data.ptr) != 0)
    } finally {
        FindClose(handle)
    }
    out
}

@OptIn(ExperimentalForeignApi::class)
internal fun winDeleteTree(path: String) {
    memScoped {
        val data = alloc<WIN32_FIND_DATAW>()
        val pattern = "${path.trimEnd('\\')}\\*"
        val handle = FindFirstFileW(pattern, data.ptr)
        if (handle == INVALID_HANDLE_VALUE) {
            DeleteFileW(path)
            RemoveDirectoryW(path)
            return@memScoped
        }
        try {
            do {
                val name = data.cFileName.toKStringFromUtf16()
                if (name == "." || name == "..") continue
                val child = "${path.trimEnd('\\')}\\$name"
                val isDir = (data.dwFileAttributes.toInt() and FILE_ATTRIBUTE_DIRECTORY) != 0
                if (isDir) winDeleteTree(child) else DeleteFileW(child)
            } while (FindNextFileW(handle, data.ptr) != 0)
        } finally {
            FindClose(handle)
        }
        RemoveDirectoryW(path)
    }
}

/** Windows directory-backed [LocalFiles] with atomic file replacement. */
class WinDirectoryLocalFiles(private val root: String) : LocalFiles {
    override fun read(path: String): String? = winReadUtf8(winJoinPath(root, path))

    override fun write(path: String, text: String) = winWriteUtf8Atomic(winJoinPath(root, path), text)

    override fun append(path: String, text: String) = winAppendUtf8(winJoinPath(root, path), text)

    @OptIn(ExperimentalForeignApi::class)
    override fun delete(path: String) {
        DeleteFileW(winJoinPath(root, path))
    }

    override fun deleteTree(path: String) = winDeleteTree(winJoinPath(root, path))

    override fun list(dir: String): List<String> = winListFiles(winJoinPath(root, dir))

    override fun size(path: String): Long = winFileSize(winJoinPath(root, path))
}
