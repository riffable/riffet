package riffet.ui.composer

/**
 * A wall-clock reading in the device's zone. The calendar/timezone math is platform-owned:
 * java.time on Android/JVM ([SendLaterTime.android.kt] / [SendLaterTime.jvm.kt]), Foundation on
 * iOS ([SendLaterTime.ios.kt]). The Compose picker only moves these plain values.
 */
internal data class SendLaterWall(
    val year: Int,
    val month: Int, // 1..12
    val day: Int,   // 1..31
    val hour: Int,
    val minute: Int,
)

/** Local wall time of an instant. */
internal expect fun sendLaterWallAt(epochMillis: Long): SendLaterWall

/** The instant of a local wall reading, resolving the zone offset in force then (DST-safe). */
internal expect fun sendLaterEpochOf(wall: SendLaterWall): Long

/** UTC-midnight millis of [wall]'s calendar date, the shape Material DatePicker uses. */
internal expect fun sendLaterUtcDateMillis(wall: SendLaterWall): Long

/** The calendar date in UTC carried by a DatePicker `selectedDateMillis`; time fields are zero. */
internal expect fun sendLaterWallFromUtcDateMillis(utcMillis: Long): SendLaterWall
