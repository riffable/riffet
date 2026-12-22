package riffet.shared

import io.ktor.websocket.Frame
import io.ktor.websocket.readBytes
import io.ktor.websocket.readText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withTimeout
import kotlin.io.encoding.Base64
import riffet.ui.composer.UploadableAttachment
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.yield
import kotlin.concurrent.Volatile
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import riffet.contracts.CLIENT_WORK_BUDGET_TERMINAL_INPUT_BYTES
import riffet.contracts.CLIENT_WORK_BUDGET_TERMINAL_INPUT_CHARS
import riffet.contracts.CLIENT_WORK_BUDGET_TERMINAL_INPUT_ENTRIES
import riffet.contracts.TERMINAL_ACK_CHARS
import riffet.contracts.TerminalAppearance
import riffet.contracts.TerminalClientMessage
import riffet.contracts.TerminalClipboardWrite
import riffet.contracts.TerminalCommandBlock
import riffet.contracts.TerminalInfo
import riffet.contracts.TerminalServerMessage
import riffet.contracts.TerminalState
import riffet.contracts.RiffetJson
import riffet.i18n.L10n

private const val TAG = "term"

/** A paste remains bound to the connection, lease and input position at the user action. */
class TerminalPasteLease internal constructor(val epoch: Long, internal val generation: Int, internal val inputRevision: Int, internal val pasteRevision: Int)

/** What the terminal socket is doing. */
sealed interface TerminalLink {
    data object Connecting : TerminalLink
    data object Live : TerminalLink
    data class Reconnecting(val attempt: Int) : TerminalLink
    /** The process ended; nothing will reconnect. */
    data class Exited(val exitCode: Long?) : TerminalLink
    /** The server rejected this device's token; redialling cannot help until it is paired again. */
    data object Unauthenticated : TerminalLink
}

/**
 * `WS /api/terminals/:id/ws` for one terminal page, the phone's counterpart of the web's
 * `TerminalView` socket handling.
 *
 * - Every connection starts with the server's full screen snapshot, so a reconnect needs no
 *   bookkeeping: explicit snapshot frames set the grid before [onOutput] receives `fresh`.
 *   Deltas at or before the snapshot sequence and from another stream are discarded.
 * - The phone asks for control with `claim` **without** `takeover` (docs/MOBILE-TERMINAL.md,
 *   decision 2): it gets control when nobody holds it, and stays a viewer while the Mac does.
 *   [takeOver] is the explicit takeover.
 * - `resize` is only sent while this client holds the lease; the server rejects anything else.
 * - [sendInput] is the user's: without control it claims with takeover and sends what was typed
 *   once the lease arrives (the web's `pendingInputRef`). [sendReply] receives engine-generated
 *   responses: under protocol 5 the host answers terminal queries itself, so parser query replies
 *   are dropped while DECSET `?1004` focus reports (`ESC[I` / `ESC[O`) and SGR/X10 mouse reports
 *   (`ESC[<...M/m`, `ESC[M...`) are forwarded while this client already holds control (never claiming control).
 * - Reconnection is the same endless backoff as the native stream ([RetryPolicy]); an `exit`
 *   frame, a rejected token or [close] stops it. The WebSocket handshake hides its HTTP status, so a
 *   failed dial asks the REST endpoint whether the token still works.
 * - Threads: every public method may be called from any thread. They only enqueue a command; the
 *   socket loop runs on [scope]'s dispatcher, owns all of the connection's mutable state, and calls
 *   [onOutput] there. A caller that wants output decoded and parsed off the main thread passes a
 *   scope on a single-threaded background dispatcher; one that hands the output to a main-thread
 *   view passes a main scope. The loop yields after every received frame, so a flood of output
 *   cannot starve whatever else shares that dispatcher.
 */
/** The colours this process last asked each conversation's pane for. */
private val requestedAppearances = MutableStateFlow<Map<String, TerminalAppearance>>(emptyMap())

/**
 * DECSET ?1004 focus-in (`ESC[I`) and focus-out (`ESC[O`) reports arrive through the terminal
 * engine's reply callback on SwiftTerm and Termux. Under protocol 5 the host answers all terminal
 * queries itself, so [TerminalConnection.sendReply] drops parser replies and forwards only client
 * event reports (focus and mouse) while this client holds control.
 */
internal fun isTerminalFocusReport(data: String): Boolean =
    data == "\u001b[I" || data == "\u001b[O"

/**
 * SGR (`ESC[<btn;col;rowM` / `m`) and X10 (`ESC[M<cb><cx><cy>`) mouse reports emitted by Termux
 * (`sendMouseEvent`) and SwiftTerm through the emulator output callback.
 */
internal fun isTerminalMouseReport(data: String): Boolean {
    if (data.length == 6 && data.startsWith("\u001b[M")) {
        return data[3].code in 0x20..0x7F && data[4].code in 0x21..0x7F && data[5].code in 0x21..0x7F
    }
    if (data.length < 9 || !data.startsWith("\u001b[<")) return false
    val tail = data[data.length - 1]
    if (tail != 'M' && tail != 'm') return false
    var i = 3
    val end = data.length - 1
    for (part in 0 until 3) {
        val start = i
        while (i < end && data[i] in '0'..'9') i++
        if (i == start) return false
        if (part < 2) {
            if (i >= end || data[i] != ';') return false
            i++
        }
    }
    return i == end
}

internal fun isTerminalClientReport(data: String): Boolean =
    isTerminalFocusReport(data) || isTerminalMouseReport(data)

fun terminalClipboardPreview(write: TerminalClipboardWrite): String {
    val prefix = write.text.take(160)
    val preview = if (prefix.lastOrNull()?.isHighSurrogate() == true) prefix.dropLast(1) else prefix
    val singleLine = preview.replace('\r', '␍').replace('\n', '␊').replace('\t', '␉')
    return if (preview.length < write.text.length || write.truncated == true) "$singleLine…" else singleLine
}

class TerminalConnection(
    private val api: RiffetApi,
    private val terminalId: String,
    private val clientId: String,
    private val scope: CoroutineScope,
    private val onOutput: (data: String, fresh: Boolean) -> Unit,
    private val retry: RetryPolicy = RetryPolicy(),
    private val onSnapshotGrid: ((Int, Int) -> Unit)? = null,
    private val maxScrollbackRows: Int? = null,
    private val onClipboardWrite: ((TerminalClipboardWrite) -> Unit)? = null,
    private val onUrlHandoff: ((url: String, truncated: Boolean) -> Unit)? = null,
    private val onDeviceAuth: ((code: String, verificationUri: String?) -> Unit)? = null,
) {
    private val _link = MutableStateFlow<TerminalLink>(TerminalLink.Connecting)
    val link: StateFlow<TerminalLink> = _link.asStateFlow()

    private val _info = MutableStateFlow<TerminalInfo?>(null)
    val info: StateFlow<TerminalInfo?> = _info.asStateFlow()

    private val _lastCommandBlock = MutableStateFlow<TerminalCommandBlock?>(null)
    val lastCommandBlock: StateFlow<TerminalCommandBlock?> = _lastCommandBlock.asStateFlow()

    @Volatile private var legacyClipboard = false

    /** Only legacy JSON streams take clipboard writes from live emulator output. */
    fun receiveEmulatorClipboardWrite(text: String) {
        if (legacyClipboard && text.isNotEmpty()) {
            onClipboardWrite?.invoke(TerminalClipboardWrite(text = text, byteLen = text.encodeToByteArray().size.toLong()))
        }
    }

    /** The most recent server error or local refusal of user input. */
    private val _notice = MutableStateFlow<String?>(null)
    val notice: StateFlow<String?> = _notice.asStateFlow()

    val hasControl: Boolean get() = _info.value?.ownerId == clientId

    // Only the wake-up is conflated. Inputs awaiting a claim stay at the head and stay charged.
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val commands = MutableStateFlow(Backlog())
    private var job: Job? = null
    /** The size this client last asked for, re-sent when it gains control. */
    @Volatile private var wantedSize: Pair<Int, Int>? = null

    // Owned by the socket loop.
    private var sentSize: Pair<Int, Int>? = null
    private var claiming = false
    /** The claim on the wire was asked for by the user (typing, pasting, take over), not by connecting. */
    private var userClaim = false
    @Volatile private var generation = 0
    @Volatile private var inputRevision = 0
    @Volatile private var pasteRevision = 0
    @Volatile var snapshotColumns: Int = 100
        private set
    @Volatile var snapshotRows: Int = 40
        private set

    fun start() {
        if (job != null) return
        job = scope.launch { run() }
    }

    fun close() {
        generation += 1
        legacyClipboard = false
        _lastCommandBlock.value = null
        disconnect()
        job?.cancel()
        job = null
    }

    /** A command belongs to one live socket. A stale producer must not enqueue on the next dial. */
    private fun offer(command: Command, dial: Int = generation): Boolean {
        val manual = command is Command.Input || command == Command.TakeOver || command == Command.Release
        fun refuse(reason: String): Boolean {
            if (manual) _notice.value = L10n.uiText(reason)
            return false
        }
        while (true) {
            val before = commands.value
            if (before.dial != dial || _link.value != TerminalLink.Live) return refuse("terminal.paste.disconnected")
            val after = before.enqueue(command) ?: return refuse("terminal.input.full")
            if (commands.compareAndSet(before, after)) {
                if (manual) _notice.value = null
                wake.trySend(Unit)
                return true
            }
        }
    }

    private fun disconnect(dial: Int? = null) {
        val abandoned = commands.getAndUpdate { if (dial == null || it.dial == dial) Backlog() else it }
        if (dial != null && abandoned.dial != dial) return
        if (abandoned.items.any { it is Command.Input }) _notice.value = L10n.uiText("terminal.input.interrupted")
        _info.value = null
    }

    /** Takes control from whoever holds it (the web's 接管). */
    fun takeOver() {
        inputRevision += 1
        offer(Command.TakeOver)
    }

    fun release() {
        inputRevision += 1
        offer(Command.Release)
    }

    /** Preserve the Swift methods. A caller retaining a draft needs the admission result as well. */
    fun sendInput(data: String) { trySendInput(data) }
    fun paste(text: String) { tryPaste(text, false) }

    fun trySendInput(data: String): Boolean = input(data, paste = false, submit = false)
    fun tryPaste(text: String, submit: Boolean): Boolean = input(text, paste = true, submit = submit)

    fun pasteClipboardText(text: String, expected: TerminalPasteLease) {
        input(text, paste = true, submit = false, expected = expected)
    }

    private fun input(text: String, paste: Boolean, submit: Boolean, expected: TerminalPasteLease? = null): Boolean {
        if (text.isEmpty() && !submit) return true
        val dial = generation
        val lease = _info.value?.takeIf { it.ownerId == clientId }?.epoch
        if (expected != null) {
            if (expected.generation != dial || expected.epoch != lease) {
                _notice.value = L10n.uiText("terminal.paste.controlChanged")
                return false
            }
            if (expected.inputRevision != inputRevision || expected.pasteRevision != pasteRevision) {
                _notice.value = L10n.uiText("terminal.paste.inputChanged")
                return false
            }
        }
        // Paste and Return travel in separate frames. Never admit Return when the service
        // would reject the preceding text by its per-request UTF-16 length limit.
        if (text.length > CLIENT_WORK_BUDGET_TERMINAL_INPUT_CHARS) {
            _notice.value = L10n.uiText("terminal.input.tooLarge")
            return false
        }
        inputRevision += 1
        val bytes = text.encodeToByteArray().size.toLong() + if (submit) 1 else 0
        if (bytes > CLIENT_WORK_BUDGET_TERMINAL_INPUT_BYTES) {
            _notice.value = L10n.uiText("terminal.input.tooLarge")
            return false
        }
        return offer(Command.Input(text, paste, submit, bytes, lease), dial)
    }

    fun sendReply(data: String) {
        if (isTerminalClientReport(data) && hasControl) offer(Command.Reply(data))
    }

    fun requestSize(cols: Int, rows: Int) {
        val size = cols to rows
        wantedSize = size
        offer(Command.Size(size))
    }

    fun followAppearance() { offer(Command.Appearance) }

    /** Acquire once at the user action, before asynchronous clipboard/file preparation. */
    @Throws(Exception::class)
    suspend fun acquirePasteLease(): TerminalPasteLease {
        pasteRevision += 1
        val operation = pasteRevision
        val input = inputRevision
        check(_link.value == TerminalLink.Live) { L10n.uiText("terminal.paste.disconnected") }
        val started = generation
        if (!hasControl) {
            check(offer(Command.TakeOver, started)) { notice.value.orEmpty() }
            withTimeout(5_000) { info.first { it?.ownerId == clientId } }
        }
        val lease = checkNotNull(_info.value)
        check(started == generation && lease.ownerId == clientId) { L10n.uiText("terminal.paste.controlChanged") }
        check(input == inputRevision && operation == pasteRevision) { L10n.uiText("terminal.paste.inputChanged") }
        return TerminalPasteLease(lease.epoch, started, input, operation)
    }

    /** Upload once, then insert server-side paths without Enter under the original lease. */
    @Throws(Exception::class)
    suspend fun pasteAttachments(files: List<UploadableAttachment>, requestId: String, expectedLease: TerminalPasteLease, text: String? = null): TerminalPasteReceipt {
        require(files.isNotEmpty() && files.size <= 20) { L10n.uiText("terminal.paste.invalidCount") }
        require(files.all { it.bytes.size <= riffet.contracts.FILE_BUDGET_INLINE_ATTACHMENT_BYTES }) { L10n.uiText("terminal.paste.tooLarge") }
        val started = expectedLease.generation
        val lease = checkNotNull(_info.value)
        check(started == generation && expectedLease.inputRevision == inputRevision && expectedLease.pasteRevision == pasteRevision && _link.value == TerminalLink.Live && lease.ownerId == clientId && lease.epoch == expectedLease.epoch) { L10n.uiText("terminal.paste.controlChanged") }
        val attachments = files.map { file ->
            api.uploadAttachment(lease.projectId, UploadAttachmentRequest(
                name = file.name, mimeType = file.mimeType, dataBase64 = Base64.encode(file.bytes),
                width = file.width?.toLong(), height = file.height?.toLong(),
            ))
        }
        val current = _info.value
        check(started == generation && expectedLease.inputRevision == inputRevision && expectedLease.pasteRevision == pasteRevision && _link.value == TerminalLink.Live && current?.ownerId == clientId && current.epoch == lease.epoch) { L10n.uiText("terminal.paste.controlChanged") }
        return api.pasteTerminalAttachments(terminalId, clientId, lease.epoch, requestId, attachments.map { it.id }, text)
    }

    private fun sizeIfOwner(requested: Pair<Int, Int>? = wantedSize): TerminalClientMessage? {
        val info = _info.value ?: return null
        val size = requested ?: return null
        if (info.ownerId != clientId || size == sentSize) return null
        sentSize = size
        if (info.cols.toInt() == size.first && info.rows.toInt() == size.second) return null
        return TerminalClientMessage.Resize(clientId = clientId, epoch = info.epoch, cols = size.first.toLong(), rows = size.second.toLong())
    }

    private suspend fun run() {
        var attempt = 0
        while (true) {
            _link.value = if (attempt == 0) TerminalLink.Connecting else TerminalLink.Reconnecting(attempt)
            var exited = false
            var activeDial: Int? = null
            try {
                AppLog.log(TAG, "dial attempt=$attempt terminal=$terminalId")
                api.terminalSocket(terminalId, maxScrollbackRows = maxScrollbackRows) {
                    // Flips to true once the server sends a protocol 4+ binary frame; older servers stay on JSON.
                    var binaryProtocol = false
                    var structuredClipboard = false
                    suspend fun emit(message: TerminalClientMessage?) {
                        if (message == null) return
                        if (binaryProtocol && message is TerminalClientMessage.Input) {
                            send(Frame.Binary(true, encodeInputBinaryFrame(message.clientId, message.epoch, message.data)))
                        } else {
                            send(Frame.Text(encode(message)))
                        }
                    }
                    sentSize = null
                    claiming = false
                    userClaim = false
                    emit(TerminalClientMessage.Claim(clientId = clientId))
                    val dial = ++generation
                    activeDial = dial
                    commands.value = Backlog(dial)

                    suspend fun dispatch(command: Command) {
                        val owner = _info.value?.takeIf { it.ownerId == clientId }
                        when (command) {
                            Command.TakeOver -> {
                                userClaim = true
                                emit(TerminalClientMessage.Claim(clientId = clientId, takeover = true))
                            }
                            Command.Release -> if (owner != null) emit(TerminalClientMessage.Release(clientId = clientId, epoch = owner.epoch))
                            is Command.Size -> emit(sizeIfOwner(command.size))
                            Command.Appearance -> _info.value?.let(::followAppearance)
                            is Command.Reply -> if (owner != null) emit(TerminalClientMessage.Input(clientId = clientId, epoch = owner.epoch, data = command.data))
                            is Command.Input -> when {
                                command.lease != null && command.lease != owner?.epoch -> _notice.value = L10n.uiText("terminal.input.interrupted")
                                owner == null -> {
                                    claiming = true
                                    userClaim = true
                                    emit(TerminalClientMessage.Claim(clientId = clientId, takeover = true))
                                    // Stop consuming until the claim is settled. No second pending queue.
                                    return
                                }
                                else -> {
                                    if (command.data.isNotEmpty()) {
                                        if (command.paste) emit(TerminalClientMessage.Paste(clientId = clientId, epoch = owner.epoch, data = command.data))
                                        else emit(TerminalClientMessage.Input(clientId = clientId, epoch = owner.epoch, data = command.data))
                                    }
                                    if (command.submit) emit(TerminalClientMessage.Input(clientId = clientId, epoch = owner.epoch, data = "\r"))
                                }
                            }
                        }
                        commands.update { it.consumed(command) }
                        if (commands.value.items.isNotEmpty()) wake.trySend(Unit)
                        else emit(sizeIfOwner())
                    }
                    var fresh = true
                    var streamId: String? = null
                    var sequence = -1L
                    var unacked = 0
                    // Output is acknowledged once handed to the emulator (docs/TERMINAL.md 4.4), so the
                    // server can reseed a viewer that falls too far behind instead of dropping it.
                    suspend fun delivered(data: String, isFresh: Boolean) {
                        onOutput(data, isFresh)
                        unacked += data.length
                        if (unacked >= TERMINAL_ACK_CHARS) {
                            emit(TerminalClientMessage.Ack(chars = unacked.toLong()))
                            unacked = 0
                        }
                    }
                    suspend fun applySnapshot(nextStreamId: String, nextSeq: Long, cols: Int, rows: Int, data: String) {
                        if (streamId == nextStreamId && nextSeq < sequence) return
                        streamId = nextStreamId
                        sequence = nextSeq
                        snapshotColumns = cols
                        snapshotRows = rows
                        attempt = 0
                        _link.value = TerminalLink.Live
                        onSnapshotGrid?.invoke(snapshotColumns, snapshotRows)
                        delivered(data, true)
                        fresh = false
                    }
                    suspend fun applyOutput(nextStreamId: String?, nextSeq: Long, data: String) {
                        if (nextStreamId != null && nextStreamId != streamId) return
                        if (nextSeq <= sequence) return
                        sequence = nextSeq
                        if (fresh) {
                            _info.value?.let { snapshotColumns = it.cols.toInt(); snapshotRows = it.rows.toInt() }
                            onSnapshotGrid?.invoke(snapshotColumns, snapshotRows)
                            attempt = 0
                            _link.value = TerminalLink.Live
                        }
                        delivered(data, fresh)
                        fresh = false
                    }
                    while (true) {
                        val next: Event = select<Event?> {
                            incoming.onReceiveCatching { result -> result.getOrNull()?.let { Incoming(it) } }
                            if (!claiming) wake.onReceive { Outgoing }
                        } ?: break
                        when (next) {
                            Outgoing -> commands.value.items.firstOrNull()?.let { dispatch(it) }
                            is Incoming -> {
                                when (val frame = next.frame) {
                                    is Frame.Binary -> {
                                        binaryProtocol = true
                                        legacyClipboard = false
                                        when (val decoded = decodeServerBinaryFrame(frame.readBytes())) {
                                            is TerminalBinaryServerFrame.Ping -> send(Frame.Binary(true, encodePongBinaryFrame(decoded.timestamp)))
                                            is TerminalBinaryServerFrame.Pong -> Unit
                                            is TerminalBinaryServerFrame.Snapshot -> applySnapshot(decoded.streamId, decoded.sequence, decoded.cols, decoded.rows, decoded.data)
                                            is TerminalBinaryServerFrame.Output -> applyOutput(decoded.streamId, decoded.sequence, decoded.data)
                                            null -> Unit
                                        }
                                    }
                                    is Frame.Text -> {
                                        val message = decode(frame.readText()) ?: continue
                                        when (message) {
                                            is TerminalServerMessage.Snapshot -> {
                                                legacyClipboard = !binaryProtocol && !structuredClipboard
                                                applySnapshot(message.streamId, message.sequence, message.cols.toInt(), message.rows.toInt(), message.data)
                                            }
                                            is TerminalServerMessage.Output -> {
                                                legacyClipboard = !binaryProtocol && !structuredClipboard
                                                applyOutput(message.streamId, message.sequence, message.data)
                                            }
                                            is TerminalServerMessage.CommandBlock -> _lastCommandBlock.value = message.block
                                            is TerminalServerMessage.Clipboard -> {
                                                structuredClipboard = true
                                                legacyClipboard = false
                                                if (message.text.isNotEmpty() && (message.mime == "text/plain" || message.mime.startsWith("text/plain;"))) {
                                                    onClipboardWrite?.invoke(TerminalClipboardWrite(
                                                        message.location, message.mime, message.text, message.byteLen, message.truncated,
                                                    ))
                                                }
                                            }
                                            is TerminalServerMessage.UrlHandoff ->
                                                onUrlHandoff?.invoke(message.url, message.truncated == true)
                                            is TerminalServerMessage.DeviceAuth ->
                                                onDeviceAuth?.invoke(message.code, message.verificationUri)
                                            is TerminalServerMessage.State -> {
                                                val previousOwner = _info.value?.ownerId
                                                _info.value = message.terminal
                                                followAppearance(message.terminal)
                                                if (previousOwner != message.terminal.ownerId) {
                                                    AppLog.log(TAG, "lease owner=${message.terminal.ownerId ?: "-"} mine=${message.terminal.ownerId == clientId} epoch=${message.terminal.epoch}")
                                                    sentSize = null
                                                }
                                                if (message.terminal.ownerId == clientId) {
                                                    userClaim = false
                                                    claiming = false
                                                    if (commands.value.items.isNotEmpty()) wake.trySend(Unit)
                                                }
                                                if (message.terminal.state == TerminalState.EXITED) {
                                                    exited = true
                                                    _link.value = TerminalLink.Exited(message.terminal.exitCode)
                                                }
                                                if (commands.value.items.isEmpty()) emit(sizeIfOwner())
                                            }
                                            is TerminalServerMessage.Error -> {
                                                AppLog.log(TAG, "error ${message.code} request=${message.request ?: "-"}: ${message.message}")
                                                // Only what the user did reports a failure (docs/design/system/patterns.md §5.1), as
                                                // on the web. The claim made on connecting, a resize, or a viewer's claim refused
                                                // while another device holds control is no failure of theirs.
                                                val request = message.request
                                                val ownAction = request == "input" || request == "paste" || request == "release" || (request == "claim" && userClaim)
                                                // A server that does not name the request (an older one, or opening the stream) may be refusing a claim.
                                                if (request == "claim" || request == null) {
                                                    userClaim = false
                                                    // A refused claim drops what was waiting for it, as the web does.
                                                    if (claiming) {
                                                        claiming = false
                                                        commands.update { current ->
                                                            if (current.dial == dial) Backlog(dial) else current
                                                        }
                                                        _notice.value = L10n.uiText("terminal.input.interrupted")
                                                    }
                                                }
                                                if (ownAction) _notice.value = L10n.errorText(message.code, message = message.message) ?: message.message
                                            }
                                            is TerminalServerMessage.Exit -> {
                                                exited = true
                                                _link.value = TerminalLink.Exited(message.exitCode)
                                                onOutput("\r\n\u001b[90m[${L10n.uiText("terminal.exited", message.exitCode ?: "?")}]\u001b[0m\r\n", false)
                                            }
                                        }
                                    }
                                    else -> continue
                                }
                                // Frames already buffered would otherwise run back to back without
                                // suspending; let the dispatcher's other work (input, a frame publish) in.
                                yield()
                            }
                        }
                        if (exited) break
                    }
                    AppLog.log(TAG, "closed")
                }
            } catch (cancellation: CancellationException) {
                AppLog.log(TAG, "cancelled")
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log(TAG, "failed ${error::class.simpleName}: ${error.message}")
            } finally {
                legacyClipboard = false
                activeDial?.let { disconnect(it) }
            }
            if (exited) return
            if (tokenRejected()) {
                _link.value = TerminalLink.Unauthenticated
                return
            }
            val backoff = retry.delayFor(attempt)
            AppLog.log(TAG, "retry in $backoff")
            delay(backoff)
            attempt += 1
        }
    }

    /**
     * The pane follows this device's theme. The server recolours it in place or, for a CLI that read
     * its colours once at startup, relaunches it when idle.
     */
    private fun followAppearance(info: TerminalInfo) {
        val wanted = api.terminalAppearance ?: return
        if (info.state == TerminalState.EXITED) return
        // Remembered per conversation: a relaunch brings a new terminal id, and another device's
        // later choice must not start a ping-pong.
        val target = "${api.baseUrl}:${info.sessionId ?: info.id}"
        val previous = requestedAppearances.getAndUpdate { it + (target to wanted) }[target]
        if (previous == wanted || info.appearance == wanted) return
        scope.launch {
            var applied = false
            try {
                api.setTerminalAppearance(info.id, wanted)
                applied = true
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log(TAG, "appearance request failed: ${error.message}")
            } finally {
                if (!applied) requestedAppearances.update { current -> if (current[target] == wanted) current - target else current }
            }
        }
    }

    private suspend fun tokenRejected(): Boolean = try {
        api.terminal(terminalId)
        false
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (error: Throwable) {
        error is RiffetUnauthenticatedException
    }

    private sealed interface Event
    private class Incoming(val frame: Frame) : Event
    private data object Outgoing : Event

    private sealed interface Command {
        val bytes: Long get() = 0L
        class Input(val data: String, val paste: Boolean, val submit: Boolean, override val bytes: Long, val lease: Long?) : Command
        class Reply(val data: String) : Command { override val bytes get() = data.length.toLong() }
        data object TakeOver : Command
        data object Release : Command
        class Size(val size: Pair<Int, Int>) : Command
        data object Appearance : Command
    }

    /** Immutable snapshots keep admission atomic for concurrent platform callbacks. */
    private class Backlog(val dial: Int? = null, val items: List<Command> = emptyList(), val bytes: Long = 0L) {
        fun enqueue(command: Command): Backlog? {
            val last = items.lastOrNull()
            if (last == command) return this
            if (last is Command.Size && command is Command.Size) return Backlog(dial, items.dropLast(1) + command, bytes)
            // Leave a slot for each explicit control action even when text fills its allowance.
            val reserve = if (command == Command.TakeOver || command == Command.Release) 0 else 2
            if (items.size >= CLIENT_WORK_BUDGET_TERMINAL_INPUT_ENTRIES - reserve ||
                bytes + command.bytes > CLIENT_WORK_BUDGET_TERMINAL_INPUT_BYTES) return null
            return Backlog(dial, items + command, bytes + command.bytes)
        }

        // A concurrent resize may have replaced the very item we were sending.
        fun consumed(command: Command): Backlog =
            if (items.firstOrNull() !== command) this else Backlog(dial, items.drop(1), bytes - command.bytes)
    }

    private fun encode(message: TerminalClientMessage): String =
        RiffetJson.instance.encodeToString(TerminalClientMessage.serializer(), message)

    private fun decode(text: String): TerminalServerMessage? = try {
        RiffetJson.instance.decodeFromString(TerminalServerMessage.serializer(), text)
    } catch (_: SerializationException) {
        AppLog.log(TAG, unreadable(text))
        null
    } catch (_: IllegalArgumentException) {
        AppLog.log(TAG, unreadable(text))
        null
    }

    /** Terminal output is whatever the shell printed, secrets included; the log gets its shape only. */
    private fun unreadable(text: String): String {
        val type = runCatching {
            ((RiffetJson.instance.parseToJsonElement(text) as? JsonObject)?.get("type") as? JsonPrimitive)?.contentOrNull
        }.getOrNull()
        return "unreadable frame type=${type?.take(32) ?: "-"} length=${text.length}"
    }
}
