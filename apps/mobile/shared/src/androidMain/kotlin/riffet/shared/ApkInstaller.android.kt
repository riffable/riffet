package riffet.shared

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import java.security.MessageDigest

private fun Context.updateDirectory() = File(cacheDir, "updates")

/** Called once on the update owner's IO path, before it accepts downloads. */
internal fun clearInstalledUpdates(context: Context, installedCode: Long) {
    context.updateDirectory().listFiles()?.forEach { file ->
        if ((file.nameWithoutExtension.toLongOrNull() ?: 0L) <= installedCode) file.delete()
    }
}

/** Called on IO when restoring the feed. A deleted or invalid cache entry only costs a fresh download. */
internal suspend fun restoreUpdate(context: Context, feed: AndroidFeed): Pair<AndroidRelease, File>? {
    val directory = context.updateDirectory()
    val file = directory.listFiles()?.firstOrNull { it.isFile && it.extension == "apk" } ?: return null
    val release = feed.releases.firstOrNull { file.name == "${it.versionCode}.apk" } ?: return null
    return try {
        verifyUpdate(context, release, file)
        release to file
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }
}

/** Only one pending upgrade. Never replace an APK behind a URI already handed to the installer. */
internal suspend fun downloadUpdate(
    context: Context,
    release: AndroidRelease,
    onProgress: (Int) -> Unit,
): File = withContext(Dispatchers.IO) {
    val directory = context.updateDirectory().apply { mkdirs() }
    val target = File(directory, "${release.versionCode}.apk")
    directory.listFiles()?.forEach { if (it != target) it.delete() }
    if (target.isFile) {
        verifyUpdate(context, release, target)
        return@withContext target
    }

    val pending = File(directory, "pending.apk")
    try {
        val apk = release.apk
        val gate = DownloadProgressGate()
        var received = 0L
        pending.outputStream().use { output ->
            AndroidUpdateSource.download(apk.url, apk.size) { bytes, offset, count ->
                currentCoroutineContext().ensureActive()
                output.write(bytes, offset, count)
                received += count
                if (gate.accepts(received, apk.size)) onProgress(checkNotNull(downloadPercent(received, apk.size)))
            }
        }
        verifyUpdate(context, release, pending)
        check(pending.renameTo(target))
        target
    } finally {
        pending.delete()
    }
}

/** The cache may have been evicted while the user was away. Revalidate at each handoff. */
internal suspend fun installUpdate(context: Context, release: AndroidRelease, file: File) {
    val uri = withContext(Dispatchers.IO) {
        check(file == File(context.updateDirectory(), "${release.versionCode}.apk"))
        verifyUpdate(context, release, file)
        FileProvider.getUriForFile(context, "${context.packageName}.downloads", file)
    }
    withContext(Dispatchers.Main.immediate) {
        // This activity owns the unknown-source settings round trip, including activity recreation.
        context.startActivity(Intent(context, InstallDownloadActivity::class.java)
            .setDataAndType(uri, APK_MIME_TYPE)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION))
    }
}

@Suppress("DEPRECATION")
private suspend fun verifyUpdate(context: Context, release: AndroidRelease, file: File) {
    try {
        check(file.length() == release.apk.size)
        val hash = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
            while (true) {
                currentCoroutineContext().ensureActive()
                val count = input.read(buffer)
                if (count < 0) break
                hash.update(buffer, 0, count)
            }
        }
        check(hash.digest().toHexString() == release.apk.sha256)

        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val installed = pm.getPackageInfo(context.packageName, flags)
        val candidate = checkNotNull(pm.getPackageArchiveInfo(file.absolutePath, flags))
        check(candidate.packageName == context.packageName && candidate.versionName == release.versionName)
        check(PackageInfoCompat.getLongVersionCode(candidate) == release.versionCode)
        check(release.versionCode > PackageInfoCompat.getLongVersionCode(installed))
        check(candidate.applicationInfo?.minSdkVersion == release.minSdk && release.minSdk <= Build.VERSION.SDK_INT)
        check(compatibleSigners(installed, candidate))
    } catch (error: Exception) {
        currentCoroutineContext().ensureActive()
        file.delete()
        throw error
    }
}

@Suppress("DEPRECATION")
private fun compatibleSigners(installed: PackageInfo, candidate: PackageInfo): Boolean {
    if (Build.VERSION.SDK_INT < 28) {
        val current = installed.signatures.orEmpty().toSet()
        return current.isNotEmpty() && current == candidate.signatures.orEmpty().toSet()
    }
    val current = installed.signingInfo?.apkContentsSigners.orEmpty().toSet()
    val next = candidate.signingInfo ?: return false
    if (current.isEmpty()) return false
    if (current.size > 1 || next.hasMultipleSigners()) return current == next.apkContentsSigners.orEmpty().toSet()
    // Trust a rotation only in the forward direction, as proven by the candidate's signing lineage.
    return current.single() in next.signingCertificateHistory.orEmpty()
}
