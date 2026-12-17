package riffet.contracts

import kotlinx.serialization.Serializable

/**
 * Another conversation's Agent calling this server's Agents (docs/AGENT-CALLS.md). Mirrors
 * `packages/contracts/src/agent-calls.ts`: a call is one conversation the caller opened (`id` is
 * that conversation's id); each `agent_call` is one of its turns.
 */
@Serializable
data class AgentCallTurn(
    val runId: String,
    val callerRunId: String? = null,
    val prompt: String,
    /** `"working" | "input-required" | "completed" | "failed" | "cancelled"` */
    val state: String,
    val createdAt: String,
)

@Serializable
data class AgentCall(
    val id: String,
    val callerSessionId: String,
    val backendId: String,
    val backendProfileId: String? = null,
    val model: String? = null,
    val memberId: String? = null,
    val memberName: String? = null,
    val mode: String = "consult",
    val title: String = "",
    /** The state of its latest turn: `"working" | "input-required" | "completed" | "failed" | "cancelled"`. */
    val state: String = "completed",
    val branch: String? = null,
    val latest: String? = null,
    val turns: List<AgentCallTurn> = emptyList(),
    val createdAt: String = "",
    val updatedAt: String = "",
) {
    val isWorking: Boolean get() = state == "working" || state == "input-required"
}

@Serializable
data class AgentCallListResponse(
    val calls: List<AgentCall> = emptyList(),
)
