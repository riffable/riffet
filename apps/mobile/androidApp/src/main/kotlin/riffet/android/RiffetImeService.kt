package riffet.android

import android.content.Intent
import android.inputmethodservice.InputMethodService
import android.text.InputType
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext

/**
 * Minimal, privacy-safe IME fallback for CJK/Unicode and custom-widget text entry.
 *
 * Security & privacy invariants:
 * - Zero soft-keyboard UI (`onEvaluateInputViewShown() = false`, `onEvaluateFullscreenMode() = false`).
 * - Zero keylogging: never intercepts user key events and never logs editor contents.
 * - Rejects password/sensitive input types (`isPasswordInputType`).
 * - Accepts only an internal [ScreenActionGate.TypeToken] minted under `ScreenActionGate.lock`
 *   while `DeviceStop` is inactive.
 */
class RiffetImeService : InputMethodService() {

    private val _inputActive = MutableStateFlow(false)

    override fun onCreate() {
        super.onCreate()
        _instance.value = this
    }

    override fun onBindInput() {
        super.onBindInput()
        _instance.value = this
    }

    override fun onStartInput(attribute: EditorInfo?, restarting: Boolean) {
        super.onStartInput(attribute, restarting)
        _instance.value = this
        _inputActive.value = currentInputConnection != null
    }

    override fun onFinishInput() {
        _inputActive.value = false
        super.onFinishInput()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        clear()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        clear()
        super.onDestroy()
    }

    override fun onEvaluateInputViewShown(): Boolean = false

    override fun onEvaluateFullscreenMode(): Boolean = false

    private fun clear() {
        _inputActive.value = false
        _instance.compareAndSet(this, null)
    }

    internal suspend fun awaitInputActive() {
        _inputActive.first { it }
    }

    /**
     * Commits [text] to the focused editor on `Dispatchers.Main` if [token] is valid, matches the
     * focused editor's package, and the editor is not a password field. When [replace] is true,
     * deletes bounded surrounding text (up to [MAX_DELETE_PASSES] passes of [MAX_SURROUNDING_CHARS],
     * falling back to `selectAll` only when accepted) inside a batch edit before committing.
     */
    internal suspend fun commitAuthorizedText(
        token: ScreenActionGate.TypeToken,
        text: String,
        replace: Boolean = true,
    ): Boolean {
        if (!token.isValid()) return false
        return withContext(Dispatchers.Main) {
            val info = currentInputEditorInfo
            if (!token.matchesEditor(info?.packageName)) return@withContext false
            if (isPasswordInputType(info?.inputType ?: 0)) return@withContext false
            val ic = currentInputConnection ?: return@withContext false
            if (!token.consume()) return@withContext false
            runCatching {
                ic.beginBatchEdit()
                try {
                    if (replace) {
                        var cleared = false
                        for (pass in 0 until MAX_DELETE_PASSES) {
                            val before = ic.getTextBeforeCursor(MAX_SURROUNDING_CHARS, 0)
                            val after = ic.getTextAfterCursor(MAX_SURROUNDING_CHARS, 0)
                            if (before == null && after == null) {
                                cleared = ic.performContextMenuAction(android.R.id.selectAll)
                                break
                            }
                            val beforeLen = before?.length ?: 0
                            val afterLen = after?.length ?: 0
                            if (beforeLen == 0 && afterLen == 0) {
                                cleared = true
                                break
                            }
                            if (!ic.deleteSurroundingText(beforeLen, afterLen)) {
                                cleared = ic.performContextMenuAction(android.R.id.selectAll)
                                break
                            }
                            if (beforeLen < MAX_SURROUNDING_CHARS && afterLen < MAX_SURROUNDING_CHARS) {
                                cleared = true
                                break
                            }
                        }
                        if (!cleared) return@runCatching false
                    }
                    ic.commitText(text, 1)
                } finally {
                    ic.endBatchEdit()
                }
            }.getOrDefault(false)
        }
    }

    /**
     * Triggers the editor's submit action (`SEARCH`, `SEND`, `DONE`, or `GO`) on `Dispatchers.Main`,
     * falling back to `KEYCODE_ENTER` DOWN/UP when no matching action is configured or accepted.
     */
    internal suspend fun submitAuthorized(token: ScreenActionGate.TypeToken): Boolean {
        if (!token.isValid()) return false
        return withContext(Dispatchers.Main) {
            val info = currentInputEditorInfo
            if (!token.matchesEditor(info?.packageName)) return@withContext false
            if (isPasswordInputType(info?.inputType ?: 0)) return@withContext false
            val ic = currentInputConnection ?: return@withContext false
            if (!token.consume()) return@withContext false
            runCatching {
                val action = resolveSubmitAction(info?.imeOptions ?: 0)
                if (action != null && ic.performEditorAction(action)) {
                    true
                } else {
                    val down = ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
                    val up = ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
                    down && up
                }
            }.getOrDefault(false)
        }
    }

    companion object {
        private const val MAX_SURROUNDING_CHARS = 5000
        private const val MAX_DELETE_PASSES = 4

        private val _instance = MutableStateFlow<RiffetImeService?>(null)

        /** The bound IME service instance, or null while unbound. */
        val instance: StateFlow<RiffetImeService?> = _instance.asStateFlow()

        /** True when [RiffetImeService] is bound and attached to an active `InputConnection`. */
        fun isBoundAndActive(): Boolean = _instance.value?._inputActive?.value == true
    }
}

/**
 * Hard password/sensitive exclusion over Android [InputType] bitmasks.
 * Must check the class alongside variation because `TYPE_NUMBER_VARIATION_PASSWORD` (`0x10`)
 * shares the same numeric value as `TYPE_TEXT_VARIATION_URI` (`0x10`).
 */
internal fun isPasswordInputType(inputType: Int): Boolean {
    val inputClass = inputType and InputType.TYPE_MASK_CLASS
    val variation = inputType and InputType.TYPE_MASK_VARIATION
    return when (inputClass) {
        InputType.TYPE_CLASS_TEXT ->
            variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
                variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
                variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
        InputType.TYPE_CLASS_NUMBER ->
            variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
        else -> false
    }
}

/** Resolves an actionable submit IME option, or null if `KEYCODE_ENTER` should be sent instead. */
internal fun resolveSubmitAction(imeOptions: Int): Int? =
    when (val action = imeOptions and EditorInfo.IME_MASK_ACTION) {
        EditorInfo.IME_ACTION_SEARCH,
        EditorInfo.IME_ACTION_SEND,
        EditorInfo.IME_ACTION_DONE,
        EditorInfo.IME_ACTION_GO -> action
        else -> null
    }
