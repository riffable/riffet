package riffet.win

import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeInteractionAction
import riffet.contracts.NativeInteractionKind
import riffet.contracts.NativeInteractionResultStatus
import riffet.contracts.SessionQuestion
import riffet.i18n.L10n
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.answerInboxQuestion
import riffet.ui.interaction.InteractionDraft
import riffet.ui.interaction.carriesSelection
import riffet.ui.interaction.interactionRequest
import riffet.ui.interaction.interactionSelectsOptions
import riffet.ui.interaction.isInteractionRenderable
import riffet.ui.interaction.otherTextLocked
import riffet.ui.interaction.sanitizeOtherText
import riffet.ui.interaction.snapshotInteractionDraft
import riffet.ui.state.InboxStore
import riffet.ui.state.SessionStore
import riffet.ui.state.interactionChoices

/** Only the selected conversation has a live CLI. Inbox questions span all conversations. */
internal suspend fun SessionStore.observeInteractions(baseUrl: String, inbox: InboxStore, emit: (String) -> Unit) {
    combine(
        interactionState.map { it.sessionId to it.interaction }.distinctUntilChanged(),
        inbox.state.map { it.loaded to it.questions }.distinctUntilChanged(),
    ) { (id, native), (loaded, questions) ->
        buildJsonObject {
            put("baseUrl", baseUrl)
            put("sessionId", id.orEmpty())
            put("inboxLoaded", loaded)
            put("requests", buildJsonArray {
                if (id != null && native != null) add(native.card(id))
                for (question in questions) add(question.card())
            })
        }.toString()
    }.distinctUntilChanged().collect { emit(it) }
}

private val declineIds = setOf("deny", "reject", "decline", "cancel", "no")
private val quickActions = declineIds + setOf("approve", "allow", "allow-once", "accept", "yes")

private fun NativeInteraction.declines(action: NativeInteractionAction) = action.id in declineIds ||
    (kind == NativeInteractionKind.PERMISSION && action.id.startsWith("option:") && action.tone == "danger")

private fun NativeInteraction.supported() = kind != NativeInteractionKind.UNKNOWN && isInteractionRenderable(this)

private fun NativeInteraction.card(sessionId: String): JsonObject {
    val supported = supported()
    val selecting = supported && interactionSelectsOptions(this)
    val draft = snapshotInteractionDraft(this)
    val quick = supported && kind == NativeInteractionKind.PERMISSION && !selecting &&
        interactionChoices(this).isNotEmpty()
    return buildJsonObject {
        put("sessionId", sessionId)
        put("source", "native")
        put("id", id)
        put("revision", revision)
        put("title", title)
        put("message", message)
        put("questionIndex", questionIndex)
        put("questionCount", questionCount)
        put("multiple", multiple == true)
        put("allowOther", selecting && allowOther == true)
        put("otherText", draft.otherText)
        put("otherLocked", otherTextLocked(this@card))
        put("options", buildJsonArray {
            if (selecting) for (option in options) add(buildJsonObject {
                put("id", option.id)
                put("label", option.label)
                put("selected", option.id in draft.selectedIds)
                put("description", option.description)
                put("preview", option.preview)
            })
        })
        put("actions", buildJsonArray {
            if (supported) for (action in actions) add(buildJsonObject {
                put("id", action.id)
                put("label", action.label)
                put("detail", action.detail)
                put("tone", action.tone)
                put("selecting", carriesSelection(this@card, action.id))
                put("decline", declines(action))
                put("approval", kind != NativeInteractionKind.QUESTION && !declines(action))
                put("quick", quick && action.id in quickActions)
            })
        })
    }
}

private fun SessionQuestion.card() = buildJsonObject {
    put("source", "inbox")
    put("sessionId", sessionId)
    put("id", id)
    put("revision", at)
    put("title", senderName)
    put("message", text)
    put("allowOther", true)
    put("options", buildJsonArray {
        options.orEmpty().forEachIndexed { index, label -> add(buildJsonObject {
            put("id", index.toString())
            put("label", label)
        }) }
    })
    put("actions", buildJsonArray {
        add(buildJsonObject {
            put("id", "answer")
            put("selecting", true)
            put("tone", "primary")
        })
    })
}

/** Called inside storeCommand, with selection, origin and session epoch already checked. */
internal suspend fun SessionStore.answerWindowsInteraction(
    api: RiffetApi, inbox: InboxStore?, sessionId: String, source: String, id: String, revision: String,
    requestId: String, action: String, ids: List<String>, text: String,
): Boolean {
    val stale = L10n.uiText("composer.error.interactionStillPending")
    require(id.isNotBlank() && revision.isNotBlank() && requestId.isNotBlank() && action.isNotBlank()) { stale }
    if (source == "inbox") {
        val question = inbox?.state?.value?.questions?.singleOrNull {
            it.id == id && it.at == revision && it.sessionId == sessionId
        }
        require(question != null && action == "answer") { stale }
        val answer = if (ids.isEmpty()) text.trim() else {
            require(ids.size == 1 && text.isBlank()) { stale }
            ids.single().toIntOrNull()?.let { question.options?.getOrNull(it) }.orEmpty()
        }
        require(answer.isNotBlank()) { stale }
        try {
            api.answerInboxQuestion(id, answer, requestId)
        } finally {
            inbox.refresh()
        }
        return true
    }
    val current = interaction.value
    require(source == "native" && current != null && current.id == id && current.revision == revision &&
        current.supported() && current.actions.any { it.id == action }) { stale }
    if (carriesSelection(current, action)) {
        require(ids.distinct().size == ids.size && ids.all { id -> current.options.any { it.id == id } } &&
            (current.multiple == true || ids.size + (if (text.isBlank()) 0 else 1) == 1) &&
            (ids.isNotEmpty() || text.isNotBlank()) && (current.allowOther == true || text.isEmpty()) &&
            (text.isNotBlank() || !otherTextLocked(current)) && text == sanitizeOtherText(text)) { stale }
    } else {
        require(ids.isEmpty() && text.isEmpty()) { stale }
    }
    val request = interactionRequest(current, InteractionDraft(revision, ids, text), action, requestId)
    val result = try {
        respondToInteraction(sessionId, request)
    } catch (failure: RiffetHttpException) {
        if (failure.status in listOf(404, 409, 410) && openSession.value.sessionId == sessionId) syncInteraction()
        throw failure
    }
    if (result.status == NativeInteractionResultStatus.COMPLETED ||
        result.status == NativeInteractionResultStatus.ADVANCED && result.interaction != null) return true
    if (openSession.value.sessionId == sessionId) syncInteraction()
    return false
}
