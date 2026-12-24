package riffet.shared

import kotlinx.serialization.Serializable
import riffet.contracts.AssistantRunSummary

@Serializable
private data class MemberRuns(val runs: List<AssistantRunSummary>)

/** Recent background runs on the entry server for a team member. */
@Throws(Exception::class)
suspend fun RiffetApi.teamMemberRuns(id: String, limit: Int = 20): List<AssistantRunSummary> =
    get("/api/team/members/${id.enc()}/runs", listOf("limit" to limit.toString())).decode<MemberRuns>().runs
