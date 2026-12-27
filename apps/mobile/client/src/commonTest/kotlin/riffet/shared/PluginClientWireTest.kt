package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.headersOf
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import riffet.contracts.RiffetJson
import riffet.ui.plugins.PluginDirectoryStore
import riffet.ui.plugins.PluginPageController
import kotlin.test.Test
import kotlin.test.assertEquals

/** The approval and icon shapes of `packages/contracts/src/plugins.ts`; a newer server may add fields. */
class PluginClientWireTest {
    @Test
    fun settingsWithoutAPageKeepTheRevisionAndWaitForTheWrite() = runTest {
        val item = """{"id":"acme.keys","enabled":true,"declared":{},"configRevision":"v1","settings":[{"key":"key","label":"Key","kind":"secret","set":true}]}"""
        val writes = mutableListOf<String>()
        val http = HttpClient(MockEngine { request ->
            when (request.method) {
                HttpMethod.Get -> {
                    check(request.url.encodedPath == "/api/integrations")
                    respond("""{"integrations":[$item]}""")
                }
                HttpMethod.Patch -> {
                    check(request.url.encodedPath == "/api/integrations/acme.keys")
                    writes += (request.body as TextContent).text
                    if (writes.size == 1) respond("""{"error":{"code":"PLUGIN_CONFIG_CONFLICT","message":"changed"}}""", HttpStatusCode.Conflict)
                    else respond(item)
                }
                else -> error("Unexpected request")
            }
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://localhost")
            val directory = PluginDirectoryStore(api, this)
            directory.ensureLoaded()
            directory.state.first { it.loaded || it.error != null }
            val controller = PluginPageController(api, this, "acme.keys", directory = directory)
            controller.load()
            val field = controller.state.first { !it.loading }.page!!.sections.single().items.single()
            assertEquals(true, field.secret && field.set && field.value == null)
            assertEquals(false, controller.saveText("key", "new"))
            assertEquals(true, controller.saveText("key", "new"))
            val body = RiffetJson.instance.parseToJsonElement(writes.first()).jsonObject
            assertEquals("v1", body["configRevision"]?.jsonPrimitive?.content)
            assertEquals("new", body["settings"]?.jsonObject?.get("key")?.jsonPrimitive?.content)
            assertEquals(2, writes.size)
        } finally {
            http.close()
        }
    }

    @Test
    fun anApprovalDecodesAndToleratesUnknownFields() {
        val list = RiffetJson.instance.decodeFromString(
            PluginApprovalList.serializer(),
            """{"approvals":[{"pluginId":"acme.notes","pluginName":"Notes","id":"w1","title":"Write","body":"**x**","actions":[{"id":"ok","label":"Allow","tone":"primary","future":1},{"id":"no","label":"Deny"}],"expiresAt":"2026-12-08T00:00:00Z","sessionId":"s1","createdAt":"2026-12-07T00:00:00Z","extra":true}],"more":1}""",
        )
        val approval = list.approvals.single()
        assertEquals("acme.notes/w1", approval.key)
        assertEquals(listOf("ok", "no"), approval.actions.map { it.id })
        assertEquals("primary", approval.actions.first().tone)
        assertEquals("Done", RiffetJson.instance.decodeFromString(PluginApprovalResult.serializer(), """{"message":{"en":"Done"}}""").message?.get("en"))
        assertEquals(null, RiffetJson.instance.decodeFromString(PluginApprovalResult.serializer(), "{}").message)
    }

    @Test
    fun agentArtworkOnlyFetchesOriginalForNonPortableIconsAndRefreshesOnInvalidation() = runTest {
        val reads = mutableListOf<String>()
        val http = HttpClient(MockEngine { request ->
            val id = request.url.encodedPath.substringAfterLast('/')
            val format = request.url.parameters["format"] ?: "svg"
            reads += "$id:$format"
            if (format == "paths") {
                val code = if (id == "acme.color") "ICON_NOT_PORTABLE" else "AGENT_ICON_NOT_FOUND"
                respond("""{"error":{"code":"$code","message":"unavailable"}}""", HttpStatusCode.NotFound)
            } else {
                respond("<svg/>", headers = headersOf(HttpHeaders.ContentType, "image/svg+xml"))
            }
        }) { installRiffetClient() }
        try {
            val cache = IconPathCache(RiffetApi(http, "http://localhost"))
            repeat(2) {
                assertEquals(null, cache.agentArtwork("acme.missing").second)
                assertEquals("<svg/>", cache.agentArtwork("acme.color").second?.decodeToString())
            }
            assertEquals(listOf("acme.missing:paths", "acme.color:paths", "acme.color:svg"), reads)
            cache.invalidate()
            assertEquals(null, cache.cachedAgentArtwork("acme.color").second)
            reads.clear()
            cache.agentArtwork("acme.color")
            assertEquals(listOf("acme.color:paths", "acme.color:svg"), reads)
        } finally {
            http.close()
        }
    }

    @Test
    fun iconPathsAndPageKindsDecode() {
        val icon = RiffetJson.instance.decodeFromString(IconPaths.serializer(), """{"digest":"d1","viewBox":"0 0 24 24","paths":[{"d":"M0 0","paint":"stroke"},{"d":"M1 1","paint":"fill"}]}""")
        assertEquals(listOf(false, true), icon.paths.map { it.isFill })
        val page = RiffetJson.instance.decodeFromString(
            PluginPageResponse.serializer(),
            """{"page":{"title":"Sub","sections":[{"id":"a","items":[{"kind":"meter","id":"m","label":"Quota","percent":42.5,"sense":"quota"},{"kind":"link","id":"l","label":"More","page":"more"}]}]}}""",
        )
        assertEquals("Sub", page.page.title)
        assertEquals(42.5, page.page.sections.single().items.first().percent)
        assertEquals("more", page.page.sections.single().items.last().page)
    }

    @Test
    fun declarativePageRendererRootDecodes() {
        val view = RiffetJson.instance.decodeFromString(
            ViewDeclaration.serializer(),
            """{"id":"acme.notes/main","title":{"en":"Notes"},"locations":["main"],"instances":"single","renderer":{"kind":"page","root":"library"}}""",
        )
        assertEquals("library", view.renderer?.root)
    }

    @Test
    fun pluginDescriptorIconDecodes() {
        val withIcon = RiffetJson.instance.decodeFromString(
            PluginDescriptor.serializer(),
            """{"id":"riffet.avatars","icon":{"svg":"assets/icon.svg"},"version":"1.0.0"}""",
        )
        assertEquals("assets/icon.svg", withIcon.icon?.svg)
        val withoutIcon = RiffetJson.instance.decodeFromString(
            PluginDescriptor.serializer(),
            """{"id":"acme.plain"}""",
        )
        assertEquals(null, withoutIcon.icon)
    }
}
