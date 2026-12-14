package riffet.ui.theme

import platform.Foundation.NSLocale
import platform.Foundation.currentLocale
import platform.Foundation.localeIdentifier

internal actual fun appearanceLocaleTag(): String = NSLocale.currentLocale.localeIdentifier.replace('_', '-')
