package riffet.ui.mail

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import riffet.contracts.MailAccount
import riffet.contracts.MailDraft
import riffet.contracts.MailDraftInput
import riffet.contracts.MailFolder
import riffet.contracts.MailLabel
import riffet.contracts.MailListQuery
import riffet.contracts.MailMessage
import riffet.contracts.MailMessageSummary
import riffet.contracts.MailModifyInput
import riffet.contracts.MailProviderInfo
import riffet.contracts.MailThread
import riffet.shared.AppPreferences
import riffet.shared.RiffetApi
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.createMailDraft
import riffet.shared.deleteMailDraft
import riffet.shared.mailDrafts
import riffet.shared.mailFolders
import riffet.shared.mailLabels
import riffet.shared.mailMessage
import riffet.shared.mailMessages
import riffet.shared.mailState
import riffet.shared.mailThread
import riffet.shared.modifyMailMessages
import riffet.shared.respondMailReceipt
import riffet.shared.sendMailDraft
import riffet.shared.trashMailMessages
import riffet.shared.updateMailDraft
import riffet.ui.timeline.platformNowMillis

/** Which bucket is active in the mail list. */
internal enum class MailBucket { FOLDER, LABEL, FLAGGED, DRAFTS }

internal data class MailUiState(
    val loadingState: Boolean = true,
    val stateError: String? = null,
    val providers: List<MailProviderInfo> = emptyList(),
    val accounts: List<MailAccount> = emptyList(),
    val activeAccountId: String? = null,
    val folders: List<MailFolder> = emptyList(),
    val labels: List<MailLabel> = emptyList(),
    val bucket: MailBucket = MailBucket.FOLDER,
    val activeFolderId: String? = null,
    val activeLabelId: String? = null,
    val unreadOnly: Boolean = false,
    val searchQuery: String = "",
    val appliedQuery: String = "",
    val loadingList: Boolean = false,
    val refreshingList: Boolean = false,
    val loadingMore: Boolean = false,
    val listError: String? = null,
    val messages: List<MailMessageSummary> = emptyList(),
    val drafts: List<MailDraft> = emptyList(),
    val nextPageToken: String? = null,
    val hasMore: Boolean = false,
    val loadingDetail: Boolean = false,
    val detailError: String? = null,
    val activeThread: MailThread? = null,
    val activeMessage: MailMessage? = null,
    val actionBusy: Boolean = false,
    val notice: String? = null,
) {
    val activeAccount: MailAccount?
        get() = accounts.firstOrNull { it.id == activeAccountId }

    val detailMessages: List<MailMessage>
        get() = activeThread?.messages?.takeIf { it.isNotEmpty() } ?: listOfNotNull(activeMessage)

    val detailSubject: String
        get() = activeThread?.subject?.takeIf { it.isNotBlank() }
            ?: activeMessage?.subject.orEmpty()
}

/**
 * Owns server calls and race-safe state for the native mobile Mail screen.
 * Scoped to one MailScreen visit; cancelled automatically when its composition scope leaves.
 */
internal class MailController(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
    private val pluginId: String?,
    private val preferences: AppPreferences? = null,
) {
    private val cacheScope = MailCache.scopeKey(api.baseUrl, api.targetServerId, pluginId)
    private val _state = MutableStateFlow(hydrateInitialState())
    val state: StateFlow<MailUiState> = _state.asStateFlow()

    private var stateJob: Job? = null
    private var metaJob: Job? = null
    private var listJob: Job? = null
    private var detailJob: Job? = null
    private var stateGen = 0
    private var metaGen = 0
    private var listGen = 0
    private var detailGen = 0

    // A disabled or removed provider has no accounts here. Only the combined mailbox can show all providers.
    private fun scopedAccounts(providers: List<MailProviderInfo>, accounts: List<MailAccount>): List<MailAccount> {
        if (pluginId == null) return accounts
        val ids = providers.filter { it.pluginId == pluginId }.mapTo(mutableSetOf()) { it.id }
        return accounts.filter { it.providerId in ids }
    }

    private fun hydrateInitialState(): MailUiState {
        val prefs = preferences ?: return MailUiState()
        val snap = MailCache.loadSnapshot(prefs, cacheScope) ?: return MailUiState()
        val accounts = scopedAccounts(snap.providers, snap.accounts)
        if (accounts.isEmpty()) return MailUiState()
        val account = accounts.firstOrNull { it.id == snap.activeAccountId }
            ?: accounts.firstOrNull { it.status == "ready" }
            ?: accounts.firstOrNull()
        val folders = account?.id?.let { snap.foldersByAccount[it] }.orEmpty()
        val labels = account?.id?.let { snap.labelsByAccount[it] }.orEmpty()
        val defaultFolderId = folders.firstOrNull { it.system == "inbox" }?.id
            ?: folders.firstOrNull { it.category == "important" }?.id
            ?: folders.firstOrNull()?.id
            ?: "inbox"
        val listKey = account?.id?.let {
            MailCache.listKey(it, MailBucket.FOLDER, defaultFolderId, null, unreadOnly = false, query = "")
        }
        val cachedList = listKey?.let { snap.lists[it] }
        return MailUiState(
            loadingState = false,
            providers = snap.providers,
            accounts = accounts,
            activeAccountId = account?.id,
            folders = folders,
            labels = labels,
            bucket = MailBucket.FOLDER,
            activeFolderId = defaultFolderId,
            messages = cachedList?.messages.orEmpty(),
            drafts = cachedList?.drafts.orEmpty(),
            nextPageToken = cachedList?.nextPageToken,
            hasMore = cachedList?.hasMore ?: false,
        )
    }

    private fun currentListKey(snap: MailUiState = _state.value): String? {
        val accountId = snap.activeAccountId ?: return null
        return MailCache.listKey(accountId, snap.bucket, snap.activeFolderId, snap.activeLabelId, snap.unreadOnly, snap.appliedQuery)
    }

    private fun applyCachedList(snap: MailUiState): Boolean {
        val prefs = preferences ?: return false
        val key = currentListKey(snap) ?: return false
        val cached = MailCache.loadSnapshot(prefs, cacheScope)?.lists?.get(key) ?: return false
        _state.update {
            it.copy(
                messages = cached.messages,
                drafts = cached.drafts,
                nextPageToken = cached.nextPageToken,
                hasMore = cached.hasMore,
                listError = null,
            )
        }
        return true
    }

    private fun persistListMutation(accountId: String, listKey: String?, transform: (List<MailMessageSummary>) -> List<MailMessageSummary>) {
        val prefs = preferences ?: return
        if (listKey == null) return
        MailCache.saveSnapshot(prefs, cacheScope) { prev ->
            val current = prev.lists[listKey] ?: return@saveSnapshot prev
            prev.copy(lists = prev.lists + (listKey to current.copy(messages = transform(current.messages))))
        }
    }

    fun consumeNotice() {
        _state.update { it.copy(notice = null) }
    }

    fun loadInitial() {
        val cachedAccount = _state.value.activeAccount
        if (cachedAccount != null && cachedAccount.status == "ready") {
            val hasRows = _state.value.messages.isNotEmpty() || _state.value.drafts.isNotEmpty()
            // Do not block the first paint on mailState() or folder metadata: revalidate in parallel.
            loadAccountMeta(cachedAccount.id, resetBucket = false)
            loadList(append = false, silent = hasRows)
        } else {
            _state.update { it.copy(loadingState = true, stateError = null) }
        }
        stateJob?.cancel()
        val gen = ++stateGen
        stateJob = scope.launch {
            try {
                val res = api.mailState()
                if (gen != stateGen) return@launch
                val scopedAccounts = scopedAccounts(res.providers, res.accounts)
                val previousId = _state.value.activeAccountId
                val nextAccount = scopedAccounts.firstOrNull { it.id == previousId }
                    ?: scopedAccounts.firstOrNull { it.status == "ready" }
                    ?: scopedAccounts.firstOrNull()
                val accountChanged = previousId != nextAccount?.id || _state.value.activeAccount?.status != nextAccount?.status
                if (accountChanged) {
                    metaJob?.cancel()
                    listJob?.cancel()
                    detailJob?.cancel()
                }
                _state.update {
                    val base = if (accountChanged) MailUiState() else it
                    base.copy(
                        loadingState = false,
                        stateError = null,
                        providers = res.providers,
                        accounts = scopedAccounts,
                        activeAccountId = nextAccount?.id,
                    )
                }
                preferences?.let { prefs ->
                    if (scopedAccounts.isEmpty()) MailCache.clearScope(prefs, cacheScope)
                    else MailCache.saveSnapshot(prefs, cacheScope) { prev ->
                        prev.copy(
                            providers = res.providers,
                            accounts = scopedAccounts,
                            activeAccountId = nextAccount?.id,
                        )
                    }
                }
                if (accountChanged && nextAccount?.status == "ready") {
                    hydrateAccountMeta(nextAccount.id)
                    loadAccountMeta(nextAccount.id, resetBucket = true)
                    val hadCached = applyCachedList(_state.value)
                    loadList(append = false, silent = hadCached)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: RiffetUnauthenticatedException) {
                if (gen != stateGen) return@launch
                preferences?.let { MailCache.clearScope(it, cacheScope) }
                _state.update { it.copy(loadingState = false, stateError = e.message.orEmpty()) }
            } catch (e: Throwable) {
                if (gen != stateGen) return@launch
                if (_state.value.accounts.isEmpty()) {
                    _state.update { it.copy(loadingState = false, stateError = e.message.orEmpty()) }
                } else {
                    _state.update { it.copy(loadingState = false) }
                }
            }
        }
    }

    private fun hydrateAccountMeta(accountId: String) {
        val prefs = preferences ?: return
        val snap = MailCache.loadSnapshot(prefs, cacheScope) ?: return
        val folders = snap.foldersByAccount[accountId].orEmpty()
        val labels = snap.labelsByAccount[accountId].orEmpty()
        val defaultFolderId = folders.firstOrNull { it.system == "inbox" }?.id
            ?: folders.firstOrNull { it.category == "important" }?.id
            ?: folders.firstOrNull()?.id
            ?: "inbox"
        _state.update {
            it.copy(
                folders = folders,
                labels = labels,
                bucket = MailBucket.FOLDER,
                activeFolderId = defaultFolderId,
                activeLabelId = null,
            )
        }
    }

    fun selectAccount(accountId: String) {
        if (_state.value.activeAccountId == accountId) return
        val account = _state.value.accounts.firstOrNull { it.id == accountId } ?: return
        _state.update {
            it.copy(
                activeAccountId = accountId,
                folders = emptyList(),
                labels = emptyList(),
                messages = emptyList(),
                drafts = emptyList(),
                nextPageToken = null,
                hasMore = false,
                listError = null,
                activeThread = null,
                activeMessage = null,
            )
        }
        preferences?.let { prefs ->
            MailCache.saveSnapshot(prefs, cacheScope) { it.copy(activeAccountId = accountId) }
        }
        if (account.status == "ready") {
            hydrateAccountMeta(accountId)
            loadAccountMeta(accountId, resetBucket = true)
            val hadCached = applyCachedList(_state.value)
            loadList(append = false, silent = hadCached)
        }
    }

    fun refresh() {
        val account = _state.value.activeAccount
        if (account == null || account.status != "ready") {
            loadInitial()
            return
        }
        val hasRows = _state.value.messages.isNotEmpty() || _state.value.drafts.isNotEmpty()
        loadList(append = false, silent = hasRows)
    }

    private fun loadAccountMeta(accountId: String, resetBucket: Boolean) {
        metaJob?.cancel()
        val gen = ++metaGen
        metaJob = scope.launch {
            val folders = try {
                api.mailFolders(accountId).folders
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                emptyList()
            }
            val labels = try {
                api.mailLabels(accountId).labels
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                emptyList()
            }
            if (gen != metaGen) return@launch
            if (folders.isEmpty() && labels.isEmpty()) return@launch
            val current = _state.value
            val effectiveFolders = folders.ifEmpty { current.folders }
            val effectiveLabels = labels.ifEmpty { current.labels }
            val defaultFolderId = effectiveFolders.firstOrNull { it.system == "inbox" }?.id
                ?: effectiveFolders.firstOrNull { it.category == "important" }?.id
                ?: effectiveFolders.firstOrNull()?.id
                ?: "inbox"
            val nextFolderId = if (!resetBucket && current.activeFolderId != null && effectiveFolders.any { it.id == current.activeFolderId }) {
                current.activeFolderId
            } else {
                defaultFolderId
            }
            val folderChanged = current.bucket == MailBucket.FOLDER && nextFolderId != current.activeFolderId
            _state.update {
                it.copy(
                    folders = effectiveFolders,
                    labels = effectiveLabels,
                    bucket = if (resetBucket) MailBucket.FOLDER else it.bucket,
                    activeFolderId = nextFolderId,
                    activeLabelId = if (resetBucket) null else it.activeLabelId,
                )
            }
            preferences?.let { prefs ->
                MailCache.saveSnapshot(prefs, cacheScope) { prev ->
                    prev.copy(
                        foldersByAccount = prev.foldersByAccount + (accountId to effectiveFolders),
                        labelsByAccount = prev.labelsByAccount + (accountId to effectiveLabels),
                    )
                }
            }
            if (folderChanged) {
                val hadCached = applyCachedList(_state.value)
                loadList(append = false, silent = hadCached)
            }
        }
    }

    fun selectFolder(folderId: String) {
        _state.update {
            it.copy(
                bucket = MailBucket.FOLDER,
                activeFolderId = folderId,
                activeLabelId = null,
            )
        }
        val hadCached = applyCachedList(_state.value)
        loadList(append = false, silent = hadCached)
    }

    fun selectLabel(labelId: String) {
        _state.update {
            it.copy(
                bucket = MailBucket.LABEL,
                activeLabelId = labelId,
            )
        }
        val hadCached = applyCachedList(_state.value)
        loadList(append = false, silent = hadCached)
    }

    fun selectFlagged() {
        _state.update {
            it.copy(
                bucket = MailBucket.FLAGGED,
                activeLabelId = null,
            )
        }
        val hadCached = applyCachedList(_state.value)
        loadList(append = false, silent = hadCached)
    }

    fun selectDrafts() {
        _state.update {
            it.copy(
                bucket = MailBucket.DRAFTS,
                activeLabelId = null,
            )
        }
        val hadCached = applyCachedList(_state.value)
        loadList(append = false, silent = hadCached)
    }

    fun toggleUnreadOnly() {
        _state.update { it.copy(unreadOnly = !it.unreadOnly) }
        if (_state.value.bucket != MailBucket.DRAFTS) {
            val hadCached = applyCachedList(_state.value)
            loadList(append = false, silent = hadCached)
        }
    }

    fun updateSearchQuery(query: String) {
        _state.update { it.copy(searchQuery = query) }
        if (query.isEmpty() && _state.value.appliedQuery.isNotEmpty()) {
            _state.update { it.copy(appliedQuery = "") }
            val hadCached = applyCachedList(_state.value)
            loadList(append = false, silent = hadCached)
        }
    }

    fun submitSearch() {
        val next = _state.value.searchQuery.trim()
        _state.update { it.copy(appliedQuery = next) }
        if (_state.value.bucket == MailBucket.DRAFTS) {
            _state.update { it.copy(bucket = MailBucket.FOLDER) }
        }
        val hadCached = applyCachedList(_state.value)
        loadList(append = false, silent = hadCached)
    }

    fun loadMore() {
        val snap = _state.value
        if (snap.loadingList || snap.loadingMore || !snap.hasMore || snap.nextPageToken.isNullOrBlank()) return
        loadList(append = true, silent = false)
    }

    private fun loadList(append: Boolean, silent: Boolean = false) {
        val snap = _state.value
        val accountId = snap.activeAccountId ?: return
        if (snap.activeAccount?.status != "ready") return
        val targetKey = currentListKey(snap) ?: return
        listJob?.cancel()
        val gen = ++listGen
        val pageToken = if (append) snap.nextPageToken else null
        _state.update {
            when {
                append -> it.copy(loadingMore = true, listError = null)
                silent -> it.copy(refreshingList = true, loadingMore = false, listError = null)
                else -> it.copy(loadingList = true, refreshingList = false, loadingMore = false, listError = null)
            }
        }
        listJob = scope.launch {
            try {
                if (snap.bucket == MailBucket.DRAFTS) {
                    val res = api.mailDrafts(accountId, limit = 30, pageToken = pageToken)
                    if (gen != listGen || currentListKey() != targetKey) return@launch
                    _state.update {
                        it.copy(
                            loadingList = false,
                            refreshingList = false,
                            loadingMore = false,
                            drafts = if (append) it.drafts + res.drafts.filter { d -> it.drafts.none { old -> old.id == d.id } } else res.drafts,
                            nextPageToken = res.nextPageToken,
                            hasMore = res.hasMore,
                        )
                    }
                    if (!append) {
                        preferences?.let { prefs ->
                            MailCache.saveSnapshot(prefs, cacheScope) { prev ->
                                prev.copy(
                                    lists = prev.lists + (targetKey to MailCachedList(
                                        drafts = res.drafts,
                                        nextPageToken = res.nextPageToken,
                                        hasMore = res.hasMore,
                                        updatedAt = platformNowMillis(),
                                    )),
                                )
                            }
                        }
                    }
                } else {
                    val query = MailListQuery(
                        folderId = if (snap.bucket == MailBucket.FOLDER) snap.activeFolderId else null,
                        labelId = if (snap.bucket == MailBucket.LABEL) snap.activeLabelId else null,
                        query = snap.appliedQuery.takeIf { it.isNotEmpty() },
                        unreadOnly = snap.unreadOnly,
                        flaggedOnly = snap.bucket == MailBucket.FLAGGED,
                        limit = 30,
                        pageToken = pageToken,
                    )
                    val res = api.mailMessages(accountId, query)
                    if (gen != listGen || currentListKey() != targetKey) return@launch
                    _state.update {
                        val nextMessages = when {
                            append -> it.messages + res.messages.filter { m -> it.messages.none { old -> old.id == m.id } }
                            silent -> MailCache.mergeIncrementalMessages(it.messages, res.messages, res.hasMore)
                            else -> res.messages
                        }
                        it.copy(
                            loadingList = false,
                            refreshingList = false,
                            loadingMore = false,
                            messages = nextMessages,
                            nextPageToken = if (silent && !append && res.hasMore && it.nextPageToken != null) it.nextPageToken else res.nextPageToken,
                            hasMore = res.hasMore,
                        )
                    }
                    if (!append) {
                        preferences?.let { prefs ->
                            MailCache.saveSnapshot(prefs, cacheScope) { prev ->
                                prev.copy(
                                    lists = prev.lists + (targetKey to MailCachedList(
                                        messages = res.messages,
                                        nextPageToken = res.nextPageToken,
                                        hasMore = res.hasMore,
                                        updatedAt = platformNowMillis(),
                                    )),
                                )
                            }
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                if (gen != listGen) return@launch
                _state.update { it.copy(loadingList = false, refreshingList = false, loadingMore = false, listError = e.message.orEmpty()) }
            }
        }
    }

    fun openDetail(summary: MailMessageSummary) {
        val accountId = _state.value.activeAccountId ?: return
        detailJob?.cancel()
        val gen = ++detailGen
        val threadId = summary.threadId?.takeIf { it.isNotBlank() }
        val key = MailCache.detailKey(cacheScope, accountId, threadId, summary.id)
        val cached = MailCache.getDetail(key)
        if (cached != null) {
            _state.update {
                it.copy(
                    loadingDetail = false,
                    detailError = null,
                    activeThread = cached.thread,
                    activeMessage = cached.message,
                )
            }
        } else {
            _state.update {
                it.copy(
                    loadingDetail = true,
                    detailError = null,
                    activeThread = null,
                    activeMessage = null,
                )
            }
        }
        detailJob = scope.launch {
            try {
                if (threadId != null) {
                    val thread = api.mailThread(accountId, threadId, html = true)
                    if (gen != detailGen) return@launch
                    val latest = thread.messages.lastOrNull()
                    _state.update { it.copy(loadingDetail = false, activeThread = thread, activeMessage = latest) }
                    if (latest != null) MailCache.putDetail(key, thread, latest)
                } else {
                    val message = api.mailMessage(accountId, summary.id, html = true)
                    if (gen != detailGen) return@launch
                    _state.update { it.copy(loadingDetail = false, activeMessage = message) }
                    MailCache.putDetail(key, null, message)
                }
                if (summary.unread) {
                    markReadSilently(accountId, summary.id)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                if (gen != detailGen) return@launch
                if (cached == null) {
                    _state.update { it.copy(loadingDetail = false, detailError = e.message.orEmpty()) }
                }
            }
        }
    }

    private fun markReadSilently(accountId: String, messageId: String) {
        scope.launch {
            try {
                api.modifyMailMessages(accountId, MailModifyInput(messageIds = listOf(messageId), removeLabels = listOf("unread")))
                _state.update { s ->
                    s.copy(
                        messages = s.messages.map { if (it.id == messageId) it.copy(unread = false) else it },
                        activeMessage = s.activeMessage?.let { if (it.id == messageId) it.copy(unread = false) else it },
                        activeThread = s.activeThread?.let { t ->
                            t.copy(messages = t.messages.map { if (it.id == messageId) it.copy(unread = false) else it })
                        },
                    )
                }
                MailCache.updateDetailMessage(messageId) { it.copy(unread = false) }
                persistListMutation(accountId, currentListKey()) { list -> list.map { if (it.id == messageId) it.copy(unread = false) else it } }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                // Keep reading view open; user can retry via refresh.
            }
        }
    }

    fun toggleFlag(messageId: String, currentlyFlagged: Boolean) {
        val accountId = _state.value.activeAccountId ?: return
        val next = !currentlyFlagged
        scope.launch {
            try {
                api.modifyMailMessages(
                    accountId,
                    MailModifyInput(
                        messageIds = listOf(messageId),
                        addLabels = if (next) listOf("flagged") else null,
                        removeLabels = if (next) null else listOf("flagged"),
                    ),
                )
                _state.update { s ->
                    s.copy(
                        messages = s.messages.map { if (it.id == messageId) it.copy(flagged = next) else it },
                        activeMessage = s.activeMessage?.let { if (it.id == messageId) it.copy(flagged = next) else it },
                        activeThread = s.activeThread?.let { t ->
                            t.copy(messages = t.messages.map { if (it.id == messageId) it.copy(flagged = next) else it })
                        },
                    )
                }
                MailCache.updateDetailMessage(messageId) { it.copy(flagged = next) }
                persistListMutation(accountId, currentListKey()) { list -> list.map { if (it.id == messageId) it.copy(flagged = next) else it } }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _state.update { it.copy(notice = e.message.orEmpty()) }
            }
        }
    }

    fun archiveMessages(messageIds: List<String>, onDone: () -> Unit = {}) {
        val accountId = _state.value.activeAccountId ?: return
        if (messageIds.isEmpty()) return
        _state.update { it.copy(actionBusy = true) }
        scope.launch {
            try {
                api.modifyMailMessages(accountId, MailModifyInput(messageIds = messageIds, moveToFolder = "archive"))
                _state.update { s ->
                    s.copy(
                        actionBusy = false,
                        messages = s.messages.filterNot { it.id in messageIds },
                    )
                }
                persistListMutation(accountId, currentListKey()) { list -> list.filterNot { it.id in messageIds } }
                onDone()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _state.update { it.copy(actionBusy = false, notice = e.message.orEmpty()) }
            }
        }
    }

    fun trashMessages(messageIds: List<String>, onDone: () -> Unit = {}) {
        val accountId = _state.value.activeAccountId ?: return
        if (messageIds.isEmpty()) return
        _state.update { it.copy(actionBusy = true) }
        scope.launch {
            try {
                api.trashMailMessages(accountId, messageIds, confirmed = true)
                _state.update { s ->
                    s.copy(
                        actionBusy = false,
                        messages = s.messages.filterNot { it.id in messageIds },
                    )
                }
                persistListMutation(accountId, currentListKey()) { list -> list.filterNot { it.id in messageIds } }
                onDone()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _state.update { it.copy(actionBusy = false, notice = e.message.orEmpty()) }
            }
        }
    }

    fun respondReceipt(messageId: String, action: String) {
        val accountId = _state.value.activeAccountId ?: return
        _state.update { it.copy(actionBusy = true) }
        scope.launch {
            try {
                api.respondMailReceipt(accountId, messageId, action, confirmed = true)
                _state.update { s ->
                    s.copy(
                        actionBusy = false,
                        activeMessage = s.activeMessage?.let { if (it.id == messageId) it.copy(readReceiptRequested = false) else it },
                        activeThread = s.activeThread?.let { t ->
                            t.copy(messages = t.messages.map { if (it.id == messageId) it.copy(readReceiptRequested = false) else it })
                        },
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _state.update { it.copy(actionBusy = false, notice = e.message.orEmpty()) }
            }
        }
    }

    fun saveDraft(input: MailDraftInput, existingDraftId: String?, onSaved: (MailDraft) -> Unit, onError: (String) -> Unit) {
        val accountId = _state.value.activeAccountId ?: return
        _state.update { it.copy(actionBusy = true) }
        scope.launch {
            try {
                val draft = if (existingDraftId != null) {
                    api.updateMailDraft(accountId, existingDraftId, input)
                } else {
                    api.createMailDraft(accountId, input)
                }
                _state.update { it.copy(actionBusy = false) }
                if (_state.value.bucket == MailBucket.DRAFTS) loadList(append = false)
                onSaved(draft)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _state.update { it.copy(actionBusy = false) }
                onError(e.message.orEmpty())
            }
        }
    }

    fun deleteDraft(draftId: String, onDone: () -> Unit = {}) {
        val accountId = _state.value.activeAccountId ?: return
        _state.update { it.copy(actionBusy = true) }
        scope.launch {
            try {
                api.deleteMailDraft(accountId, draftId)
                _state.update { s ->
                    s.copy(actionBusy = false, drafts = s.drafts.filterNot { it.id == draftId })
                }
                onDone()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _state.update { it.copy(actionBusy = false, notice = e.message.orEmpty()) }
            }
        }
    }

    fun sendCompose(input: MailDraftInput, existingDraftId: String?, onSent: () -> Unit, onError: (String) -> Unit) {
        val accountId = _state.value.activeAccountId ?: return
        _state.update { it.copy(actionBusy = true) }
        scope.launch {
            try {
                val draft = if (existingDraftId != null) {
                    api.updateMailDraft(accountId, existingDraftId, input)
                } else {
                    api.createMailDraft(accountId, input)
                }
                api.sendMailDraft(accountId, draft.id, confirmed = true)
                _state.update { s ->
                    s.copy(
                        actionBusy = false,
                        drafts = s.drafts.filterNot { it.id == draft.id },
                    )
                }
                if (_state.value.bucket == MailBucket.DRAFTS) loadList(append = false)
                onSent()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                _state.update { it.copy(actionBusy = false) }
                onError(e.message.orEmpty())
            }
        }
    }
}
