package riffet.ui.git

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import riffet.contracts.BranchInfo
import riffet.contracts.PullRequestInfo
import riffet.shared.CreatePullRequestBody
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.createPullRequest
import riffet.shared.pullRequest

/** The stable, user-worded class of a PR read/create failure; the UI maps it to its own strings. */
enum class GitPrError { GH_MISSING, GH_AUTH, FAILED }

data class GitPullRequestState(
    val loading: Boolean = false,
    val pr: PullRequestInfo? = null,
    val branch: BranchInfo? = null,
    val error: GitPrError? = null,
    val creating: Boolean = false,
    val createError: GitPrError? = null,
)

/**
 * Reads the branch's pull request and its CI checks, and creates one. The API view is routed to the
 * server that owns the project (multi-server). Reads run on the panel scope; the create write uses
 * [writeScope] so leaving the form cannot lose an accepted request.
 */
class GitPullRequestController(
    private val api: RiffetApi,
    private val projectId: String,
    private val scope: CoroutineScope,
    private val writeScope: CoroutineScope,
) {
    private val _state = MutableStateFlow(GitPullRequestState(loading = true))
    val state: StateFlow<GitPullRequestState> = _state.asStateFlow()

    private var request = 0L

    fun load() {
        if (_state.value.creating) return
        val ticket = ++request
        _state.update { it.copy(loading = true, error = null) }
        scope.launch {
            try {
                val result = ownedApi().pullRequest(projectId)
                if (ticket == request) {
                    _state.update {
                        it.copy(loading = false, pr = result.pullRequest, branch = result.branch, error = null)
                    }
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (ticket != request) return@launch
                _state.update { it.copy(loading = false, error = classify(failure)) }
            }
        }
    }

    fun create(title: String, body: String, base: String, draft: Boolean, onSent: () -> Unit = {}) {
        if (_state.value.creating) return
        // Set before launch: a second tap must not pass the guard before the coroutine starts.
        _state.update { it.copy(creating = true, createError = null) }
        // The create supersedes a PR read in flight, so its late result cannot overwrite the new PR.
        request += 1L
        writeScope.launch {
            try {
                val titleText = title.trim()
                val result = ownedApi().createPullRequest(
                    projectId,
                    CreatePullRequestBody(
                        title = titleText.takeIf { it.isNotEmpty() },
                        // The web only sends the description once a title is given.
                        body = if (titleText.isNotEmpty()) body.trim().takeIf { it.isNotEmpty() } else null,
                        base = base.trim().takeIf { it.isNotEmpty() },
                        draft = draft,
                    ),
                )
                _state.update {
                    it.copy(pr = result.pullRequest, branch = result.branch, createError = null)
                }
                onSent()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                _state.update { it.copy(createError = classify(failure)) }
            } finally {
                _state.update { it.copy(creating = false) }
            }
        }
    }

    private fun ownedApi(): RiffetApi = api.forServer(api.serverOf(projectId) ?: api.targetServerId)
}

/** gh absent or signed out is a setup state; everything else is the page's generic failure. */
private fun classify(error: Throwable): GitPrError {
    val http = error as? RiffetHttpException ?: return GitPrError.FAILED
    return when (http.code) {
        "GH_UNAVAILABLE" -> GitPrError.GH_MISSING
        "GH_OPERATION_FAILED" ->
            if (GITHUB_AUTH_HINT.containsMatchIn(http.message.orEmpty())) GitPrError.GH_AUTH else GitPrError.FAILED
        else -> GitPrError.FAILED
    }
}

private val GITHUB_AUTH_HINT = Regex("auth|login|token|not a git|no git remotes|none of the git remotes", RegexOption.IGNORE_CASE)
