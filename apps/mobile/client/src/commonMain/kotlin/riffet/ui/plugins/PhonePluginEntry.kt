package riffet.ui.plugins

import io.ktor.http.encodeURLQueryComponent
import riffet.i18n.L10n
import riffet.shared.PluginDescriptor
import riffet.shared.ViewDeclaration
import riffet.shared.localizedPluginText
import riffet.shared.pluginChannels

/** Directory grouping is independent of what a particular visit can open. */
enum class PhonePluginKind { NONE, EXTERNAL, SETTINGS, MAIL, WEB, PAGE, AVATARS }

class PhonePluginEntry(
    val kind: PhonePluginKind,
    val view: ViewDeclaration? = null,
    val url: String? = null,
)

internal fun phonePluginEntry(base: String?, plugin: PluginDescriptor, allowManagement: Boolean, mail: Boolean, web: Boolean): PhonePluginEntry {
    val none = PhonePluginEntry(PhonePluginKind.NONE)
    fun external(path: String) = if (base == null) none else PhonePluginEntry(PhonePluginKind.EXTERNAL, url = base + path)
    val manage = "/plugins?id=" + plugin.id.encodeURLQueryComponent()
    if (!plugin.enabled || plugin.rejected || plugin.stopping != null) return if (allowManagement) external(manage) else none
    val declared = plugin.declared
    val nativeMail = mail && !declared?.mailProviders.isNullOrEmpty()
    val webView = plugin.phoneWebView
    val page = plugin.phonePageView
    val blocked = plugin.status?.state?.let { it != "ready" } == true
    val webPath = when {
        blocked && !declared?.mailProviders.isNullOrEmpty() && plugin.actions.none { it.kind == "device-flow" } -> manage
        !declared?.modelSources.isNullOrEmpty() -> "/settings/providers"
        !declared?.mailProviders.isNullOrEmpty() && !mail -> "/mail"
        !declared?.codeHostingProviders.isNullOrEmpty() -> "/code"
        declared?.appearance != null -> "/settings/appearance"
        plugin.webMainViews?.size == 1 -> "/view?id=" + plugin.webMainViews.single().id.encodeURLQueryComponent()
        !plugin.webMainViews.isNullOrEmpty() -> manage
        else -> null
    }
    val ownContent = plugin.hasPluginPage || plugin.hasBots || !declared?.agentBackends.isNullOrEmpty() ||
        plugin.actions.any { it.kind == "device-flow" }
    // The plugin's main view owns its own loading, setup and error states. A status
    // describes that destination, it never replaces it with the configuration form.
    val settingsPath = webPath ?: manage.takeUnless { ownContent }
    val settingsUrl = settingsPath?.let { base?.plus(it) }
    return when {
        web && webView != null -> PhonePluginEntry(PhonePluginKind.WEB, webView, settingsUrl)
        page != null -> PhonePluginEntry(PhonePluginKind.PAGE, page, settingsUrl)
        nativeMail -> PhonePluginEntry(PhonePluginKind.MAIL, url = settingsUrl)
        declared?.avatarStyles != null -> PhonePluginEntry(PhonePluginKind.AVATARS)
        ownContent || blocked -> PhonePluginEntry(PhonePluginKind.SETTINGS, url = settingsUrl)
        webPath != null -> external(webPath)
        allowManagement -> external(manage)
        else -> none
    }
}

/** Only platform-matched accounts, with host-constructed destinations. No bot configuration crosses into the UI. */
class PluginBot(val name: String, val state: String, val url: String)
class PluginBots(val accounts: List<PluginBot>, val addUrl: String?, val allUrl: String?)

internal suspend fun PluginServer.readPluginBots(plugin: PluginDescriptor): PluginBots {
    val base = requireNotNull(entryWebBase) + "/settings/channels"
    val platforms = plugin.declared?.imChannels.orEmpty().associateBy { it.id }
    val state = api.pluginChannels()
    val accounts = state.accounts.filter { it.kind in platforms }
    val rows = accounts.take(riffet.contracts.PLUGIN_PAGE_BUDGET_SUMMARY_ROWS).map { account ->
        val title = localizedPluginText(platforms.getValue(account.kind).title, L10n.locale)
        val name = account.botName?.takeIf { it.isNotBlank() } ?: account.appId.takeIf { it.isNotBlank() } ?: title ?: account.kind
        PluginBot(name, account.status.state, "$base?account=" + account.id.encodeURLQueryComponent())
    }
    val add = state.providers.firstOrNull { it.id in platforms }?.let { "$base?add=" + it.id.encodeURLQueryComponent() }
    return PluginBots(rows, add, base.takeIf { accounts.size > rows.size || (rows.isEmpty() && add == null) })
}
