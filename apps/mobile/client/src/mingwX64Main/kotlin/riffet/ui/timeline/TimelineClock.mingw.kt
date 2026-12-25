package riffet.ui.timeline

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.alloc
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.ptr
import kotlinx.cinterop.toKStringFromUtf16
import platform.windows.DYNAMIC_TIME_ZONE_INFORMATION
import platform.windows.FILETIME
import platform.windows.GetDynamicTimeZoneInformation
import platform.windows.GetSystemTimeAsFileTime
import platform.windows.GetTimeZoneInformationForYear
import platform.windows.SYSTEMTIME
import platform.windows.SystemTimeToFileTime
import platform.windows.TIME_ZONE_ID_DAYLIGHT
import platform.windows.TIME_ZONE_ID_INVALID
import platform.windows.TIME_ZONE_INFORMATION
import platform.windows.FileTimeToSystemTime
import platform.windows.SystemTimeToTzSpecificLocalTime

private const val WINDOWS_EPOCH_DIFF_100NS = 116_444_736_000_000_000L
private const val TICKS_PER_MS = 10_000L

@OptIn(ExperimentalForeignApi::class)
actual fun platformNowMillis(): Long = memScoped {
    val ft = alloc<FILETIME>()
    GetSystemTimeAsFileTime(ft.ptr)
    val ticks = (ft.dwHighDateTime.toLong() shl 32) or (ft.dwLowDateTime.toLong() and 0xFFFF_FFFFL)
    (ticks - WINDOWS_EPOCH_DIFF_100NS) / TICKS_PER_MS
}

@OptIn(ExperimentalForeignApi::class)
actual fun platformUtcOffsetMillis(epochMillis: Long): Long = memScoped {
    val utcTicks = epochMillis * TICKS_PER_MS + WINDOWS_EPOCH_DIFF_100NS
    val utcFt = alloc<FILETIME>().apply {
        dwLowDateTime = (utcTicks and 0xFFFF_FFFFL).toUInt()
        dwHighDateTime = (utcTicks ushr 32).toUInt()
    }
    val utcSt = alloc<SYSTEMTIME>()
    if (FileTimeToSystemTime(utcFt.ptr, utcSt.ptr) == 0) return fallbackUtcOffsetMillis()

    val dtzi = alloc<DYNAMIC_TIME_ZONE_INFORMATION>()
    val mode = GetDynamicTimeZoneInformation(dtzi.ptr)
    if (mode == TIME_ZONE_ID_INVALID) return fallbackUtcOffsetMillis()

    val tzi = alloc<TIME_ZONE_INFORMATION>()
    val haveYearTzi = GetTimeZoneInformationForYear(utcSt.wYear, dtzi.ptr, tzi.ptr) != 0
    val localSt = alloc<SYSTEMTIME>()
    val converted = if (haveYearTzi) {
        SystemTimeToTzSpecificLocalTime(tzi.ptr, utcSt.ptr, localSt.ptr) != 0
    } else {
        SystemTimeToTzSpecificLocalTime(null, utcSt.ptr, localSt.ptr) != 0
    }
    if (!converted) return fallbackUtcOffsetMillis()

    val localFt = alloc<FILETIME>()
    if (SystemTimeToFileTime(localSt.ptr, localFt.ptr) == 0) return fallbackUtcOffsetMillis()
    val localTicks = (localFt.dwHighDateTime.toLong() shl 32) or (localFt.dwLowDateTime.toLong() and 0xFFFF_FFFFL)
    (localTicks - utcTicks) / TICKS_PER_MS
}

@OptIn(ExperimentalForeignApi::class)
private fun fallbackUtcOffsetMillis(): Long = memScoped {
    val dtzi = alloc<DYNAMIC_TIME_ZONE_INFORMATION>()
    val id = GetDynamicTimeZoneInformation(dtzi.ptr)
    if (id == TIME_ZONE_ID_INVALID) return 0L
    val biasMinutes = dtzi.Bias + if (id == TIME_ZONE_ID_DAYLIGHT.toUInt()) dtzi.DaylightBias else dtzi.StandardBias
    -biasMinutes.toLong() * 60_000L
}

/**
 * Windows timezone key mapped to common IANA IDs (or the Windows `TimeZoneKeyName` as fallback).
 * The host C# layer can also override this with `TimeZoneInfo.TryConvertWindowsIdToIanaId`.
 */
@kotlin.concurrent.Volatile
internal var windowsIanaTimeZoneOverride: String? = null

@OptIn(ExperimentalForeignApi::class)
actual fun platformTimeZoneId(): String {
    windowsIanaTimeZoneOverride?.takeIf { it.isNotBlank() }?.let { return it }
    val winKey = memScoped {
        val dtzi = alloc<DYNAMIC_TIME_ZONE_INFORMATION>()
        if (GetDynamicTimeZoneInformation(dtzi.ptr) == TIME_ZONE_ID_INVALID) return@memScoped ""
        dtzi.TimeZoneKeyName.toKStringFromUtf16()
    }
    return WINDOWS_TO_IANA[winKey] ?: winKey.ifBlank { "UTC" }
}

private val WINDOWS_TO_IANA = mapOf(
    "China Standard Time" to "Asia/Shanghai",
    "Taipei Standard Time" to "Asia/Taipei",
    "Tokyo Standard Time" to "Asia/Tokyo",
    "Korea Standard Time" to "Asia/Seoul",
    "Singapore Standard Time" to "Asia/Singapore",
    "UTC" to "UTC",
    "GMT Standard Time" to "Europe/London",
    "W. Europe Standard Time" to "Europe/Berlin",
    "Central Europe Standard Time" to "Europe/Budapest",
    "Romance Standard Time" to "Europe/Paris",
    "Pacific Standard Time" to "America/Los_Angeles",
    "Mountain Standard Time" to "America/Denver",
    "Central Standard Time" to "America/Chicago",
    "Eastern Standard Time" to "America/New_York",
    "India Standard Time" to "Asia/Kolkata",
    "AUS Eastern Standard Time" to "Australia/Sydney",
)
