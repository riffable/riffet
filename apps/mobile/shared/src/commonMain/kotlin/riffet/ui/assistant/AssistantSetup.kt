package riffet.ui.assistant

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import riffet.contracts.AssistantDelegation
import riffet.contracts.AssistantInstructions
import riffet.contracts.AssistantMemory
import riffet.contracts.AssistantPack
import riffet.shared.AgentMemberFile
import riffet.shared.DownloadCenter
import riffet.shared.RiffetApi
import riffet.shared.addTeamPack
import riffet.shared.endTeamDelegation
import riffet.shared.forgetTeamMemberMemory
import riffet.shared.memberDelegations
import riffet.shared.memberFiles
import riffet.shared.memberInstructions
import riffet.shared.memberMemory
import riffet.shared.removeTeamPack
import riffet.shared.saveMemberInstructions
import riffet.shared.teamDelegations
import riffet.shared.teamPacks

/**
 * Memory, rules, files and delegations as the sheets and rows read them: per team member when
 * [memberId] is set (`/api/team/members/:id/…`), or team-wide packs and delegations (`/api/team/…`) when null.
 */
@Stable
internal class AssistantSetup(private val api: RiffetApi?, private val scope: CoroutineScope, private val memberId: String? = null) {
    var instructions by mutableStateOf<AssistantInstructions?>(null)
        private set
    var memory by mutableStateOf<AssistantMemory?>(null)
        private set
    var memoryFailed by mutableStateOf(false)
        private set
    var delegations by mutableStateOf<List<AssistantDelegation>?>(null)
        private set
    /** The capability packs (docs/ASSISTANT.md §8.2); shared across the team. */
    var packs by mutableStateOf<List<AssistantPack>?>(null)
        private set
    /** What the member left in its `files/` folder. */
    var files by mutableStateOf<List<AgentMemberFile>>(emptyList())
        private set
    private var loaded = false

    /**
     * Ignore superseded memory reads: a refresh started before a delete (or before a newer refresh)
     * must not land afterwards and restore the row that went away.
     */
    private var memoryGeneration = 0

    /** Reads once; the sheets call [refresh] when they open. */
    fun load() {
        if (loaded) return
        loaded = true
        refresh()
    }

    fun refresh() {
        val client = api ?: return
        val member = memberId
        if (member != null) {
            scope.launch { runCatching { client.memberInstructions(member) }.onSuccess { instructions = it } }
            scope.launch { refreshMemory(client, member) }
            scope.launch { runCatching { client.memberDelegations(member) }.onSuccess { delegations = it } }
            scope.launch { runCatching { client.memberFiles(member) }.onSuccess { files = it } }
        } else {
            scope.launch { runCatching { client.teamDelegations() }.onSuccess { delegations = it } }
        }
    }

    private suspend fun refreshMemory(client: RiffetApi, member: String) {
        val generation = ++memoryGeneration
        try {
            val fresh = client.memberMemory(member)
            if (generation == memoryGeneration) {
                memory = fresh
                memoryFailed = false
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            if (generation == memoryGeneration && memory == null) memoryFailed = true
        }
    }

    suspend fun forgetMemoryEntry(name: String) {
        val client = api ?: return
        val member = memberId ?: return
        client.forgetTeamMemberMemory(member, name)
        // The old index may still mention the removed file. Only display the refreshed one.
        memory = memory?.let { current ->
            current.copy(index = "", entries = current.entries.filterNot { it.name == name })
        }
        refreshMemory(client, member)
    }

    /** Saves one of [files] to the phone's downloads, like a project file. */
    fun download(file: AgentMemberFile) {
        val client = api ?: return
        val member = memberId ?: return
        DownloadCenter.shared.startMemberFile(client, member, file.path)
    }

    fun loadPacks() {
        val client = api ?: return
        scope.launch { runCatching { client.teamPacks() }.onSuccess { packs = it } }
    }

    /** Adds or removes a pack; throws what the server says. */
    suspend fun setPack(id: String, on: Boolean) {
        val client = api ?: return
        packs = if (on) client.addTeamPack(id) else client.removeTeamPack(id)
    }

    /** Saves the rules, or restores the default for a null [text]; throws what the server says. */
    suspend fun saveInstructions(text: String?) {
        val client = api ?: return
        val member = memberId ?: return
        instructions = client.saveMemberInstructions(member, text)
    }

    suspend fun end(id: String) {
        val client = api ?: return
        val ended = client.endTeamDelegation(id)
        delegations = delegations?.map { if (it.id == id) ended else it }
    }
}
