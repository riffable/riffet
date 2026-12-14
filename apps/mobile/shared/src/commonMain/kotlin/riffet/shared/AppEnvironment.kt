package riffet.shared

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

data class AppBuildInfo(val version: String, val build: String, val platform: String)
enum class NotificationAccess { ALLOWED, BLOCKED, UNSUPPORTED }

expect fun appBuildInfo(): AppBuildInfo
@Composable
expect fun rememberNotificationAccess(): NotificationAccess
expect fun openNotificationSettings()

/** The launcher icon variants `scripts/gen-brand.ts` generates, keyed by its ids; [LIGHT_BLUE] is the default. */
enum class AppIcon(val id: String, val accent: Color) {
    LIGHT_BLUE("light-blue", Color(0xFF3867F0)),
    LIGHT_PURPLE("light-purple", Color(0xFF8050D6)),
    LIGHT_MAGENTA("light-magenta", Color(0xFFC437BB)),
    LIGHT_PINK("light-pink", Color(0xFFD93477)),
    LIGHT_RED("light-red", Color(0xFFDC3636)),
    LIGHT_ORANGE("light-orange", Color(0xFFD36610)),
    LIGHT_YELLOW("light-yellow", Color(0xFFBC8900)),
    LIGHT_LIME("light-lime", Color(0xFF70A317)),
    LIGHT_GREEN("light-green", Color(0xFF159957)),
    LIGHT_CYAN("light-cyan", Color(0xFF008FA8)),
    LIGHT_GRAPHITE("light-graphite", Color(0xFF69717D)),
    LIGHT_BLACK("light-black", Color(0xFF000000)),
    BLUE("blue", Color(0xFF5B8CFF)),
    PURPLE("purple", Color(0xFFA78BFA)),
    MAGENTA("magenta", Color(0xFFE879F9)),
    PINK("pink", Color(0xFFF472B6)),
    RED("red", Color(0xFFF87171)),
    ORANGE("orange", Color(0xFFF5A142)),
    YELLOW("yellow", Color(0xFFFACC15)),
    LIME("lime", Color(0xFFA3E635)),
    GREEN("green", Color(0xFF3FCF8E)),
    CYAN("cyan", Color(0xFF22D3EE)),
    GRAPHITE("graphite", Color(0xFF9AA0A8)),
    WHITE("white", Color(0xFFF4F4F2));

    val light = id.startsWith("light-")
}

expect val appIconSupported: Boolean
expect fun currentAppIcon(): AppIcon
expect fun setAppIcon(icon: AppIcon)
