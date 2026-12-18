package riffet.ui.composer

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset

private val systemZone: ZoneId get() = ZoneId.systemDefault()

internal actual fun sendLaterWallAt(epochMillis: Long): SendLaterWall {
    val z = Instant.ofEpochMilli(epochMillis).atZone(systemZone)
    return SendLaterWall(z.year, z.monthValue, z.dayOfMonth, z.hour, z.minute)
}

internal actual fun sendLaterEpochOf(wall: SendLaterWall): Long =
    LocalDateTime.of(wall.year, wall.month, wall.day, wall.hour, wall.minute)
        .atZone(systemZone).toInstant().toEpochMilli()

internal actual fun sendLaterUtcDateMillis(wall: SendLaterWall): Long =
    LocalDate.of(wall.year, wall.month, wall.day).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()

internal actual fun sendLaterWallFromUtcDateMillis(utcMillis: Long): SendLaterWall {
    val d = Instant.ofEpochMilli(utcMillis).atZone(ZoneOffset.UTC)
    return SendLaterWall(d.year, d.monthValue, d.dayOfMonth, 0, 0)
}
