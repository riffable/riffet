package riffet.ui.session

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import riffet.contracts.ShareActions
import riffet.contracts.ShareCapability
import riffet.contracts.ShareDraft
import riffet.contracts.ShareDraftRequest
import riffet.contracts.ShareSelection
import riffet.contracts.ShareStatus
import riffet.contracts.ShareTurn
import riffet.contracts.SessionShare
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.localizedMessage
import riffet.shared.owner
import riffet.shared.ownerAvatarUrl
import riffet.shared.publishShare
import riffet.shared.reconcileShare
import riffet.shared.removeShare
import riffet.shared.retryShare
import riffet.shared.shareDraft
import riffet.shared.shareStatus
import riffet.shared.shareTurns

/** The share sheet's phase; the reader preview is the only phase that needs the platform WebView. */
data class SessionShareState(
    val loading: Boolean = true,
    val status: ShareStatus? = null,
    val share: SessionShare? = null,
    val capability: ShareCapability? = null,
    val actions: ShareActions? = null,
    /** Server-localized blocker text, or null when the status is usable. */
    val blockerText: String? = null,
    val ownerName: String? = null,
    val ownerAvatarUrl: String? = null,
    val author: Boolean = false,
    val selectionMode: String = "all",
    val recentCount: Int = 20,
    val expiryDays: Int = 30,
    val turnsLoading: Boolean = false,
    val turnsError: String? = null,
    val turns: List<ShareTurn> = emptyList(),
    val nativeChatId: String? = null,
    val selectedTurnIds: Set<String> = emptySet(),
    val draft: ShareDraft? = null,
    /** `auth|history|assets|resources|finalizing`, surfaced as a localized progress line. */
    val draftStage: String? = null,
    val draftBusy: Boolean = false,
    val busy: Boolean = false,
    /** Already localized for display; an empty string means the caller should show its generic copy. */
    val error: String? = null,
)

/** One-shot outcomes the sheet turns into a snackbar. */
enum class SessionShareEvent { Published, Updated, Revoked }

/**
 * The write half of session sharing, mirroring the web `ShareDialog` state machine:
 * status/capability first, a frozen draft preview, an explicit publish, and revocation.
 *
 * The controller routes [baseApi] to the server that owns [sessionId] (`forServer(serverOf)`), so
 * every call — including the draft preview URL — lands on that server.
 */
class SessionShareController(
    baseApi: RiffetApi,
    private val scope: CoroutineScope,
    val sessionId: String,
) {
    // Every call — including the draft preview URL — must reach the server that owns this session.
    val api: RiffetApi = baseApi.forServer(baseApi.serverOf(sessionId))

    private val _state = MutableStateFlow(SessionShareState())
    val state: StateFlow<SessionShareState> = _state.asStateFlow()

    private val _events = MutableSharedFlow<SessionShareEvent>(extraBufferCapacity = 2)
    val events: SharedFlow<SessionShareEvent> = _events.asSharedFlow()

    private var statusGeneration = 0
    private var pendingNotice: Pair<String, SessionShareEvent>? = null
    private var turnsGeneration = 0
    private var draftGeneration = 0
    private var draftJob: Job? = null

    /** Reads status, capability and the owner identity the author switch needs. */
    fun load() {
        refreshStatus(fresh = true)
        scope.launch {
            try {
                val owner = api.owner()
                _state.update {
                    it.copy(
                        ownerName = owner.name?.takeIf(String::isNotBlank),
                        ownerAvatarUrl = owner.avatar?.let { avatar -> api.ownerAvatarUrl(avatar) },
                    )
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                // The author switch simply stays hidden without an owner.
            }
        }
    }

    fun refreshStatus(fresh: Boolean = false): Job {
        val generation = ++statusGeneration
        _state.update { it.copy(loading = it.status == null, error = null) }
        return scope.launch {
            try {
                val status = api.shareStatus(sessionId, fresh)
                if (generation != statusGeneration) return@launch
                _state.update { current ->
                    current.copy(
                        loading = false,
                        busy = status.share?.inProgress == true,
                        status = status,
                        share = status.share,
                        capability = status.capability,
                        actions = status.actions,
                        blockerText = status.blocker?.localizedMessage(),
                        // Only the first read adopts the saved author choice; later refreshes must not
                        // overwrite a toggle the user just moved while a publish is in flight.
                        author = if (current.status == null) status.share?.author == true else current.author,
                    )
                }
                confirmReceipt(status.share)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (generation != statusGeneration) return@launch
                _state.update { it.copy(loading = false, error = failure.displayText()) }
            }
        }
    }

    fun setSelectionMode(mode: String) {
        _state.update { it.copy(selectionMode = mode) }
        if (mode == "selected") loadTurns()
    }

    fun setRecentCount(count: Int) = _state.update { it.copy(recentCount = count) }

    fun setExpiryDays(days: Int) = _state.update { it.copy(expiryDays = days) }

    fun setAuthor(enabled: Boolean) = _state.update { it.copy(author = enabled) }

    fun loadTurns() {
        val generation = ++turnsGeneration
        _state.update { it.copy(turnsLoading = true, turnsError = null) }
        scope.launch {
            try {
                val catalog = api.shareTurns(sessionId)
                if (generation != turnsGeneration) return@launch
                val available = catalog.turns.mapTo(HashSet()) { it.id }
                _state.update {
                    it.copy(
                        turnsLoading = false,
                        turns = catalog.turns,
                        nativeChatId = catalog.nativeChatId,
                        selectedTurnIds = it.selectedTurnIds.filterTo(HashSet()) { id -> id in available },
                    )
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (generation != turnsGeneration) return@launch
                _state.update { it.copy(turnsLoading = false, turnsError = failure.displayText()) }
            }
        }
    }

    fun toggleTurn(id: String, selected: Boolean) = _state.update { current ->
        current.copy(
            selectedTurnIds = if (selected) current.selectedTurnIds + id else current.selectedTurnIds - id,
        )
    }

    fun selectAllTurns() = _state.update { it.copy(selectedTurnIds = it.turns.mapTo(HashSet()) { turn -> turn.id }) }

    fun clearTurns() = _state.update { it.copy(selectedTurnIds = emptySet()) }

    fun dismissError() = _state.update { it.copy(error = null) }

    /** Builds the frozen draft with the chosen scope. The reader preview is served from this draft. */
    fun generateDraft() {
        val current = _state.value
        if (current.draftBusy || current.busy) return
        if (current.selectionMode == "selected" && current.selectedTurnIds.isEmpty()) return
        val generation = ++draftGeneration
        draftJob?.cancel()
        _state.update { it.copy(draftBusy = true, draftStage = "auth", error = null, draft = null) }
        draftJob = scope.launch {
            try {
                val selection = when (current.selectionMode) {
                    "recent" -> ShareSelection(mode = "recent", count = current.recentCount)
                    "selected" -> ShareSelection(
                        mode = "selected",
                        turnIds = current.selectedTurnIds.toList(),
                        nativeChatId = current.nativeChatId,
                    )
                    else -> ShareSelection(mode = "all")
                }
                val body = ShareDraftRequest(selection = selection, appearance = null, author = current.author)
                val draft = api.shareDraft(sessionId, body) { progress ->
                    if (generation == draftGeneration) _state.update { it.copy(draftStage = progress.stage) }
                }
                if (generation != draftGeneration) return@launch
                _state.update { it.copy(draftBusy = false, draftStage = null, draft = draft) }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (generation != draftGeneration) return@launch
                _state.update { it.copy(draftBusy = false, draftStage = null, error = failure.displayText()) }
            }
        }
    }

    /** Drops the preview and returns to the scope form. */
    fun backToForm() {
        draftGeneration++
        draftJob?.cancel()
        _state.update { it.copy(draft = null, draftStage = null, draftBusy = false) }
    }

    /** The publisher accepts a request before the public link actually changes. */
    private val SessionShare.inProgress: Boolean
        get() = operation == "publishing" || operation == "removing"

    private suspend fun confirmReceipt(share: SessionShare?) {
        val (id, event) = pendingNotice ?: return
        if (share?.inProgress == true) return
        pendingNotice = null
        if (share?.id != id || share.operation != null || share.error != null) return
        val expected = if (event == SessionShareEvent.Revoked) "removed" else "published"
        if (share.state == expected) _events.emit(event)
    }

    fun publish() {
        val current = _state.value
        val draft = current.draft ?: return
        val event = if (current.share?.state == "published") SessionShareEvent.Updated else SessionShareEvent.Published
        runOperation(event) { api.publishShare(sessionId, draft.id, current.expiryDays) }
    }

    fun revoke() {
        val id = _state.value.share?.id ?: return
        runOperation(SessionShareEvent.Revoked) { api.removeShare(id) }
    }

    fun reconcile() {
        val id = _state.value.share?.id ?: return
        runOperation { api.reconcileShare(id) }
    }

    fun retry() {
        val id = _state.value.share?.id ?: return
        runOperation { api.retryShare(id) }
    }

    private fun runOperation(event: SessionShareEvent? = null, call: suspend () -> SessionShare) {
        if (_state.value.busy) return
        statusGeneration++
        _state.update { it.copy(busy = true, error = null) }
        scope.launch {
            try {
                val share = call()
                pendingNotice = event?.let { share.id to it }
                _state.update { current ->
                    current.copy(
                        busy = share.inProgress, share = share, draft = null,
                        status = current.status?.copy(share = share),
                    )
                }
                confirmReceipt(share)
                refreshStatus()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                _state.update { it.copy(busy = false, error = failure.displayText()) }
            }
        }
    }

    /** HTTP errors already carry the server catalog's localized text; everything else gets the sheet's generic copy. */
    private fun Throwable.displayText(): String? =
        (this as? RiffetHttpException)?.message?.takeIf { it.isNotBlank() } ?: ""
}
