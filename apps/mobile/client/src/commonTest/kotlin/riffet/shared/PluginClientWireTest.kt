package riffet.shared

import riffet.contracts.RiffetJson
import kotlin.test.Test
import kotlin.test.assertEquals

/** The approval and icon shapes of `packages/contracts/src/plugins.ts`; a newer server may add fields. */
class PluginClientWireTest {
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
