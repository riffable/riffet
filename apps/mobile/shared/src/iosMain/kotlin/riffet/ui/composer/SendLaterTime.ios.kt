package riffet.ui.composer

import platform.Foundation.*

// The iOS product renders this feature natively in Swift; this actual only keeps the shared
// Compose sources compiling for the shared module's iOS targets.

private fun calendar(): NSCalendar = NSCalendar.currentCalendar.apply {
    timeZone = NSTimeZone.localTimeZone
}

internal actual fun sendLaterWallAt(epochMillis: Long): SendLaterWall {
    val date = NSDate.dateWithTimeIntervalSince1970(epochMillis / 1000.0)
    val c = calendar().components(
        NSCalendarUnitYear or NSCalendarUnitMonth or NSCalendarUnitDay or
            NSCalendarUnitHour or NSCalendarUnitMinute,
        fromDate = date,
    )
    return SendLaterWall(c.year.toInt(), c.month.toInt(), c.day.toInt(), c.hour.toInt(), c.minute.toInt())
}

internal actual fun sendLaterEpochOf(wall: SendLaterWall): Long {
    val components = NSDateComponents().apply {
        year = wall.year.toLong()
        month = wall.month.toLong()
        day = wall.day.toLong()
        hour = wall.hour.toLong()
        minute = wall.minute.toLong()
    }
    val date = calendar().dateFromComponents(components) ?: return 0L
    return (date.timeIntervalSince1970 * 1000.0).toLong()
}

internal actual fun sendLaterUtcDateMillis(wall: SendLaterWall): Long {
    val components = NSDateComponents().apply {
        year = wall.year.toLong()
        month = wall.month.toLong()
        day = wall.day.toLong()
    }
    val utc = NSCalendar(NSCalendarIdentifierGregorian).apply {
        timeZone = NSTimeZone.timeZoneWithName("UTC")!!
    }
    val date = utc.dateFromComponents(components) ?: return 0L
    return (date.timeIntervalSince1970 * 1000.0).toLong()
}

internal actual fun sendLaterWallFromUtcDateMillis(utcMillis: Long): SendLaterWall {
    val date = NSDate.dateWithTimeIntervalSince1970(utcMillis / 1000.0)
    val utc = NSCalendar(NSCalendarIdentifierGregorian).apply {
        timeZone = NSTimeZone.timeZoneWithName("UTC")!!
    }
    val c = utc.components(
        NSCalendarUnitYear or NSCalendarUnitMonth or NSCalendarUnitDay,
        fromDate = date,
    )
    return SendLaterWall(c.year.toInt(), c.month.toInt(), c.day.toInt(), 0, 0)
}
