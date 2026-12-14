package riffet.ui.plugins

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import riffet.shared.PluginDescriptor
import riffet.shared.RiffetApi
import riffet.shared.ViewDeclaration

internal actual val pluginWebViewSupported: Boolean = false

@Composable
internal actual fun PrewarmPluginWebView() = Unit

@Composable
internal actual fun PlatformPluginWebView(
    api: RiffetApi,
    server: PluginServer?,
    plugin: PluginDescriptor,
    view: ViewDeclaration,
    theme: PluginBridgeTheme,
    backgroundColor: Color,
    reloadToken: Int,
    onLoadingChanged: (Boolean) -> Unit,
    onError: (String?) -> Unit,
    onNotify: (tone: String, text: String) -> Unit,
    onOpenExternal: (String) -> Unit,
    modifier: Modifier,
) = Unit
