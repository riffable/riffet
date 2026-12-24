package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import riffet.cache.SyncWindow
import riffet.contracts.AgentMention
import riffet.contracts.SyncFrame
import riffet.shared.syncStream
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi
import riffet.contracts.Attachment
import riffet.contracts.NativeDeliveryState
import riffet.contracts.NativeRunConfig
import riffet.contracts.NativeRunContextReference
import riffet.contracts.NativeRunDetails
import riffet.contracts.NativeRunInput
import riffet.contracts.NativeRunStopRequest
import riffet.contracts.NativeStatusPhase
import riffet.contracts.NativeStopState
import riffet.contracts.SessionControlSnapshot
import riffet.contracts.NativeTurnTarget
import riffet.contracts.Run
import riffet.contracts.RunState
import riffet.contracts.Session
import riffet.contracts.TerminalState
import riffet.core.canRestore
import riffet.core.canRetry
import riffet.core.isCancelledRun
import riffet.core.isFailedRun
import riffet.core.isQueuedMessage
import riffet.core.isSteer
import riffet.core.isSubmitting
import riffet.core.isWithdrawn
import riffet.i18n.L10n
import riffet.i18n.localizedError
import riffet.shared.AttachmentRef
import riffet.shared.NativeQueuedSteerInput
import riffet.shared.NativeMessageInput
import riffet.shared.PromptContextReference
import riffet.shared.fileReferences
import riffet.shared.sessionReferences
import riffet.shared.UploadAttachmentRequest
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.safeErrorDiagnostic
import riffet.shared.safeErrorRef
import riffet.ui.composer.NativeSendOutbox
import riffet.ui.composer.OutboxEntry
import riffet.ui.composer.UploadableAttachment
import riffet.ui.composer.isoUtcNow
import riffet.ui.composer.newClientId
import riffet.ui.timeline.platformNowMillis
import riffet.shared.attachmentMetadata
import riffet.shared.cancelNativeRun
import riffet.shared.interruptSession
import riffet.shared.nativeInterruptAndSend
import riffet.shared.nativeSend
import riffet.shared.nativeSteer
import riffet.shared.resolveNativeRun
import riffet.shared.checkNativeRun
import riffet.shared.runByCommand
import riffet.shared.NativeRunRecovery
import riffet.shared.NativeStopRequest
import riffet.shared.runs
import riffet.shared.sendQueuedNativeRunNow
import riffet.shared.sessions
import riffet.shared.sessionCatalog
import riffet.shared.steerQueuedNativeRun
import riffet.shared.terminal
import riffet.shared.uploadAttachment

/** Only a definite pre-delivery rejection may become a new sendable draft. */
fun canRestoreUnsentSteer(run: Run): Boolean = run.isSteer() && run.canRestore()

fun canRestoreUnsentMessage(run: Run): Boolean = run.canRestore()

/**
 * The write half of [SessionStore]: uploading, sending, queueing, retrying and cancelling, all
 * through the [outbox] (see the store's "Sending, queueing and answering").
 *
 * The delivery table, the selected session, the in-flight command ids and the send state all live in
 * the store's [core] state, which the stream's `runs` frames also write. Each action captures the
 * epoch it started in and applies its results only while that conversation is still open; an answer
 * that arrives after a switch is dropped by the reducer (the outbox still keeps what is unknown).
 * [list] is the store's. A send refused because a dialog blocks the CLI asks [interactions] for it,
 * so the card can replace the terminal.
 *
 * A command id is in-flight from the moment its outbox entry is persisted until its POST answers: a
 * `runs` frame that does not list it yet is not evidence of a lost send, so it stays pending, not
 * uncertain.
 */
internal class SessionComposer(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
    private val outbox: NativeSendOutbox,
    private val core: StateStore,
    private val list: StateFlow<SessionListState>,
    private val interactions: SessionInteractions,
    private val captureTarget: (String) -> (() -> Boolean) = { { true } },
    private val defaultSteerTarget: suspend () -> NativeTurnTarget? = { null },
) {

    private fun openSessionId(): String? = core.value.sessionId

    private fun owner(id: String): String = api.targetServerId ?: api.serverOf(id).orEmpty()

    private fun matchesOwner(entry: OutboxEntry): Boolean =
        entry.targetServerId == null || entry.targetServerId == owner(entry.sessionId)

    /** A concurrent stream read may see the disk entry before the IO continuation returns. */
    private suspend fun beginSubmission(entry: OutboxEntry, current: () -> Boolean): Boolean {
        val command = entry.body.commandId
        core.setInFlight(command, true)
        var ready = false
        try {
            outbox.access { persist(entry) }
            ready = current() && matchesOwner(entry)
            // The draft has not transferred and nothing has been posted yet.
            if (!ready) outbox.access { remove(entry.sessionId, command) }
            return ready
        } finally {
            if (!ready) core.setInFlight(command, false)
        }
    }

    @OptIn(ExperimentalEncodingApi::class)
    suspend fun uploadAttachment(picked: UploadableAttachment): Attachment {
        val session = core.value.selected ?: error(L10n.uiText("composer.error.noOpenSessionUpload"))
        return uploadAttachment(picked, session.projectId)
    }

    @OptIn(ExperimentalEncodingApi::class)
    suspend fun uploadAttachment(picked: UploadableAttachment, projectId: String?): Attachment {
        val mimeType = picked.mimeType.substringBefore(';').trim().ifBlank { "application/octet-stream" }
        return api.uploadAttachment(
            projectId,
            UploadAttachmentRequest(
                name = picked.name,
                mimeType = mimeType,
                dataBase64 = Base64.encode(picked.bytes),
                width = picked.width?.toLong(),
                height = picked.height?.toLong(),
            ),
        )
    }

    suspend fun replyFor(sessionId: String, text: String) {
        val prompt = text.trim()
        if (prompt.isEmpty()) return
        if (sessionId == openSessionId() && core.value.selected?.id == sessionId) {
            if (!send(prompt, emptyList(), emptyList(), interrupt = false)) error(core.value.send.error ?: core.value.send.notice ?: L10n.uiText("composer.error.sendIncomplete"))
            return
        }
        val current = captureTarget(sessionId)
        val session = list.value.sessions.firstOrNull { it.id == sessionId }
            ?: api.sessions().firstOrNull { it.id == sessionId }
            ?: error(L10n.uiText("composer.error.sessionMissing"))
        val body = NativeMessageInput(
            commandId = newClientId(),
            text = prompt,
            expectedConfigRevision = session.configRevision ?: 0,
        )
        check(current()) { L10n.uiText("composer.error.sessionMissing") }
        val entry = OutboxEntry(sessionId, body, isoUtcNow(), targetServerId = owner(sessionId))
        check(beginSubmission(entry, current)) { L10n.uiText("composer.error.sessionMissing") }
        try {
            api.nativeSend(sessionId, body)
            outbox.access { remove(sessionId, body.commandId) }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            if (!isUncertain(error)) outbox.access { remove(sessionId, body.commandId) }
            throw error
        } finally {
            core.setInFlight(body.commandId, false)
        }
    }

    suspend fun send(
        text: String,
        attachments: List<Attachment>,
        context: List<PromptContextReference>,
        interrupt: Boolean,
        onStored: (() -> Unit)? = null,
    ): Boolean {
        val sessionId = core.value.selected?.id ?: return false
        return submit(text, attachments, context, interrupt, null, expectedSessionId = sessionId, selectDefaultTarget = !interrupt, onStored = onStored)
    }

    /**
     * [send], or [enqueue] with [enqueue] set, carrying the Agents and team members the message `@`-mentions: a queued
     * or interrupting message calls them as a plain one does, as on the web.
     */
    suspend fun sendMentioning(
        text: String,
        attachments: List<Attachment>,
        context: List<PromptContextReference>,
        agents: List<AgentMention>,
        interrupt: Boolean = false,
        enqueue: Boolean = false,
        onStored: (() -> Unit)? = null,
    ): Boolean {
        val sessionId = core.value.selected?.id ?: return false
        if (enqueue) return submit(text, attachments, context, false, null, expectedSessionId = sessionId, onStored = onStored, agents = agents)
        return submit(text, attachments, context, interrupt, null, expectedSessionId = sessionId, selectDefaultTarget = !interrupt, onStored = onStored, agents = agents)
    }

    suspend fun enqueue(text: String, attachments: List<Attachment>, context: List<PromptContextReference>, onStored: (() -> Unit)? = null): Boolean =
        submit(text, attachments, context, false, null, expectedSessionId = core.value.selected?.id, onStored = onStored)

    suspend fun steer(text: String, attachments: List<Attachment>, context: List<PromptContextReference>, target: NativeTurnTarget): Boolean =
        submit(text, attachments, context, false, target)

    suspend fun steerQueued(run: Run, target: NativeTurnTarget): Boolean {
        val current = core.value.runs.firstOrNull { it.id == run.id } ?: return false
        if (!inQueue(current, core.value.control)) return false
        if (current.sessionId != openSessionId()) return false
        return submit(current.native?.input?.text ?: current.prompt, emptyList(), emptyList(), false, target, current, expectedSessionId = current.sessionId)
    }

    private suspend fun submit(
        text: String,
        attachments: List<Attachment>,
        context: List<PromptContextReference>,
        interrupt: Boolean,
        requestedTarget: NativeTurnTarget?,
        sourceRun: Run? = null,
        expectedSessionId: String? = null,
        selectDefaultTarget: Boolean = false,
        onStored: (() -> Unit)? = null,
        agents: List<AgentMention>? = null,
    ): Boolean = scope.async {
        val opened = core.value
        val session = opened.selected ?: return@async false
        val epoch = opened.epoch
        if (opened.sessionId != session.id || (expectedSessionId != null && expectedSessionId != session.id)) return@async false
        val current = captureTarget(session.id)
        val prompt = text.trim()
        if (prompt.isEmpty()) return@async false
        if (opened.send.sending || opened.stopInProgress) return@async false
        if (hasUnknownSubmission()) {
            core.updateSend(epoch) { it.copy(notice = L10n.uiText("composer.error.unknownResult")) }
            return@async false
        }

        // One transition claims the composer: a second submit sees `sending` and is refused.
        val claimed = core.tryUpdate { state ->
            if (state.epoch != epoch || state.send.sending || state.stopInProgress) null
            else state.copy(send = state.send.copy(sending = !interrupt, interrupting = interrupt, error = null, notice = null))
        }
        if (!claimed) return@async false
        try {
            if (sourceRun != null && outbox.access { entries(session.id).any { it.sourceRunId == sourceRun.id && it.failure == null } }) return@async false
            if (core.value.epoch != epoch || !current()) return@async false
            val target = if (selectDefaultTarget) defaultSteerTarget() else requestedTarget
            if (interrupt) requireTargetedStop(session.id)
            if (core.value.epoch != epoch) return@async false
            val body = NativeMessageInput(
                commandId = newClientId(),
                text = prompt,
                attachments = sourceRun?.native?.input?.attachmentIds?.map { AttachmentRef(it) } ?: attachments.takeIf { it.isNotEmpty() }?.map { AttachmentRef(it.id) },
                context = sourceRun?.native?.input?.context?.map { PromptContextReference(it.path, it.line) } ?: context.fileReferences(),
                references = sourceRun?.native?.input?.references ?: context.sessionReferences(),
                agents = sourceRun?.native?.input?.agents ?: agents?.takeIf { it.isNotEmpty() },
                expectedConfigRevision = if (target == null) session.configRevision ?: 0 else null,
                stop = if (interrupt) stopTarget(opened) ?: error(L10n.uiText("composer.error.stopTargetMissing")) else null,
            )
            if (core.value.epoch != epoch || !current()) return@async false
            val entry = OutboxEntry(sessionId = session.id, body = body, createdAt = isoUtcNow(), interrupt = interrupt, steerTarget = target, sourceRunId = sourceRun?.id, version = if (target != null) 2 else 1, targetServerId = owner(session.id))
            // Persist before the POST. This is the whole point of the outbox.
            if (!beginSubmission(entry) { core.value.epoch == epoch && current() }) return@async false
            if (sourceRun != null) core.reduce(epoch) {
                it.copy(steerSources = it.steerSources + sourceRun.id, send = it.send.copy(pendingRunIds = it.send.pendingRunIds + sourceRun.id))
            }

            core.reduce(epoch) { it.upsertRun(optimisticRun(session, entry, uncertain = false)) }
            val started = platformNowMillis()
            log("send command=${shortId(body.commandId)} interrupt=$interrupt chars=${prompt.length}")
            try {
                onStored?.invoke()
                val accepted = deliver(session.id, entry, current)
                outbox.access { remove(session.id, body.commandId) }
                val held = core.value.runs.firstOrNull { it.id == accepted.id }
                log("send accepted in ${platformNowMillis() - started}ms ${describeRun(accepted)} (held ${held?.let(::describeRun) ?: "none"})")
                core.reduce(epoch) { it.settleQueuedSource(entry.sourceRunId).upsertRun(accepted) }
                if (target != null && accepted.isFailedRun()) {
                    val rejected = canRestoreUnsentSteer(accepted)
                    if (onStored == null) core.updateSend(epoch) { it.copy(error = accepted.localizedError() ?: if (rejected) L10n.uiText("composer.error.steerNotSentKept") else L10n.uiText("composer.error.steerDeliveredTurnFailed")) }
                    !rejected
                } else true
            } catch (cancellation: CancellationException) {
                // The caller went away but the request may already have been accepted. Keep the entry so
                // the unknown result is reconciled later rather than re-sent as a new command.
                log("send cancelled after ${platformNowMillis() - started}ms")
                throw cancellation
            } catch (error: Throwable) {
                log("send failed after ${platformNowMillis() - started}ms ${error::class.simpleName}: ${safeErrorDiagnostic(error.message.orEmpty())}")
                val uncertain = isUncertain(error)
                val settled = if (uncertain) reconcileAcceptedEntry(epoch, entry, sourceTransferred = onStored != null) else null
                if (settled != null) {
                    settled
                } else if (uncertain) {
                    core.reduce(epoch) { it.upsertRun(optimisticRun(session, entry, uncertain = true)) }
                    // The durable Outbox now owns this content, including an unknown HTTP result.
                    true
                } else {
                    if (target != null || onStored != null) {
                        val rejected = entry.rejected(error, L10n.uiText("composer.error.sendIncomplete"))
                        outbox.access { persist(rejected) }
                        core.reduce(epoch) { it.upsertRun(optimisticRun(session, rejected, uncertain = false)) }
                    } else outbox.access { remove(session.id, body.commandId) }
                    if (core.value.epoch == epoch) {
                        if (target == null && onStored == null) core.reduce(epoch) { it.removeCommand(body.commandId) }
                        // A dialog is blocking the CLI; surface it so the card can replace the terminal.
                        if ((error as? RiffetHttpException)?.code == "CLI_INTERACTION_REQUIRED") {
                            runCatching { interactions.syncInteraction() }
                        }
                        if (onStored == null) core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.sendToTerminal"))) }
                    }
                    false
                }
            } finally {
                // Answered, refused or unknown: from here a `runs` frame decides what it was.
                core.setInFlight(body.commandId, false)
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.sendIncomplete"))) }
            false
        } finally {
            core.updateSend(epoch) { it.copy(sending = false, interrupting = it.interrupting && !interrupt) }
            if (sourceRun != null) refreshSteerSources(epoch, session.id)
        }
    }.await()

    suspend fun sendQueuedNow(run: Run): Boolean = scope.async {
        val opened = core.value
        val session = opened.selected ?: return@async false
        val epoch = opened.epoch
        if (opened.sessionId != session.id) return@async false
        val binding = captureTarget(session.id)
        val current = opened.runs.firstOrNull { it.id == run.id } ?: return@async false
        if (!inQueue(current, opened.control) || run.id in opened.steerSources) return@async false
        if (core.value.send.sending || core.value.stopInProgress) return@async false
        if (hasUnknownSubmission()) return@async false
        markRunPending(epoch, run.id, true)
        core.updateSend(epoch) { it.copy(interrupting = true, error = null, notice = null) }
        var stop: NativeStopRequest? = null
        try {
            val previous = outbox.access { queuedStopEntry(session.id, run.id) }
            if (!binding() || core.value.epoch != epoch || previous != null && !matchesOwner(previous)) return@async false
            stop = previous?.body?.stop ?: stopTarget(opened)
            requireNotNull(stop) { L10n.uiText("composer.error.stopTargetMissing") }
            requireTargetedStop(session.id)
            if (core.value.epoch != epoch) return@async false
            if (!binding()) return@async false
            val serverId = owner(session.id)
            outbox.access { persistQueuedStop(session.id, run.id, stop, serverId) }
            if (!binding() || core.value.epoch != epoch) return@async false
            val updated = api.sendQueuedNativeRunNow(session.id, run.id, stop)
            outbox.access { removeStop(session.id, stop) }
            core.reduce(epoch) { it.upsertRun(updated) }
            true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            if (isUncertain(error)) {
                // The accepted run is the source of truth; re-read it instead of guessing.
                refreshRunsNow(session.id)
                core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.sendNowUnconfirmed")) }
            } else {
                if (stop != null) outbox.access { removeStop(session.id, stop) }
                core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.sendNowFailed"))) }
            }
            false
        } finally {
            markRunPending(epoch, run.id, false)
            core.updateSend(epoch) { it.copy(interrupting = false) }
        }
    }.await()

    suspend fun interruptFor(sessionId: String): Boolean {
        if (core.value.sessionId == sessionId) return interrupt(sessionId)
        val hello = withTimeout(10_000) { readStopSnapshot(sessionId) }
        val isolated = StateStore()
        isolated.update { it.copy(sessionId = sessionId, selected = hello.session, status = hello.status) }
        return SessionComposer(api, scope, outbox, isolated, list, SessionInteractions(api, isolated), captureTarget).interrupt()
    }

    suspend fun interrupt(expectedSessionId: String? = core.value.sessionId): Boolean = scope.async(start = CoroutineStart.UNDISPATCHED) {
        val opened = core.value
        val session = opened.selected ?: return@async false
        val epoch = opened.epoch
        if (session.id != expectedSessionId || opened.sessionId != session.id || opened.stopInProgress) return@async false

        val streamed = opened.control?.stops != null
        if (!streamed) return@async interruptLegacy(opened, session)
        if (opened.connection !is RiffetConnectionState.Live) {
            core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.stop")) }
            return@async false
        }
        val binding = captureTarget(session.id)
        val previous = try {
            outbox.access { pendingInterrupt(session.id) }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.stop"))) }
            return@async false
        }
        if (core.value.epoch != epoch || !binding() || previous != null && !matchesOwner(previous)) return@async false
        val starting = opened.startingStopRun()
        val active = opened.control?.activeTurn
        if (previous == null && starting == null && active?.canStop != true && (opened.status?.activity?.background ?: 0) == 0) {
            if (opened.isWorking()) core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.stopTargetMissing")) }
            return@async false
        }
        val id = previous?.body?.commandId ?: newClientId()
        if (!claimStreamStop(opened, id)) return@async false
        try {
            val entry = if (previous?.version == 5) previous else {
                val stop = previous?.body?.stop ?: if (starting == null) stopTarget(opened, id, useControl = true) else null
                if (core.value.epoch != epoch || !binding()) {
                    finishStop(session.id, id, stopUnconfirmed(), forget = false)
                    return@async false
                }
                val serverId = owner(session.id)
                if (stop != null) outbox.access { persistStop(session.id, stop, streamed = true, target = serverId) }
                else if (starting != null) outbox.access { persistStop(session.id, NativeRunStopRequest(id, starting.commandId), serverId) }
                else error(L10n.uiText("composer.error.stopTargetMissing"))
            }
            return@async postStreamStop(entry, checkOnLoss = true, binding = binding)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            finishStop(session.id, id, errorText(error, L10n.uiText("composer.error.stop")))
            false
        } finally {
            core.setInFlight(id, false)
        }
    }.await()

    private suspend fun interruptLegacy(opened: StoreState, session: Session): Boolean {
        val epoch = opened.epoch
        val claimed = core.tryUpdate { state ->
            if (state.epoch != epoch || state.send.sending || state.stopInProgress) null
            else state.copy(send = state.send.copy(interrupting = true, error = null, notice = null))
        }
        if (!claimed) return false
        log("interrupt ${shortId(session.id)}")
        var stop: NativeStopRequest? = null
        try {
            val binding = captureTarget(session.id)
            val previous = outbox.access { pendingInterrupt(session.id) }
            if (core.value.epoch != epoch || !binding() || previous != null && !matchesOwner(previous)) return false
            // Command-targeted requests cannot be downgraded to a stop of the current turn.
            if (previous?.runStop != null) error(stopUnconfirmed())
            stop = previous?.body?.stop ?: stopTarget(opened) ?: error(L10n.uiText("composer.error.stopTargetMissing"))
            if (core.value.epoch != epoch || !binding()) return false
            val serverId = owner(session.id)
            outbox.access { persistStop(session.id, stop, streamed = false, target = serverId) }
            if (core.value.epoch != epoch || !binding()) return false
            requireInterrupt(session.id)
            if (core.value.epoch != epoch || !binding()) return false
            val result = api.interruptSession(session.id, stop, streamed = false)
            outbox.access { removeStop(session.id, stop) }
            result.run?.let { run ->
                if (run.sessionId == session.id) core.reduce(epoch) { it.upsertRun(run) }
            }
            return true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            log("interrupt failed ${error::class.simpleName}: ${safeErrorDiagnostic(error.message.orEmpty())}")
            if (!isUncertain(error) && stop != null) outbox.access { removeStop(session.id, stop) }
            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.stop"))) }
            return false
        } finally {
            core.updateSend(epoch) { it.copy(interrupting = false) }
        }
    }

    private fun claimStreamStop(opened: StoreState, id: String): Boolean = core.tryUpdate { state ->
        if (state.epoch != opened.epoch || state.stopInProgress || id in state.inFlight) null
        else state.copy(stopRequestId = id, inFlight = state.inFlight + id,
            send = state.send.copy(error = null, notice = null))
    }

    /** A hello can recover an operation whose original HTTP request outlived the lane or process. */
    suspend fun observeStops(sessionId: String, snapshot: SessionControlSnapshot?, reconcileMissing: Boolean) {
        if (!reconcileMissing && snapshot?.stops.isNullOrEmpty()) return
        val dial = core.value.dial
        val binding = captureTarget(sessionId)
        val entry = outbox.access { pendingInterrupt(sessionId) }?.takeIf { it.version == 5 } ?: return
        if (core.value.dial != dial || !binding() || !matchesOwner(entry)) return
        val id = entry.body.commandId
        val opened = core.value
        if (opened.sessionId != sessionId) return
        val receipt = snapshot?.stops?.firstOrNull { it.requestId == id }
        if (receipt != null) {
            core.reduce(opened.epoch) { it.copy(stopRequestId = id) }
            applyStopReceipt(sessionId, receipt, snapshot)
        } else if (reconcileMissing && snapshot?.stops != null) {
            if (id in opened.inFlight) {
                core.reduce(opened.epoch) { it.copy(stopRequestId = id) }
            } else if (core.tryUpdate { state ->
                    if (state.epoch != opened.epoch || id in state.inFlight || state.send.interrupting ||
                        (state.stopRequestId != null && state.stopRequestId != id)) null
                    else state.copy(stopRequestId = id, inFlight = state.inFlight + id)
                }) {
                scope.launch {
                    try {
                        postStreamStop(entry, checkOnLoss = false, binding = binding)
                    } finally {
                        core.setInFlight(id, false)
                    }
                }
            }
        } else if (reconcileMissing) {
            core.reduce(opened.epoch) { it.copy(stopRequestId = id) }
            finishStop(sessionId, id, stopUnconfirmed(), forget = false)
        }
    }

    private suspend fun postStreamStop(entry: OutboxEntry, checkOnLoss: Boolean, binding: () -> Boolean): Boolean {
        val sessionId = entry.sessionId
        val id = entry.body.commandId
        if (outbox.access { pendingInterrupt(sessionId) }?.body?.commandId != id) return true
        if (!binding() || !matchesOwner(entry) || core.value.sessionId != sessionId) {
            finishStop(sessionId, id, stopUnconfirmed(), forget = false)
            return false
        }
        try {
            val result = entry.runStop?.let { api.interruptSession(sessionId, it) }
                ?: api.interruptSession(sessionId, requireNotNull(entry.body.stop), streamed = true)
            if (result.accepted && result.requestId == id) return true
            if (result.interrupted) {
                finishStop(sessionId, id, run = result.run)
                return true
            }
            error(stopUnconfirmed())
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            if (outbox.access { pendingInterrupt(sessionId) }?.body?.commandId != id) return true
            val uncertain = isUncertain(error) && (error as? RiffetHttpException)?.code != "NATIVE_STOP_UNCONFIRMED"
            if (uncertain && checkOnLoss && binding()) {
                var snapshot = core.value.takeIf { it.sessionId == sessionId }?.control
                var receipt = snapshot?.stops?.firstOrNull { it.requestId == id }
                if (receipt == null) {
                    snapshot = try {
                        withTimeoutOrNull(10_000) { readStopSnapshot(sessionId).control }
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                        null
                    }
                    receipt = snapshot?.stops?.firstOrNull { it.requestId == id }
                }
                if (outbox.access { pendingInterrupt(sessionId) }?.body?.commandId != id) return true
                if (receipt != null) {
                    applyStopReceipt(sessionId, receipt, snapshot)
                    return true
                }
                if (snapshot?.stops != null) return postStreamStop(entry, checkOnLoss = false, binding = binding)
            }
            finishStop(sessionId, id, if (uncertain) stopUnconfirmed() else errorText(error, L10n.uiText("composer.error.stop")), forget = !uncertain)
            return false
        }
    }

    private suspend fun readStopSnapshot(sessionId: String): SyncFrame.Hello =
        api.syncStream(sessionId, "main", SyncWindow.MAC.copy(snapshotRows = 1), null).flow()
            .first { it is SyncFrame.Hello && it.session.id == sessionId } as SyncFrame.Hello

    private suspend fun applyStopReceipt(sessionId: String, receipt: NativeStopState, snapshot: SessionControlSnapshot?) {
        val blockage = (snapshot ?: core.value.takeIf { it.sessionId == sessionId }?.control)?.blockage
        val target = blockage?.target
        val ownedByBlockage = (blockage?.operation == "stop" || blockage?.operation == "release_input") &&
            (target?.stopRequestId == receipt.requestId ||
                receipt.runId != null && target?.runId == receipt.runId ||
                receipt.turnId != null && target?.nativeTurnId == receipt.turnId)
        val message = when (receipt.state) {
            "pending" -> return
            "stopped", "input_retracted", "already_ended" -> null
            "rejected" -> L10n.uiText("composer.error.stop")
            "unconfirmed" -> if (ownedByBlockage) null else stopUnconfirmed()
            else -> stopUnconfirmed()
        }
        finishStop(sessionId, receipt.requestId, message)
    }

    private suspend fun finishStop(sessionId: String, id: String, message: String? = null, run: Run? = null, forget: Boolean = true) {
        if (forget) outbox.access { remove(sessionId, id) }
        core.update { state ->
            if (state.sessionId != sessionId || state.stopRequestId != id) state
            else {
                val settled = state.copy(stopRequestId = null, send = state.send.copy(error = message))
                if (run?.sessionId == sessionId) settled.upsertRun(run) else settled
            }
        }
    }

    private fun stopUnconfirmed(): String =
        L10n.errorText("NATIVE_STOP_UNCONFIRMED") ?: L10n.uiText("composer.error.stop")

    suspend fun cancelRun(run: Run): Boolean = scope.async {
        val opened = core.value
        val session = opened.selected ?: return@async false
        val epoch = opened.epoch
        // A send the server has not answered has no run there to cancel yet.
        if (run.sessionId != session.id || run.id in opened.steerSources || sendPhase(run) == SendPhase.SUBMITTING) return@async false
        markRunPending(epoch, run.id, true)
        log("cancel ${describeRun(run)}")
        try {
            val updated = api.cancelNativeRun(session.id, run.id)
            log("cancel answered ${describeRun(updated)}")
            outbox.access { remove(session.id, run.commandId) }
            core.reduce(epoch) { it.upsertRun(updated) }
            updated.isWithdrawn()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.cancel"))) }
            false
        } finally {
            markRunPending(epoch, run.id, false)
        }
    }.await()

    suspend fun takeBackQueued(run: Run, save: suspend (QueuedDraft) -> Unit = {}): QueuedDraft? {
        val epoch = core.value.epoch
        val binding = captureTarget(run.sessionId)
        if (openSessionId() != run.sessionId || sendPhase(run) == SendPhase.SUBMITTING) return null
        // Provider failure/cancellation is not a rejected send. Refuse before reading attachments
        // or touching a converted queue entry, even when a stale renderer still offers recovery.
        if (run.isSteer() && !canRestoreUnsentSteer(run)) return null
        // Resolve every attachment before cancelling. A partial draft would permanently lose the
        // queued message's files, while a failed read leaves the accepted queue entry intact.
        val attachments = run.native?.input?.attachmentIds.orEmpty().map { id -> api.attachmentMetadata(id) }
        val context = run.native?.input?.context.orEmpty().map { PromptContextReference(it.path, it.line) } +
            run.native?.input?.references.orEmpty().map { reference ->
                val captured = run.native?.contextSnapshots.orEmpty().firstOrNull { it.sessionId == reference.sessionId }
                PromptContextReference(kind = "session", sessionId = reference.sessionId,
                    fromRunId = if (captured != null) run.id else reference.fromRunId, title = captured?.title)
            }
        val draft = QueuedDraft(run.native?.input?.text ?: run.prompt, attachments, context)
        if (!binding() || core.value.epoch != epoch) return null
        if (!run.isSteer() && canRestoreUnsentMessage(run)) {
            if (openSessionId() != run.sessionId) return null
            val entry = outbox.access { find(run.sessionId, run.commandId) } ?: return null
            if (entry.failure == null || entry.version != 1 || !matchesOwner(entry) || !binding() || core.value.epoch != epoch) return null
            // Preserve the only durable copy until the destination has accepted the draft.
            save(draft)
            outbox.access { if (find(run.sessionId, run.commandId) == entry) remove(run.sessionId, run.commandId) }
            core.reduce(epoch) { it.removeCommand(run.commandId) }
            return draft
        }
        if (run.isSteer() && run.isFailedRun()) {
            val entry = outbox.access { find(run.sessionId, run.commandId) }
            if (core.value.epoch != epoch || !binding() || entry != null && !matchesOwner(entry)) return null
            if (entry != null && entry.failure == null && runCatching { entry.steerInput() }.isSuccess) {
                core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.steerUnconfirmedRestore")) }
                return null
            }
            val sourceRunId = run.native?.sourceRunId ?: entry?.sourceRunId
            if (sourceRunId != null) {
                val snapshot = try { api.runs(run.sessionId) } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Throwable) {
                    core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.queuedCheckFailed"))) }
                    return null
                }
                if (openSessionId() != run.sessionId || core.value.selected?.id != run.sessionId) return null
                val accepted = snapshot.firstOrNull { it.commandId == run.commandId }
                if (accepted != null && !canRestoreUnsentSteer(accepted)) {
                    core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.steerStillProcessing")) }
                    return null
                }
                val source = snapshot.firstOrNull { it.id == sourceRunId }
                if (source != null && !source.isCancelledRun()) {
                    if (!source.isQueuedMessage() || !cancelRun(source)) {
                        core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.queuedTakeBackFailed")) }
                        return null
                    }
                } else if (source == null) {
                    // The runs endpoint omits older finished rows. Only cancellation or an
                    // explicit RUN_NOT_FOUND receipt proves the source cannot execute later.
                    if (sourceRunId in core.value.steerSources) return null
                    try {
                        val updated = api.cancelNativeRun(run.sessionId, sourceRunId)
                        core.update { if (it.sessionId == run.sessionId) it.upsertRun(updated) else it }
                        if (!updated.isWithdrawn()) {
                            core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.queuedMaybeRan")) }
                            return null
                        }
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (error: Throwable) {
                        if (error !is RiffetHttpException || error.status != 404 || error.code != "RUN_NOT_FOUND") {
                            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.queuedCheckFailed"))) }
                            return null
                        }
                    }
                }
            }
            if (!binding() || core.value.epoch != epoch || core.value.selected?.id != run.sessionId) return null
            save(draft)
            if (run.isRejectedLocally() && entry != null && entry.version != -1) outbox.access {
                if (find(run.sessionId, run.commandId) == entry) remove(run.sessionId, run.commandId)
            }
            return draft
        }
        if (!cancelRun(run)) return null
        save(draft)
        return draft
    }

    suspend fun retryRun(run: Run): Boolean = scope.async {
        val opened = core.value
        val session = opened.selected ?: return@async false
        val epoch = opened.epoch
        val current = captureTarget(session.id)
        if (run.sessionId != session.id || !messageRecovery(run).canRetry) return@async false
        // Claim the retry before the first disk read. A second click cannot race that read.
        if (!core.tryUpdate { state ->
                if (state.epoch != epoch || run.id in state.send.pendingRunIds || run.commandId in state.inFlight) null
                else state.copy(send = state.send.copy(pendingRunIds = state.send.pendingRunIds + run.id, error = null, notice = null))
            }) return@async false
        try {
            val entry = outbox.access { find(session.id, run.commandId) }
            if (core.value.epoch != epoch || !current()) return@async false
            if (entry == null || entry.failure != null || !matchesOwner(entry)) {
                core.updateSend(epoch) { it.copy(error = L10n.uiText("composer.error.originalRequestMissing")) }
                return@async false
            }
            retryStored(session, epoch, entry, current)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.sendIncomplete"))) }
            false
        } finally {
            markRunPending(epoch, run.id, false)
        }
    }.await()

    private suspend fun retryStored(session: Session, epoch: Int, entry: OutboxEntry, current: () -> Boolean): Boolean {
        return try {
            val accepted = deliver(session.id, entry, current)
            outbox.access { remove(session.id, entry.body.commandId) }
            core.reduce(epoch) { it.settleQueuedSource(entry.sourceRunId).upsertRun(accepted) }
            if (entry.steerTarget != null && accepted.isFailedRun()) {
                val rejected = canRestoreUnsentSteer(accepted)
                core.updateSend(epoch) { it.copy(error = accepted.error ?: if (rejected) L10n.uiText("composer.error.steerNotSentRestore") else L10n.uiText("composer.error.steerDeliveredTurnFailed")) }
                !rejected
            } else true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            if (isUncertain(error)) reconcileAcceptedEntry(epoch, entry)?.let { return it }
            if (!isUncertain(error)) {
                val rejected = entry.rejected(error, L10n.uiText("composer.error.originalRejected"))
                outbox.access { persist(rejected) }
                core.reduce(epoch) { it.upsertRun(optimisticRun(session, rejected, uncertain = false)) }
            } else core.reduce(epoch) { it.upsertRun(optimisticRun(session, entry, uncertain = true)) }
            false
        } finally {
            if (entry.sourceRunId != null) refreshSteerSources(epoch, session.id)
        }
    }

    /** A stream receipt can settle a POST before its HTTP response is lost. Never replace it with
     *  a new unknown placeholder or leave its already-sent contents in a sendable draft. */
    private suspend fun reconcileAcceptedEntry(epoch: Int, entry: OutboxEntry, sourceTransferred: Boolean = false): Boolean? {
        val state = core.value
        if (state.epoch != epoch || state.sessionId != entry.sessionId) return null
        val accepted = state.runs.firstOrNull { it.sessionId == entry.sessionId && it.commandId == entry.body.commandId && it.native?.fingerprint != "client-pending" } ?: return null
        outbox.access { remove(entry.sessionId, entry.body.commandId) }
        core.reduce(epoch) { it.settleQueuedSource(entry.sourceRunId) }
        val rejected = canRestoreUnsentSteer(accepted)
        val failure = if (accepted.isFailedRun()) accepted.localizedError() ?: if (rejected) L10n.uiText("composer.error.steerNotSentKept") else L10n.uiText("composer.error.turnFailed") else null
        core.updateSend(epoch) { it.copy(notice = null, error = failure.takeUnless { sourceTransferred }) }
        return !rejected
    }

    /** Reads the exact submission before asking the backend to recover its existing evidence. */
    suspend fun checkRun(run: Run): NativeRunRecovery? = scope.async {
        val opened = core.value
        val session = opened.selected ?: return@async null
        val epoch = opened.epoch
        if (run.sessionId != session.id || run.id in opened.send.pendingRunIds) return@async null
        markRunPending(epoch, run.id, true)
        core.updateSend(epoch) { it.copy(error = null, notice = null) }
        try {
            if (api.sessionCatalog(session.id).capabilities.supportsRecovery != true) return@async null
            val known = if (messageRecovery(run).canRetry) {
                try {
                    api.runByCommand(session.id, run.commandId)
                } catch (error: RiffetHttpException) {
                    if (error.status in 400..499 && error.status != 408 && error.detail("rejectedCommandId") == run.commandId) {
                        val entry = outbox.access { find(session.id, run.commandId) }
                        if (entry != null) {
                            val rejected = entry.rejected(error, L10n.uiText("composer.error.originalRejected"))
                            outbox.access { persist(rejected) }
                            core.reduce(epoch) { it.upsertRun(optimisticRun(session, rejected, uncertain = false)) }
                            return@async null
                        }
                    }
                    throw error
                }
            } else run
            // An absent exact result does not prove that an in-flight POST was never accepted,
            // but tell the user clearly instead of returning silently.
            if (known == null) {
                core.updateSend(epoch) { it.copy(notice = L10n.uiText("composer.notice.notReceivedYet")) }
                return@async null
            }
            upsertEntries(known)
            core.reduce(epoch) { it.upsertRun(known) }
            val checked = api.checkNativeRun(session.id, known.id)
            core.reduce(epoch) { it.upsertRun(checked.run) }
            checked.takeIf { core.value.epoch == epoch }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.checkStatus"))) }
            null
        } finally {
            markRunPending(epoch, run.id, false)
        }
    }.await()

    /** Only an explicit confirmation of a checked queue can release later messages. */
    suspend fun continueRun(run: Run, queuedRunIds: List<String>): Boolean = scope.async {
        val opened = core.value
        val session = opened.selected ?: return@async false
        val epoch = opened.epoch
        if (run.sessionId != session.id || run.id in opened.send.pendingRunIds) return@async false
        markRunPending(epoch, run.id, true)
        core.updateSend(epoch) { it.copy(error = null, notice = null) }
        try {
            if (api.sessionCatalog(session.id).capabilities.supportsRecovery != true) return@async false
            val updated = api.resolveNativeRun(session.id, run.id, queuedRunIds)
            core.reduce(epoch) { it.upsertRun(updated) }
            true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            core.updateSend(epoch) { it.copy(error = errorText(error, L10n.uiText("composer.error.checkStatus"))) }
            false
        } finally {
            markRunPending(epoch, run.id, false)
        }
    }.await()

    private suspend fun stopTarget(
        state: StoreState,
        requestId: String = newClientId(),
        useControl: Boolean = false,
    ): NativeStopRequest? {
        val session = state.selected ?: return null
        val active = state.control?.activeTurn
        val turn = if (useControl) active?.nativeTurnId else state.status?.activeTurn?.turnId
        val nativeSessionId = (if (useControl) active?.nativeSessionId else state.status?.activeTurn?.nativeSessionId)
            ?: session.nativeSessionId ?: session.cursorSessionId ?: return null
        val binding = state.control?.terminalBinding?.takeIf { useControl }
        if (binding != null) return NativeStopRequest(requestId, nativeSessionId, turn, binding.terminalId, binding.terminalEpoch)
        val terminal = session.terminalId?.let { api.forServer(api.targetServerId ?: api.serverOf(session.id)).terminal(it) }
        // A Run's epoch records the send. The stop needs the current terminal lease.
        if (terminal != null && (terminal.sessionId != session.id || terminal.projectId != session.projectId ||
                terminal.state != TerminalState.RUNNING)) return null
        return NativeStopRequest(requestId, nativeSessionId, turnId = turn,
            terminalId = terminal?.id, terminalEpoch = terminal?.epoch)
    }

    suspend fun refreshRuns() {
        val sessionId = openSessionId() ?: return
        refreshRunsNow(sessionId)
    }

    fun clearComposerMessages() {
        core.updateSend(core.value.epoch) { it.copy(error = null, notice = null) }
    }

    private fun markRunPending(epoch: Int, runId: String, pending: Boolean) {
        core.updateSend(epoch) { state ->
            state.copy(pendingRunIds = if (pending) state.pendingRunIds + runId else state.pendingRunIds - runId)
        }
    }

    private fun hasUnknownSubmission(): Boolean =
        core.value.runs.any { run -> run.canRetry() }

    private suspend fun refreshRunsNow(sessionId: String) {
        val epoch = core.value.epoch
        val snapshot = runCatching { api.runs(sessionId) }.getOrNull() ?: return
        log("runs re-read n=${snapshot.size} ${snapshot.takeLast(2).joinToString(" ") { describeRun(it) }}")
        if (core.value.epoch != epoch || core.value.sessionId != sessionId) return
        val entries = pendingEntries(snapshot)
        core.reduce(epoch) { it.withServerRuns(snapshot, entries) }
    }

    /**
     * The outbox entries the server has not receipted, for a `runs` snapshot of the open session.
     * `reconcile` drops entries the server already receipted, so a lost acceptance can never be
     * offered as a retry again; the rest are folded into the delivery table by
     * [StoreState.withServerRuns], where an in-flight POST keeps its pending row (the frame may
     * simply predate the server accepting it).
     */
    suspend fun pendingEntries(snapshot: List<Run>): List<OutboxEntry> {
        val state = core.value
        val sessionId = state.sessionId
        if (sessionId == null || state.selected == null) return emptyList()
        val target = owner(sessionId)
        val entries = outbox.access { reconcile(sessionId, snapshot.filter { it.sessionId == sessionId }.mapTo(HashSet()) { it.commandId }, target) }
        if (core.value.dial == state.dial) syncSteerSources(state.epoch, entries)
        return entries
    }

    /** The open session's runs as they would stand after folding [snapshot] and the outbox together. */
    suspend fun withLocalOutbox(snapshot: List<Run>): List<Run> =
        core.value.withServerRuns(snapshot, pendingEntries(snapshot)).runs

    /** A single run added or updated (the stream's `run` frame); it receipts the matching outbox entry. */
    suspend fun upsertEntries(run: Run) {
        val state = core.value
        val sessionId = state.sessionId ?: return
        val target = owner(sessionId)
        if (run.sessionId == sessionId) outbox.access { reconcile(sessionId, setOf(run.commandId), target) }
    }

    private suspend fun deliver(sessionId: String, entry: OutboxEntry, current: () -> Boolean): Run {
        check(current() && matchesOwner(entry)) { L10n.uiText("composer.error.sessionMissing") }
        val targetApi = api.forServer(entry.targetServerId ?: owner(sessionId))
        return when {
            entry.version !in 1..2 -> error(L10n.uiText("composer.error.sendRecordUnsupported"))
            entry.version == 2 || entry.steerTarget != null || entry.sourceRunId != null -> {
                val input = entry.steerInput()
                entry.sourceRunId?.let { targetApi.steerQueuedNativeRun(sessionId, it, NativeQueuedSteerInput(input.commandId, input.target)) }
                    ?: targetApi.nativeSteer(sessionId, input)
            }
            entry.interrupt -> {
                requireNotNull(entry.body.stop) { L10n.uiText("composer.error.stopTargetMissing") }
                requireTargetedStop(sessionId)
                check(current()) { L10n.uiText("composer.error.sessionMissing") }
                targetApi.nativeInterruptAndSend(sessionId, entry.body)
            }
            else -> targetApi.nativeSend(sessionId, entry.body)
        }
    }

    private suspend fun refreshSteerSources(epoch: Int, sessionId: String) {
        val entries = outbox.access { entries(sessionId) }
        syncSteerSources(epoch, entries)
    }

    private fun syncSteerSources(epoch: Int, entries: List<OutboxEntry>) {
        val pending = entries.filter { it.failure == null }.mapNotNull { it.sourceRunId }.toSet()
        core.reduce(epoch) { state ->
            state.copy(send = state.send.copy(pendingRunIds = (state.send.pendingRunIds - state.steerSources) + pending), steerSources = pending)
        }
    }

    /** Mirrors the Web outbox. Stop and command conflicts retain the original request identity. */
    private fun isUncertain(error: Throwable): Boolean = when (error) {
        is RiffetUnauthenticatedException -> false
        is RiffetHttpException -> when (error.code) {
            "DISPATCH_STOPPED", "SERVICE_STARTING", "SERVICE_CLOSED", "TERMINAL_SERVICE_CLOSED", "LINK_OFFLINE" -> false
            "NATIVE_STOP_UNCONFIRMED", "NATIVE_STOP_CONFLICT", "COMMAND_ID_CONFLICT" -> true
            else -> error.status == 0 || error.status == 408 || error.status >= 500
        }
        else -> true
    }

    private suspend fun requireInterrupt(sessionId: String) {
        check(api.sessionCatalog(sessionId).capabilities.supportsInterrupt) {
            L10n.uiText("composer.error.stop")
        }
    }

    private suspend fun requireTargetedStop(sessionId: String) {
        check(api.sessionCatalog(sessionId).capabilities.supportsTargetedStop == true) {
            L10n.uiText("composer.error.targetedStopUnavailable")
        }
    }

    private fun errorText(error: Throwable, fallback: String): String =
        error.message?.takeIf { it.isNotBlank() } ?: fallback

    private fun OutboxEntry.rejected(error: Throwable, fallback: String): OutboxEntry {
        val response = error as? RiffetHttpException
        val diagnostic = response?.serverMessage?.takeIf(String::isNotBlank) ?: errorText(error, fallback)
        return copy(failure = safeErrorDiagnostic(diagnostic), failureRef = response?.safeErrorRef())
    }
}

/** The foreground input may still belong to a local Run, before the provider names its turn. */
internal fun StoreState.startingStopRun(): Run? {
    val control = control ?: return null
    if (control.stops == null) return null
    val active = control.activeTurn
    return runs.firstOrNull { run ->
        val native = run.native ?: return@firstOrNull false
        val target = stopWhileStarting(run)
        if (run.sessionId != sessionId || target == StopWhileStarting.NEVER) return@firstOrNull false
        if (active?.nativeTurnId != null && native.nativeTurnId == active.nativeTurnId) return@firstOrNull false
        val inbox = control.inbox.firstOrNull { it.commandId == run.commandId }
        if (inbox?.placement == "queued") return@firstOrNull false
        when (target) {
            StopWhileStarting.WHEN_IDLE ->
                (active == null || active.phase == "starting" && active.nativeTurnId == null) &&
                    status?.phase != NativeStatusPhase.BUSY && status?.phase != NativeStatusPhase.ATTENTION &&
                    (run.isSubmitting() || run.commandId == createdReceipts[run.sessionId]?.commandId || inbox?.placement == "sending")
            StopWhileStarting.ALWAYS -> true
            StopWhileStarting.NEVER -> false
        }
    }
}

/** The optimistic stage values `useNativeSession.ts` writes; they are not a wire enum. */
internal const val HTTP_PENDING = "http_pending"
internal const val HTTP_UNKNOWN = "http_unknown"

internal const val OUTBOX_FAILURE = "outbox_failure"

/** The web's `optimisticRun`: a placeholder the transcript can render before the server answers. */
internal fun optimisticRun(session: Session, entry: OutboxEntry, uncertain: Boolean): Run {
    val body = entry.body
    val steer = entry.version != 1 || entry.steerTarget != null || entry.sourceRunId != null
    val failure = entry.failure ?: if (steer && runCatching { entry.steerInput() }.isFailure) L10n.uiText("composer.error.steerRecordInvalid") else null
    return Run(
        id = body.commandId,
        sessionId = session.id,
        commandId = body.commandId,
        prompt = body.text,
        // older fields: removed with the contract fields
        state = if (failure != null) RunState.FAILED else if (uncertain) RunState.INTERRUPTED else RunState.QUEUED,
        error = failure,
        errorRef = entry.failureRef,
        native = NativeRunDetails(
            standing = if (failure != null) rejectedStanding(steer) else if (uncertain) unansweredStanding(steer) else submittingStanding(steer),
            // older fields: removed with the contract fields
            intent = if (steer) "steer" else null,
            sourceRunId = entry.sourceRunId,
            nativeSessionId = entry.steerTarget?.nativeSessionId,
            nativeTurnId = entry.steerTarget?.turnId,
            input = NativeRunInput(
                text = body.text,
                attachmentIds = body.attachments?.map { it.id } ?: emptyList(),
                context = body.context?.map { NativeRunContextReference(it.path, it.line) } ?: emptyList(),
                references = body.references,
                agents = body.agents,
            ),
            config = NativeRunConfig(model = session.model, mode = session.mode, approval = session.approval),
            fingerprint = "client-pending",
            // older fields: removed with the contract fields
            delivery = if (failure != null) NativeDeliveryState.FAILED else if (uncertain) NativeDeliveryState.UNCERTAIN else NativeDeliveryState.QUEUED,
            attempt = 0,
            stage = if (failure != null) OUTBOX_FAILURE else if (uncertain) HTTP_UNKNOWN else HTTP_PENDING,
            configRevision = body.expectedConfigRevision ?: session.configRevision ?: 0,
        ),
        createdAt = entry.createdAt,
        updatedAt = entry.createdAt,
    )
}
