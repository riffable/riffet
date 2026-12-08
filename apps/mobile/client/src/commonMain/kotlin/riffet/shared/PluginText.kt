package riffet.shared

/**
 * A plugin's locale-keyed text (`LocalizedText`) in [locale]: the exact tag, else a tag of the same
 * language, else `zh-Hans`, `en`, or the first key. Null when [text] is null or empty.
 */
fun localizedPluginText(text: Map<String, String>?, locale: String): String? {
    if (text.isNullOrEmpty()) return null
    val language = locale.substringBefore('-').lowercase()
    return text.entries.firstOrNull { it.key.equals(locale, ignoreCase = true) }?.value
        ?: text.entries.sortedBy { it.key }.firstOrNull { it.key.substringBefore('-').lowercase() == language }?.value
        ?: text["zh-Hans"] ?: text["en"] ?: text.entries.minByOrNull { it.key }?.value
}
