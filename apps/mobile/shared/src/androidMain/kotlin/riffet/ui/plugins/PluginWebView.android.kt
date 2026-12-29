package riffet.ui.plugins

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.MotionEvent
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebMessagePortCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewOutcomeReceiver
import androidx.webkit.WebViewStartUpConfig
import androidx.webkit.WebViewStartUpResult
import androidx.webkit.WebViewStartupException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import riffet.i18n.L10n
import riffet.shared.PluginDescriptor
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.ViewDeclaration
import riffet.shared.activatePluginView
import riffet.shared.pluginFile
import riffet.ui.composer.newClientId
import riffet.ui.design.RiffetMaterialPlatformView
import riffet.ui.gesture.horizontalSwipeChild
import riffet.ui.theme.LocalPageActive
import java.io.ByteArrayInputStream
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

internal actual val pluginWebViewSupported: Boolean = true

private val webViewWarmed = AtomicBoolean(false)
private val SAFE_PLUGIN_ID_CHARS = Regex("[^a-zA-Z0-9._-]")
private val SAFE_LOCALE_CHARS = Regex("[^a-zA-Z0-9-]")
private const val PLUGIN_CACHE_DIR = "plugin-web"
private const val PLUGIN_CACHE_MAX_FILES = 32
private const val USER_INTERACTION_WINDOW_MS = 10_000L
private const val MAX_EVICTION_RECOVERIES = 2

@Composable
internal actual fun PrewarmPluginWebView() {
    val app = LocalContext.current.applicationContext
    LaunchedEffect(Unit) {
        if (!webViewWarmed.compareAndSet(false, true)) return@LaunchedEffect
        val config = WebViewStartUpConfig.Builder(Dispatchers.Default.asExecutor()).build()
        WebViewCompat.startUpWebView(app, config, object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
            override fun onResult(result: WebViewStartUpResult) = Unit
            override fun onError(error: WebViewStartupException) {
                webViewWarmed.set(false)
            }
        })
    }
}

/**
 * Loads the plugin's bundled `entries.web` via Ktor (preserving Bearer auth, TLS pinning, mTLS and
 * linked-server routing), verifies its SHA-256 integrity when recorded, and caches verified entries on disk.
 */
private suspend fun loadVerifiedPluginEntry(
    context: Context,
    api: RiffetApi,
    plugin: PluginDescriptor,
    view: ViewDeclaration,
): String = withContext(Dispatchers.IO) {
    val entry = plugin.webEntry ?: error("Plugin has no web entry")
    try {
        api.activatePluginView(plugin.id, view.id)
    } catch (unauth: RiffetUnauthenticatedException) {
        throw unauth
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Throwable) {
        // Non-fatal when the plugin is already active or older servers omit this endpoint.
    }

    val expectedHex = entry.integrity?.let(::expectedSha256Hex)
    if (entry.integrity != null && expectedHex == null) {
        error("Unsupported script integrity format")
    }
    val cacheFile = expectedHex?.let { digest ->
        val safePlugin = plugin.id.replace(SAFE_PLUGIN_ID_CHARS, "_")
        File(File(context.cacheDir, PLUGIN_CACHE_DIR), "${safePlugin}_${digest.take(32)}.js")
    }
    if (cacheFile != null && cacheFile.isFile) {
        val cached = runCatching { cacheFile.readBytes() }.getOrNull()
        if (cached != null && sha256Hex(cached) == expectedHex) {
            cacheFile.setLastModified(System.currentTimeMillis())
            return@withContext cached.decodeToString()
        }
        cacheFile.delete()
    }

    val bytes = api.pluginFile(plugin.id, entry.path, versionKey = entry.integrity ?: plugin.version)
    if (expectedHex != null && sha256Hex(bytes) != expectedHex) {
        error("The view's script does not match its recorded integrity")
    }
    if (cacheFile != null) {
        runCatching {
            val dir = cacheFile.parentFile
            if (dir != null) {
                dir.mkdirs()
                val tmp = File(dir, "${cacheFile.name}.tmp")
                tmp.writeBytes(bytes)
                if (!tmp.renameTo(cacheFile)) {
                    cacheFile.writeBytes(bytes)
                    tmp.delete()
                }
                pruneCacheDir(dir)
            }
        }
    }
    bytes.decodeToString()
}

private fun pruneCacheDir(dir: File) {
    val files = dir.listFiles { file -> file.isFile && file.name.endsWith(".js") } ?: return
    if (files.size <= PLUGIN_CACHE_MAX_FILES) return
    files.sortedBy { it.lastModified() }
        .take(files.size - PLUGIN_CACHE_MAX_FILES)
        .forEach { it.delete() }
}

private fun expectedSha256Hex(integrity: String): String? {
    if (!integrity.startsWith("sha256-")) return null
    val body = integrity.removePrefix("sha256-")
    if (body.length == 64 && body.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
        return body.lowercase()
    }
    return try {
        val decoded = Base64.decode(body, Base64.DEFAULT)
        if (decoded.size == 32) decoded.toHexLower() else null
    } catch (_: IllegalArgumentException) {
        null
    }
}

private fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).toHexLower()

private fun ByteArray.toHexLower(): String = joinToString("") { byte ->
    (byte.toInt() and 0xff).toString(16).padStart(2, '0')
}

/**
 * HTTP-level CSP matching Web's `apps/server/src/plugins/view-frame.ts`: `sandbox allow-scripts` puts every
 * plugin view in its own opaque `null` origin (blocking cookies, IndexedDB, Cache API, ServiceWorkers and
 * BroadcastChannel across plugins and previews).
 */
private fun pluginViewCspHeader(allowNetwork: Boolean): String = listOf(
    "sandbox allow-scripts",
    "default-src 'none'",
    "script-src 'unsafe-inline' blob:",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "connect-src ${if (allowNetwork) "https:" else "'none'"}",
    "base-uri 'none'",
    "form-action 'none'",
).joinToString("; ")

private fun buildPluginShellHtml(theme: PluginBridgeTheme, locale: String, controls: String?): ByteArray {
    val rootVars = buildString {
        append(":root{color-scheme:")
        append(theme.scheme)
        append(';')
        for ((name, value) in theme.vars) {
            append(name)
            append(':')
            append(value)
            append(';')
        }
        append('}')
    }

    // One-shot bootstrap matching Web's `view-frame.ts`: receives the native WebMessagePort + integrity-verified
    // script code over the port, bridges string JSON onto an in-page standard MessageChannel (`window.__riffetPort`),
    // and only executes the plugin's script once the port is resolved (eliminating load/connect races).
    val bootstrapScript = """
(() => {
  const portPromise = new Promise((resolve) => {
    const onInit = (event) => {
      if (event.data !== 'riffet-plugin:init' || !event.ports || !event.ports[0]) return;
      window.removeEventListener('message', onInit);
      const nativePort = event.ports[0];
      const channel = new MessageChannel();
      let booted = false;
      channel.port1.onmessage = (e) => {
        try { nativePort.postMessage(JSON.stringify(e.data)); } catch (_) {}
      };
      nativePort.onmessage = (e) => {
        let parsed;
        try { parsed = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch (_) { return; }
        if (!booted && parsed && typeof parsed === 'object' && typeof parsed.__riffetBootstrap === 'string') {
          booted = true;
          resolve(channel.port2);
          const script = document.createElement('script');
          script.textContent = parsed.__riffetBootstrap;
          document.head.appendChild(script);
          return;
        }
        try { channel.port1.postMessage(parsed); } catch (_) {}
      };
      channel.port1.start();
      nativePort.start();
    };
    window.addEventListener('message', onInit);
  });
  Object.defineProperty(window, '__riffetPort', { value: portPromise });
})();
    """.trimIndent()

    val safeLocale = locale.replace(SAFE_LOCALE_CHARS, "")
    val html = buildString {
        append("<!doctype html><html lang=\"")
        append(safeLocale.ifEmpty { "en" })
        append("\"><head><meta charset=\"utf-8\">")
        append("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">")
        if (controls != null) append(controls)
        append("<style>")
        if (controls == null) append(PluginWebStyle.BASE_STYLE)
        append('\n')
        append(rootVars)
        append("</style></head><body><div id=\"root\"></div><script>")
        append(PluginWebStyle.FOCUS_SCRIPT)
        append(";\n")
        append(bootstrapScript)
        append("</script></body></html>")
    }
    return html.toByteArray(Charsets.UTF_8)
}

private class AndroidPluginWebSession(
    val instanceId: String,
    val entryCode: String,
    val initialHtml: ByteArray,
    val allowNetwork: Boolean,
    val grant: PluginBridgeGrant,
) {
    val indexUrl = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/plugin-view/$instanceId/index.html"
    val cspHeader = pluginViewCspHeader(allowNetwork)
}

@SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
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
) {
    val context = LocalContext.current
    val appContext = context.applicationContext
    val lifecycleOwner = LocalLifecycleOwner.current
    val configuration = LocalConfiguration.current
    val scope = rememberCoroutineScope()
    val pageActive = LocalPageActive.current
    val locale by remember { L10n.changes.map { L10n.locale } }.collectAsState(initial = L10n.locale)

    val viewportClass = remember(configuration.screenWidthDp) {
        when {
            configuration.screenWidthDp >= 840 -> "expanded"
            configuration.screenWidthDp >= 600 -> "medium"
            else -> "compact"
        }
    }

    val currentTheme by rememberUpdatedState(theme)
    val currentLocale by rememberUpdatedState(locale)
    val currentOnLoading by rememberUpdatedState(onLoadingChanged)
    val currentOnError by rememberUpdatedState(onError)
    val currentOnNotify by rememberUpdatedState(onNotify)
    val currentOnOpenExternal by rememberUpdatedState(onOpenExternal)

    var session by remember(plugin.id, view.id, reloadToken) { mutableStateOf<AndroidPluginWebSession?>(null) }
    var webViewReady by remember(plugin.id, view.id, reloadToken) { mutableStateOf(false) }
    var lifecycleResumed by remember { mutableStateOf(true) }
    var recoveryCount by remember(plugin.id, view.id, reloadToken) { mutableIntStateOf(0) }
    var recoveryTick by remember(plugin.id, view.id, reloadToken) { mutableIntStateOf(0) }
    var pendingRecovery by remember(plugin.id, view.id, reloadToken) { mutableStateOf(false) }
    val lastTouchMs = remember { AtomicLong(0L) }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> lifecycleResumed = true
                Lifecycle.Event.ON_PAUSE -> lifecycleResumed = false
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val visible = pageActive && lifecycleResumed
    val currentVisible by rememberUpdatedState(visible)

    // Defer recovery after low-memory OS eviction until the view becomes visible again.
    LaunchedEffect(visible, pendingRecovery) {
        if (visible && pendingRecovery) {
            pendingRecovery = false
            recoveryTick += 1
        }
    }

    val grant = remember(plugin.id, plugin.capabilities, plugin.declared?.commands, plugin.declared?.queries, view.requires) {
        PluginBridgeGrant.from(plugin, view)
    }

    // Warm up WebView runtime and load + verify the plugin script off the main thread in parallel.
    LaunchedEffect(plugin.id, view.id, plugin.webEntry?.path, plugin.webEntry?.integrity, view.usesControls, grant, reloadToken, recoveryTick) {
        currentOnLoading(true)
        currentOnError(null)
        session = null
        val config = WebViewStartUpConfig.Builder(Dispatchers.Default.asExecutor()).build()
        WebViewCompat.startUpWebView(appContext, config, object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
            override fun onResult(result: WebViewStartUpResult) {
                webViewReady = true
            }
            override fun onError(error: WebViewStartupException) {
                currentOnLoading(false)
                currentOnError(error.message ?: "WebView unavailable")
            }
        })
        try {
            val code = loadVerifiedPluginEntry(appContext, api, plugin, view)
            val id = newClientId()
            val allowNetwork = "network" in grant.capabilities
            val themeAtLoad = currentTheme
            val localeAtLoad = currentLocale
            val html = withContext(Dispatchers.IO) {
                val controls = if (view.usesControls) {
                    appContext.assets.open("controls.generated.html").bufferedReader().use { it.readText() }
                } else null
                buildPluginShellHtml(themeAtLoad, localeAtLoad, controls)
            }
            session = AndroidPluginWebSession(id, code, html, allowNetwork, grant)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            val message = when (failure) {
                is RiffetUnauthenticatedException -> L10n.uiText("auth.deviceRevoked")
                is RiffetHttpException -> L10n.serverError(failure.code, failure.params, failure.serverMessage)
                else -> ""
            }
            currentOnLoading(false)
            currentOnError(message)
        }
    }

    val activeSession = session
    if (!webViewReady || activeSession == null) return

    val bridgeContext = remember(server?.serverId, activeSession.instanceId, visible, locale) {
        PluginBridgeContext(
            serviceId = server?.serverId?.ifEmpty { "local" } ?: "local",
            instanceId = activeSession.instanceId,
            visible = visible,
            locale = locale,
        )
    }
    val currentBridgeContext by rememberUpdatedState(bridgeContext)

    val hostPortRef = remember(activeSession.instanceId) { arrayOfNulls<WebMessagePortCompat>(1) }
    val webViewRef = remember(activeSession.instanceId) { arrayOfNulls<WebView>(1) }

    val dispatcher = remember(activeSession.instanceId, viewportClass) {
        val services = DefaultPluginBridgeServices(
            api = api,
            contextProvider = { currentBridgeContext },
            themeProvider = { currentTheme },
            activeProvider = { currentVisible && (System.currentTimeMillis() - lastTouchMs.get()) <= USER_INTERACTION_WINDOW_MS },
            onNotify = { tone, text -> mainHandler.post { currentOnNotify(tone, text) } },
            onOpenExternal = { url -> mainHandler.post { currentOnOpenExternal(url) } },
        )
        PluginBridgeDispatcher(
            scope = scope,
            grant = activeSession.grant,
            services = services,
            baseStyleVersion = PluginWebStyle.BASE_STYLE_VERSION,
            viewport = viewportClass,
            pointer = "coarse",
            send = { payload ->
                mainHandler.post {
                    val port = hostPortRef[0] ?: return@post
                    try {
                        port.postMessage(WebMessageCompat(payload))
                    } catch (_: Throwable) {
                        // Port closed during teardown or renderer crash.
                    }
                }
            },
            dataEvents = server?.dataEvents,
        )
    }

    // Push live context (visibility / locale) and theme changes into the running view.
    LaunchedEffect(dispatcher, bridgeContext) {
        dispatcher.pushContext(bridgeContext)
        webViewRef[0]?.let { webView ->
            if (bridgeContext.visible) webView.onResume() else webView.onPause()
        }
    }
    LaunchedEffect(dispatcher, theme) {
        dispatcher.pushTheme(theme)
    }

    DisposableEffect(activeSession.instanceId) {
        onDispose {
            dispatcher.close()
            try { hostPortRef[0]?.close() } catch (_: Throwable) {}
            hostPortRef[0] = null
        }
    }

    // Keying by instanceId guarantees a fresh WebView on reload, integrity/grant update, or OS renderer eviction.
    key(activeSession.instanceId) {
        val viewModifier = modifier.horizontalSwipeChild()
        RiffetMaterialPlatformView(viewModifier) {
            AndroidView(
                modifier = viewModifier,
                factory = { ctx ->
                    val bgArgb = backgroundColor.toArgb()
                    WebView(ctx).apply {
                        webViewRef[0] = this
                        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                        setBackgroundColor(bgArgb)
                        overScrollMode = WebView.OVER_SCROLL_NEVER
                        settings.javaScriptEnabled = true
                        settings.allowFileAccess = false
                        settings.allowContentAccess = false
                        settings.domStorageEnabled = false
                        settings.javaScriptCanOpenWindowsAutomatically = false
                        settings.setSupportMultipleWindows(false)
                        settings.cacheMode = WebSettings.LOAD_NO_CACHE
                        settings.textZoom = 100
                        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                        setOnTouchListener { _, event ->
                            if (event.actionMasked == MotionEvent.ACTION_DOWN || event.actionMasked == MotionEvent.ACTION_UP) {
                                lastTouchMs.set(System.currentTimeMillis())
                            }
                            false
                        }
                        webViewClient = object : WebViewClient() {
                            private var portInstalled = false

                            override fun onPageFinished(webView: WebView, url: String) {
                                if (url != activeSession.indexUrl) return
                                if (portInstalled) {
                                    // Refuse self-reloads / second loads (mirrors Web's IsolatedView policy).
                                    dispatcher.close()
                                    try { hostPortRef[0]?.close() } catch (_: Throwable) {}
                                    hostPortRef[0] = null
                                    currentOnError("View reloaded unexpectedly")
                                    return
                                }
                                portInstalled = true
                                try {
                                    val ports = WebViewCompat.createWebMessageChannel(webView)
                                    hostPortRef[0] = ports[0]
                                    ports[0].setWebMessageCallback(object : WebMessagePortCompat.WebMessageCallbackCompat() {
                                        override fun onMessage(port: WebMessagePortCompat, message: WebMessageCompat?) {
                                            val text = message?.data ?: return
                                            dispatcher.onMessage(text)
                                        }
                                    })
                                    // Opaque `sandbox allow-scripts` origin requires wildcard targetOrigin; the port itself is the capability.
                                    WebViewCompat.postWebMessage(
                                        webView,
                                        WebMessageCompat("riffet-plugin:init", arrayOf(ports[1])),
                                        Uri.parse("*"),
                                    )
                                    val bootstrapPayload = buildJsonObject {
                                        put("__riffetBootstrap", JsonPrimitive(activeSession.entryCode))
                                    }.toString()
                                    ports[0].postMessage(WebMessageCompat(bootstrapPayload))
                                } catch (failure: RuntimeException) {
                                    currentOnError(failure.message ?: "Bridge setup failed")
                                }
                                if (!currentVisible) webView.onPause()
                                currentOnLoading(false)
                            }

                            override fun shouldOverrideUrlLoading(webView: WebView, request: WebResourceRequest): Boolean =
                                request.url.toString() != activeSession.indexUrl

                            override fun shouldInterceptRequest(webView: WebView, request: WebResourceRequest): WebResourceResponse? {
                                val target = request.url
                                if (target.scheme in setOf("about", "data", "blob")) return null
                                val isSyntheticHost = target.host.equals(WebViewAssetLoader.DEFAULT_DOMAIN, ignoreCase = true)
                                if (isSyntheticHost) {
                                    if (request.method == "GET" && request.isForMainFrame && target.toString() == activeSession.indexUrl) {
                                        return WebResourceResponse(
                                            "text/html", "utf-8", 200, "OK",
                                            mapOf(
                                                "Content-Security-Policy" to activeSession.cspHeader,
                                                "Cache-Control" to "no-store",
                                                "Referrer-Policy" to "no-referrer",
                                                "X-Content-Type-Options" to "nosniff",
                                            ),
                                            ByteArrayInputStream(activeSession.initialHtml),
                                        )
                                    }
                                    // Never let unmatched requests for the synthetic host fall through to the real network.
                                    return WebResourceResponse(
                                        "text/plain", "utf-8", 403, "Forbidden",
                                        emptyMap(), ByteArrayInputStream(ByteArray(0)),
                                    )
                                }
                                if (activeSession.allowNetwork && target.scheme == "https" && target.userInfo == null) return null
                                return WebResourceResponse(
                                    "text/plain", "utf-8", 403, "Forbidden",
                                    emptyMap(), ByteArrayInputStream(ByteArray(0)),
                                )
                            }

                            override fun onReceivedError(webView: WebView, request: WebResourceRequest, error: WebResourceError) {
                                if (request.isForMainFrame && request.url.toString() == activeSession.indexUrl) {
                                    currentOnLoading(false)
                                    currentOnError(error.description?.toString() ?: "")
                                }
                            }

                            override fun onRenderProcessGone(webView: WebView, detail: RenderProcessGoneDetail): Boolean {
                                dispatcher.close()
                                try { hostPortRef[0]?.close() } catch (_: Throwable) {}
                                hostPortRef[0] = null
                                webViewRef[0] = null
                                if (!detail.didCrash() && recoveryCount < MAX_EVICTION_RECOVERIES) {
                                    recoveryCount += 1
                                    if (currentVisible) recoveryTick += 1 else pendingRecovery = true
                                } else {
                                    currentOnLoading(false)
                                    currentOnError("Renderer exited")
                                }
                                return true
                            }
                        }
                        loadUrl(activeSession.indexUrl)
                    }
                },
                update = { webView ->
                    webView.setBackgroundColor(backgroundColor.toArgb())
                },
                onRelease = { webView ->
                    webViewRef[0] = null
                    dispatcher.close()
                    try { hostPortRef[0]?.close() } catch (_: Throwable) {}
                    hostPortRef[0] = null
                    webView.onPause()
                    webView.stopLoading()
                    webView.destroy()
                },
            )
        }
    }
}
