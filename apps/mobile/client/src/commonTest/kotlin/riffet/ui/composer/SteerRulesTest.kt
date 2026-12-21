package riffet.ui.composer

import riffet.contracts.*
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SteerRulesTest {
    private fun capabilities(
        supportsSteer: Boolean = true,
        steerCapabilities: NativeSteerCapabilities? = null,
        compactCommand: String? = "compact",
    ) = NativeBackendCapabilities(
        backendId = NativeBackendId.CLAUDE,
        label = "Claude Code",
        interactionTransport = NativeInteractionTransport.BOTH,
        supportsResume = true,
        supportsInterrupt = true,
        supportsHistory = true,
        supportsModelSelection = true,
        supportsModeSelection = false,
        supportsPermissionSelection = true,
        supportsSteer = supportsSteer,
        steerCapabilities = steerCapabilities,
        compactCommand = compactCommand,
    )

    private fun attachment(id: String, mimeType: String) =
        Attachment(id = id, name = "file", mimeType = mimeType, path = "/tmp/$id", size = 12)

    @Test
    fun `canSteerTurn requires supportsSteer and live steerable turn`() {
        val status = NativeStatus(
            phase = NativeStatusPhase.BUSY,
            activeTurn = NativeActiveTurn("s1", "t1"),
        )
        assertFalse(canSteerTurn(null, status, capabilities(supportsSteer = false)))
        assertTrue(canSteerTurn(null, status, capabilities(supportsSteer = true)))
        val controlNoSteer = SessionControlSnapshot(
            revision = 1, runtime = "ready", inbox = emptyList(), activity = NativeActivitySummary(),
            activeTurn = ActiveTurnState(phase = "running", canStop = true, canSteer = false),
            capabilities = SessionControlCapabilities(canStop = true, canSteer = false, canSendNow = true),
        )
        assertFalse(canSteerTurn(controlNoSteer, status, capabilities(supportsSteer = true)))
        val controlNoTurn = controlNoSteer.copy(activeTurn = null)
        assertFalse(canSteerTurn(controlNoTurn, status, capabilities(supportsSteer = true)))
    }

    @Test
    fun `canSteerDraft enforces attachment skill command and length limits`() {
        val claude = capabilities(
            steerCapabilities = NativeSteerCapabilities(attachments = "files", skills = false, maxChars = 6000),
        )
        val cursor = capabilities(
            steerCapabilities = NativeSteerCapabilities(attachments = "none", skills = false, maxChars = 6000),
        )
        val codex = capabilities(
            steerCapabilities = NativeSteerCapabilities(attachments = "all", skills = true),
        )
        val skillCatalog = NativeSlashCatalog(items = listOf(NativeSlashItem(name = "review", kind = "skill")))

        // Claude: keeps steer on empty draft and text/plain file, blocks images, skills, and >6000 chars.
        assertTrue(canSteerDraft("", emptyList(), emptyList(), emptyList(), claude, skillCatalog))
        assertTrue(canSteerDraft("follow up", listOf(attachment("a1", "text/plain")), emptyList(), emptyList(), claude, skillCatalog))
        assertFalse(canSteerDraft("follow up", listOf(attachment("a2", "image/png")), emptyList(), emptyList(), claude, skillCatalog))
        assertFalse(canSteerDraft("", emptyList(), listOf("image/jpeg"), emptyList(), claude, skillCatalog))
        assertFalse(canSteerDraft("run /review now", emptyList(), emptyList(), emptyList(), claude, skillCatalog))
        assertFalse(canSteerDraft("x".repeat(6001), emptyList(), emptyList(), emptyList(), claude, skillCatalog))

        // Cursor: blocks any attachment and any skill token.
        assertFalse(canSteerDraft("follow up", listOf(attachment("a1", "text/plain")), emptyList(), emptyList(), cursor, skillCatalog))
        assertFalse(canSteerDraft("/review", emptyList(), emptyList(), emptyList(), cursor, skillCatalog))
        assertTrue(canSteerDraft("plain follow up", emptyList(), emptyList(), emptyList(), cursor, skillCatalog))

        // Codex: allows images & enabled skills, blocks CLI slash commands.
        assertTrue(canSteerDraft("/review check this", listOf(attachment("a2", "image/png")), emptyList(), emptyList(), codex, skillCatalog))
        assertFalse(canSteerDraft("/compact", emptyList(), emptyList(), emptyList(), codex, skillCatalog))
    }

    @Test
    fun `canSteerQueuedRun filters unsupported queued runs in fallback mode`() {
        val stamp = "2026-12-14T00:00:00Z"
        fun queuedRun(text: String, attachmentIds: List<String> = emptyList()) = Run(
            id = "r1", commandId = "c1", sessionId = "s1", prompt = text, state = RunState.QUEUED,
            native = NativeRunDetails(
                input = NativeRunInput(text = text, attachmentIds = attachmentIds, context = emptyList()),
                config = NativeRunConfig(mode = "agent"), fingerprint = "fp",
                delivery = NativeDeliveryState.QUEUED, attempt = 0, configRevision = 0,
            ),
            createdAt = stamp, updatedAt = stamp,
        )
        val cursor = capabilities(
            steerCapabilities = NativeSteerCapabilities(attachments = "none", skills = false, maxChars = 6000),
        )
        assertFalse(canSteerQueuedRun(queuedRun("with file", listOf("att-1")), cursor))
        assertFalse(canSteerQueuedRun(queuedRun("please /review"), cursor))
        assertTrue(canSteerQueuedRun(queuedRun("plain text"), cursor))
    }
}
