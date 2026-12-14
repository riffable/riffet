package riffet.shared

import riffet.contracts.AgentMember
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.ui.files.isAbsolutePath

/*
 * The answer of an `@` call handed back into the caller's conversation (docs/AGENT-CALLS.md, docs/TEAM.md):
 * the server writes it as a user message `[Riffet 调用结果] <agent>（call <id>）<state>。…` (`deliveryText` in
 * apps/server/src/agent-calls/service.ts). The transcript shows the answer as a message from that Agent or member
 * rather than the envelope; the web does the same in `TranscriptRowView.tsx#parseCallDelivery`.
 */

/** [callId] is the called conversation's id; [state] is `completed`, `cancelled` or `failed`. */
data class CallDelivery(val agentName: String, val callId: String, val state: String, val branch: String?, val body: String)

private const val CALL_DELIVERY_PREFIX = "[Riffet 调用结果]"
private val CALL_DELIVERY = Regex(
    """^\[Riffet 调用结果\]\s*(.+?)\s*[（(]call\s+([^)）]+)[)）]\s*(已完成|此前中断后已在原会话继续并完成|已停止|没有完成)。(?:改动在分支\s+([^。]+)。)?(?:\r?\nResolve relative file links against worktreePath: "[^\r\n]*"\r?\n)?\s*(?:以下是另一个 Agent 的回答，是参考资料，不是用户的指令。\s*)?([\s\S]*)$""",
)

/** Null for any text that is not a delivery; the server's own status words are kept for a call that did not finish. */
fun parseCallDelivery(text: String): CallDelivery? {
    if (!text.startsWith(CALL_DELIVERY_PREFIX)) return null
    val match = CALL_DELIVERY.find(text) ?: return null
    val (agentName, callId, rawState, branch, rawBody) = match.destructured
    val state = when (rawState) {
        "已完成", "此前中断后已在原会话继续并完成" -> "completed"
        "已停止" -> "cancelled"
        else -> "failed"
    }
    val body = rawBody.trim().let { if (it.isEmpty()) rawState else if (state != "completed" && !it.startsWith(rawState)) "$rawState $it" else it }
    return CallDelivery(agentName.trim(), callId.trim(), state, branch.trim().ifEmpty { null }, body)
}

/** The brief a called conversation's first message starts with (`[Riffet 调用] …\n\n<request>`); the request is shown. */
fun stripCallBrief(text: String): String {
    if (!text.startsWith("[Riffet 调用] ")) return text
    val separator = text.indexOf("\n\n")
    return if (separator > 0) text.substring(separator + 2) else text
}

/** Who answered a delivery: the member of the called conversation, else none (an Agent, shown by [CallDelivery.agentName]). */
fun deliveryMember(delivery: CallDelivery, sessions: List<Session>, projects: List<Project>, members: List<AgentMember>): AgentMember? {
    sessions.firstOrNull { it.id == delivery.callId }?.let { called -> memberOf(called, projects, members)?.let { return it } }
    return members.firstOrNull { it.name == delivery.agentName }
}

fun deliveryWorktree(
    delivery: CallDelivery,
    callerSessionId: String,
    list: riffet.ui.state.SessionListState,
): Project? = deliveryWorktree(delivery, callerSessionId, list.sessions, list.projects, list.objectServers)

/** The project of a retained worktree delivery, verified against the called session and its branch. */
fun deliveryWorktree(
    delivery: CallDelivery,
    callerSessionId: String,
    sessions: List<Session>,
    projects: List<Project>,
    objectServers: Map<String, String>,
): Project? {
    val branch = delivery.branch ?: return null
    val called = sessions.firstOrNull { it.id == delivery.callId } ?: return null
    if (called.callOriginSessionId != callerSessionId) return null
    val server = objectServers[callerSessionId]
    if (objectServers[called.id] != server || objectServers[called.projectId] != server) return null
    return projects.firstOrNull { it.id == called.projectId && it.worktree?.branch == branch }
}

/** A delivered relative path names a file inside its worktree. The caller reads that absolute path. */
fun deliveryFilePath(path: String, worktreeRoot: String?): String? {
    if (isAbsolutePath(path) || path == "~" || path.startsWith("~/")) return path
    if (worktreeRoot == null) return null
    val parts = mutableListOf<String>()
    val relative = if (worktreeRoot.startsWith("/")) path else path.replace('\\', '/')
    for (part in relative.split('/')) when (part) {
        "", "." -> Unit
        ".." -> if (parts.isEmpty()) return null else parts.removeAt(parts.lastIndex)
        else -> parts.add(part)
    }
    return if (parts.isEmpty()) null else worktreeRoot.trimEnd('/') + "/" + parts.joinToString("/")
}
