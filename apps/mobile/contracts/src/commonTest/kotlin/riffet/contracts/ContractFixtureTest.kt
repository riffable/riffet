package riffet.contracts

import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertFails
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Decodes the Space fixtures of `scripts/gen-contracts.ts`: every `max` and `min` payload must
 * decode to the hand-written DTO and encode back without losing a field, and `future` payloads must
 * decode even though they carry a field (or an enum value) this build does not know.
 *
 * Contracts without a serializer in [serializerFor] must be listed in `UNMODELLED_CONTRACTS` with a reason;
 * a name in neither place fails the test. Frames with custom serializers are also covered by
 * `SyncContractFixtureTest`.
 */
class ContractFixtureTest {

    private val json = RiffetJson.instance
    /**
     * Encoding the DTOs back must spell out a default (`state`, `mode`, `delivery`) too, or a field
     * this build dropped would look identical to one it merely left at its default.
     */
    private val roundTrip = Json(json) { encodeDefaults = true }
    private val max = CONTRACT_MAX_FIXTURES.toMap()

    @Test
    fun maxAndMinDecodeEveryModelledSpaceContractWithoutLosingFields() {
        val lost = (CONTRACT_MAX_FIXTURES + CONTRACT_MIN_FIXTURES).flatMap { (name, payload) ->
            val serializer = modelled(name) ?: return@flatMap emptyList()
            val wire = json.parseToJsonElement(payload)
            val value = roundTrip.decodeFromJsonElement(serializer, wire)
            lostFields(wire, roundTrip.encodeToJsonElement(serializer, value), name)
        }
        assertEquals(emptyList(), lost.filterNot { path -> UNMODELLED_CONTRACT_FIELDS.any { it in path } })
    }

    @Test
    fun futureUnknownFieldsAreIgnored() {
        val lost = CONTRACT_FUTURE_FIXTURES.filterNot { it.first.endsWith("#unknown-enum") }.flatMap { (name, payload) ->
            val serializer = modelled(name) ?: return@flatMap emptyList()
            val value = roundTrip.decodeFromString(serializer, payload)
            lostFields(json.parseToJsonElement(max.getValue(name)), roundTrip.encodeToJsonElement(serializer, value), name)
        }
        assertEquals(emptyList(), lost.filterNot { path -> UNMODELLED_CONTRACT_FIELDS.any { it in path } })
    }

    @Test
    fun futureEnumValuesAreKeptAsStrings() {
        val checked = CONTRACT_FUTURE_FIXTURES.filter { it.first.endsWith("#unknown-enum") }
        assertTrue(checked.isNotEmpty())
        for ((name, payload) in checked) {
            val serializer = modelled(name) ?: continue
            // Decoding to `UNKNOWN` is asserted, with the typed variants, by SyncContractFixtureTest.
            if (contractOf(name) in UNKNOWN_BY_TYPE) continue
            val wire = json.parseToJsonElement(payload)
            val value = roundTrip.decodeFromJsonElement(serializer, wire)
            val lost = lostFields(wire, roundTrip.encodeToJsonElement(serializer, value), name)
            assertEquals(emptyList(), lost.filterNot { path -> UNMODELLED_CONTRACT_FIELDS.any { it in path } || UNKNOWN_COLLAPSING_ENUMS.any { it in path } }, name)
        }
    }

    @Test
    fun optionalThemeDesignRoundTripsAndLegacyThemesOmitIt() {
        val legacy = CustomTheme("custom-test-theme-1", "Test", palette = ThemePalette(emptyMap(), emptyMap()), ansi = ThemeAnsi(emptyList(), emptyList()))
        val wire = json.encodeToString(CustomTheme.serializer(), legacy)
        assertTrue("design" !in wire)
        assertEquals(legacy, json.decodeFromString(CustomTheme.serializer(), wire))
        val theme = legacy.copy(design = ThemeDesign(tokens = ThemeDesignTokens(
            typography = mapOf("input" to ThemeTextStyle(size = 17.0, family = "system")),
            dimensions = mapOf("controlHeight" to 48.0),
            motion = mapOf("pressOpacity" to 0.4),
            colors = ThemeDesignColors(light = mapOf("card" to "#abcdef80")),
        ), styles = mapOf(
            "riffet" to ThemeDesignTokens(variants = mapOf("settingsIcons" to "plain")),
            "material3" to ThemeDesignTokens(colors = ThemeDesignColors(dark = mapOf("input" to "#123456"))),
        )))
        assertEquals(theme, json.decodeFromString(CustomTheme.serializer(), json.encodeToString(CustomTheme.serializer(), theme)))
        val invalid = listOf(
            """{"version":2}""", """{"tokens":{}}""", """{"version":1,"styles":{"android":{}}}""",
            """{"version":1,"tokens":{"dimensions":{"controlHeight":47}}}""",
            """{"version":1,"tokens":{"dimensions":{"drawerWidth":"304"}}}""",
            """{"version":1,"tokens":{"dimensions":{"menuMinWidth":400,"menuMaxWidth":200}}}""",
            """{"version":1,"tokens":{"variants":{"settingsIcons":"glass"}}}""",
            """{"version":1,"tokens":{"typography":{"input":{"family":"other"}}}}""",
            """{"version":1,"tokens":{"colors":{"light":{"card":"red"}}}}""",
            """{"version":1,"tokens":{"future":1}}""", """{"version":1,"tokens":null}""",
        )
        invalid.forEach { payload -> assertFails { json.decodeFromString(ThemeDesignSerializer, payload) } }
    }

    @Test
    fun optionalThemeSyntaxRoundTripsAndLegacyThemesOmitIt() {
        val legacy = CustomTheme("custom-test-theme-1", "Test", palette = ThemePalette(emptyMap(), emptyMap()), ansi = ThemeAnsi(emptyList(), emptyList()))
        val wire = json.encodeToString(CustomTheme.serializer(), legacy)
        assertTrue("syntax" !in wire)
        val half = ThemeSyntaxHalf(
            colors = mapOf("comment" to "#8c8c8c", "keyword" to "#0033b3"),
            commentItalic = false,
        )
        val withSyntax = legacy.copy(syntax = ThemeSyntax(light = half, dark = half.copy(commentItalic = true)))
        assertEquals(withSyntax, json.decodeFromString(CustomTheme.serializer(), json.encodeToString(CustomTheme.serializer(), withSyntax)))
    }

    @Suppress("UNCHECKED_CAST")
    private fun serializerFor(name: String): KSerializer<Any>? = when (contractOf(name)) {
        "ShareDraftRequest" -> ShareDraftRequest.serializer()
        "ShareCapability" -> ShareCapability.serializer()
        "SessionShare" -> SessionShare.serializer()
        "ShareStatus" -> ShareStatus.serializer()
        "ShareDraft" -> ShareDraft.serializer()
        "ShareTurnCatalog" -> ShareTurnCatalog.serializer()
        "ShareDraftEvent" -> ShareDraftEvent.serializer()
        "DeviceReport" -> DeviceReport.serializer()
        "DeviceCall" -> DeviceCall.serializer()
        "DeviceCallOutcome" -> DeviceCallOutcome.serializer()
        "DeviceFile" -> DeviceFile.serializer()
        "DeviceLease" -> DeviceLease.serializer()
        "DeviceAdbStatus" -> DeviceAdbStatus.serializer()
        "DeviceAdbGrant" -> DeviceAdbGrant.serializer()
        "LinkedTeamMember" -> LinkedTeamMember.serializer()
        "Session" -> Session.serializer()
        "SessionListDelta" -> SessionListDelta.serializer()
        "SessionState" -> SessionState.serializer()
        "Run" -> Run.serializer()
        "RunState" -> RunState.serializer()
        "SyncFrame" -> SyncFrame.serializer()
        "TimelineRow" -> TimelineRow.serializer()
        "TimelinePage" -> TimelinePage.serializer()
        "TimelineChanges" -> TimelineChanges.serializer()
        "LaneFind" -> LaneFind.serializer()
        else -> null
    } as KSerializer<Any>?

    /** The serializer of [name], or a failure that names a contract the phone has not taken a position on. */
    private fun modelled(name: String): KSerializer<Any>? {
        val contract = contractOf(name)
        val serializer = serializerFor(name)
        if (serializer != null) return serializer
        assertTrue(contract in UNMODELLED_CONTRACTS, "contract $contract has no Kotlin serializer in serializerFor and no reason in UNMODELLED_CONTRACTS")
        return null
    }

    private fun contractOf(name: String) = name.substringBefore('#').substringBefore('~')

    @Test
    fun everyUnmodelledContractIsStillUnmapped() {
        val names = (CONTRACT_MAX_FIXTURES + CONTRACT_MIN_FIXTURES + CONTRACT_FUTURE_FIXTURES).map { contractOf(it.first) }.toSet()
        assertEquals(emptySet(), UNMODELLED_CONTRACTS.keys.filter { serializerFor(it) != null }.toSet(), "mapped contracts listed as unmodelled")
        assertEquals(emptySet(), UNMODELLED_CONTRACTS.keys - names, "unmodelled contracts without fixtures")
    }

    /** Fields of the TS contract the phone does not model. Keep this short and explained. */
    private val UNMODELLED_CONTRACT_FIELDS = listOf(
        // Server-side launch, fork and binding bookkeeping on `Session`; the phone does not read it.
        ".previousNativeSessionIds",
        ".inheritedHistory",
        ".quickExitCount",
        ".configPending",
        // The phone keeps the sidecar's address and fingerprint; the usage profile and hook attachment are Web-only.
        ".nativeRuntime.profileId",
        ".nativeRuntime.attachment",
        // Policy inputs the server evaluates on a session's origin (channel audience, supervision jobs, plugin
        // ownership); the phone reads `kind` and the ids that link sessions.
        ".origin.pluginId",
        ".origin.channel",
        ".origin.job",
        ".origin.assistantRunId",
        // Reusable agent workflows are Web-only for now (docs/PARITY.md); the phone does not read the
        // workflow project link or the editing owner on a session origin.
        ".origin.workflowProjectId",
        ".origin.workflowEditorId",
        // Server-side dispatch and turn-chain bookkeeping on `NativeRunDetails`; the phone does not read it.
        ".native.replaceInput",
        ".native.checkpointAttempted",
        ".native.expectsTurnOutcome",
        ".native.slashCommand",
        ".native.previousTurnIds",
        ".native.inputEntry",
        // The run machine's lifecycle: the phone reads the `standing` the server computes from it, never the lifecycle.
        ".native.lifecycle",
        // Web opts into streamed stops. The phone still uses the synchronous stop API.
        ".control.stops",
        ".control.terminalBinding",
    )

    /**
     * Enums that decode an unknown spelling to `UNKNOWN` and encode that as an empty wire value, by design
     * (the metrics enums, see `RunMetrics`); the unknown-enum fixture cannot round-trip them as strings.
     */
    private val UNKNOWN_COLLAPSING_ENUMS = listOf(".metrics.tokens", ".metrics.window", ".standing.status", ".standing.input", ".standing.actions")

    /** Frames and timeline rows whose unknown enum spellings decode to typed `UNKNOWN` values and are not written back verbatim. */
    private val UNKNOWN_BY_TYPE = setOf("SyncFrame", "TimelineRow", "TimelinePage", "TimelineChanges")

    /**
     * Contracts in the registry that have no serializer in [serializerFor], with the reason. A contract
     * that is in neither place fails [maxAndMinDecodeEveryModelledSpaceContractWithoutLosingFields].
     */
    private val UNMODELLED_CONTRACTS = mapOf(
        "NativeRunRecovery" to "Modelled in :client (`Dtos.kt`), not in :contracts, so this module cannot decode it; no fixture test in :client covers it.",
        "NativeStopRequest" to "Request body; the phone builds it from `:client`'s own `NativeStopRequest` (`Dtos.kt`), which :contracts does not see.",
        "NativeRunStopRequest" to "Request body for Web's streamed stop API. The phone keeps sending NativeStopRequest.",
        "NativeRuntimeActionRequest" to "Request body; the phone sends it as an ad-hoc JSON object in `RiffetApi.nativeRuntimeAction` and has no DTO.",
        "DeviceInfo" to "`GET /api/devices` entries; the phone reads them as `PublicDevice` in :client (`Dtos.kt`), which :contracts does not see.",
        "DeviceCallReceipt" to "Response to the result POST of a device call; the phone discards the body (`RiffetApiDevices.kt`).",
        "RiffetDeviceAction" to "`GET /api/sessions/:id/device-actions`, the conversation's device audit trail; no phone screen or client call reads it.",
    )
}
