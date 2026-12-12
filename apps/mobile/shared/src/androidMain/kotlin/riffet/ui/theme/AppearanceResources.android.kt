package riffet.ui.theme

import java.util.Locale

internal actual fun appearanceLocaleTag(): String = Locale.getDefault().toLanguageTag()
