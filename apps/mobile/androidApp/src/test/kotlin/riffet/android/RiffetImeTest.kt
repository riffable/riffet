package riffet.android

import android.text.InputType
import android.view.inputmethod.EditorInfo
import riffet.shared.DeviceStop
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RiffetImeTest {

    // ---- Password InputType exclusion ----------------------------------------------------------

    @Test
    fun passwordInputTypesAreRejected() {
        assertTrue(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD))
        assertTrue(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD))
        assertTrue(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD))
        assertTrue(isPasswordInputType(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD))
        // Extra text flags must not mask password variations.
        assertTrue(
            isPasswordInputType(
                InputType.TYPE_CLASS_TEXT or
                    InputType.TYPE_TEXT_VARIATION_PASSWORD or
                    InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or
                    InputType.TYPE_TEXT_FLAG_MULTI_LINE,
            ),
        )
        assertTrue(
            isPasswordInputType(
                InputType.TYPE_CLASS_NUMBER or
                    InputType.TYPE_NUMBER_VARIATION_PASSWORD or
                    InputType.TYPE_NUMBER_FLAG_SIGNED,
            ),
        )
    }

    @Test
    fun nonPasswordInputTypesAreAllowed() {
        assertFalse(isPasswordInputType(InputType.TYPE_NULL))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_TEXT))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_NORMAL))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_FILTER))
        // TYPE_TEXT_VARIATION_URI (0x10) shares bits with TYPE_NUMBER_VARIATION_PASSWORD (0x10) but differs in class.
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE))
        assertFalse(
            isPasswordInputType(
                InputType.TYPE_CLASS_TEXT or
                    InputType.TYPE_TEXT_FLAG_MULTI_LINE or
                    InputType.TYPE_TEXT_FLAG_CAP_SENTENCES,
            ),
        )
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_NUMBER))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL))
        assertFalse(isPasswordInputType(InputType.TYPE_CLASS_PHONE))
    }

    // ---- Submit IME action resolution ----------------------------------------------------------

    @Test
    fun resolveSubmitActionMatchesSupportedActionsOnly() {
        assertEquals(EditorInfo.IME_ACTION_SEARCH, resolveSubmitAction(EditorInfo.IME_ACTION_SEARCH))
        assertEquals(EditorInfo.IME_ACTION_SEND, resolveSubmitAction(EditorInfo.IME_ACTION_SEND))
        assertEquals(EditorInfo.IME_ACTION_DONE, resolveSubmitAction(EditorInfo.IME_ACTION_DONE))
        assertEquals(EditorInfo.IME_ACTION_GO, resolveSubmitAction(EditorInfo.IME_ACTION_GO))
        assertEquals(
            EditorInfo.IME_ACTION_SEARCH,
            resolveSubmitAction(EditorInfo.IME_ACTION_SEARCH or EditorInfo.IME_FLAG_NO_EXTRACT_UI),
        )
        assertNull(resolveSubmitAction(EditorInfo.IME_ACTION_NEXT))
        assertNull(resolveSubmitAction(EditorInfo.IME_ACTION_NONE))
        assertNull(resolveSubmitAction(EditorInfo.IME_ACTION_UNSPECIFIED))
        assertNull(resolveSubmitAction(0))
    }

    // ---- RiffetImeControl setting parsing helpers ----------------------------------------------

    @Test
    fun enabledSettingMatchesSingleAndMultiImeLists() {
        val target = "io.github.riffable.android/riffet.android.RiffetImeService"
        assertTrue(isImeEnabledInSetting(target, target))
        assertTrue(
            isImeEnabledInSetting(
                "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME:$target:com.other/.Ime",
                target,
            ),
        )
        // Subtype suffix (;hash) is stripped before comparison.
        assertTrue(
            isImeEnabledInSetting(
                "com.gboard/.LatinIME;123:$target;98765",
                target,
            ),
        )
        assertFalse(
            isImeEnabledInSetting(
                "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME",
                target,
            ),
        )
    }

    @Test
    fun enabledAndDefaultSettingsMatchShortAndFullComponentNames() {
        val shortName = "io.github.riffable.android/.RiffetImeService"
        val fullName = "io.github.riffable.android/io.github.riffable.android.RiffetImeService"
        val nestedShort = "com.example/.ime.RiffetImeService"
        val nestedFull = "com.example/com.example.ime.RiffetImeService"

        assertTrue(isImeEnabledInSetting(fullName, shortName))
        assertTrue(isImeEnabledInSetting(shortName, fullName))
        assertTrue(isImeEnabledInSetting("com.other/.Ime:$nestedShort", nestedFull))
        assertTrue(isImeDefaultInSetting(fullName, shortName))
        assertTrue(isImeDefaultInSetting(shortName, fullName))
        assertTrue(isImeDefaultInSetting(nestedShort, nestedFull))
        assertTrue(isImeDefaultInSetting("$nestedFull;42", nestedShort))
        assertFalse(isImeDefaultInSetting("com.other/.Ime", shortName))
    }

    @Test
    fun emptyNullAndMalformedSettingsReturnFalse() {
        val target = "io.github.riffable.android/riffet.android.RiffetImeService"
        assertFalse(isImeEnabledInSetting(null, target))
        assertFalse(isImeEnabledInSetting("", target))
        assertFalse(isImeEnabledInSetting("   :  ", target))
        assertFalse(isImeEnabledInSetting("malformed-no-slash", target))
        assertFalse(isImeEnabledInSetting("/onlyClass", target))
        assertFalse(isImeEnabledInSetting("onlyPkg/", target))
        assertFalse(isImeDefaultInSetting(null, target))
        assertFalse(isImeDefaultInSetting("", target))
        assertFalse(isImeDefaultInSetting("   ", target))
        assertFalse(isImeDefaultInSetting("no-slash", target))
        assertNull(canonicalComponentName(null))
        assertNull(canonicalComponentName(""))
        assertNull(canonicalComponentName("no-slash"))
        assertNull(canonicalComponentName("/Cls"))
        assertNull(canonicalComponentName("pkg/"))
    }

    // ---- TypeToken expiry, consumption & DeviceStop revocation ---------------------------------

    @Test
    fun typeTokenExpiresAfterTtlAndRejectsBackwardsClock() {
        var now = 100_000L
        val token = ScreenActionGate.TypeToken(issuedAtMs = now, ttlMs = 5_000L, clockMs = { now })

        assertTrue(token.isValid())
        now = 105_000L
        assertTrue(token.isValid())
        now = 105_001L
        assertFalse(token.isValid())
        assertFalse(token.consume())

        now = 99_999L
        assertFalse(token.isValid())
        assertFalse(token.consume())
    }

    @Test
    fun typeTokenIsSingleUseAndRevocable() {
        val now = 200_000L
        val singleUse = ScreenActionGate.TypeToken(issuedAtMs = now, ttlMs = 5_000L, clockMs = { now })
        assertTrue(singleUse.isValid())
        assertTrue(singleUse.consume())
        assertFalse(singleUse.isValid())
        assertFalse(singleUse.consume())

        val revocable = ScreenActionGate.TypeToken(issuedAtMs = now, ttlMs = 5_000L, clockMs = { now })
        assertTrue(revocable.isValid())
        revocable.revoke()
        assertFalse(revocable.isValid())
        assertFalse(revocable.consume())
    }

    @Test
    fun typeTokenIsInvalidWhileDeviceStopIsActive() {
        // Use small synthetic timestamps far in the past so real-clock DeviceStop.active() stays false.
        var now = 10_000L
        val token = ScreenActionGate.TypeToken(issuedAtMs = now, ttlMs = 5_000L, clockMs = { now })
        try {
            DeviceStop.stop(now = -DeviceStop.HOLD_MILLIS)
            assertTrue(token.isValid())

            DeviceStop.stop(now = 10_000L)
            now = 10_500L
            assertFalse(token.isValid())
            assertFalse(token.consume())
        } finally {
            DeviceStop.stop(now = -DeviceStop.HOLD_MILLIS)
        }
    }

    @Test
    fun typeTokenRequiresExactAuthorizedEditorPackage() {
        val now = 300_000L
        val bound = ScreenActionGate.TypeToken(issuedAtMs = now, targetPackage = "com.example.notes", clockMs = { now })
        assertTrue(bound.matchesEditor("com.example.notes"))
        assertFalse(bound.matchesEditor("com.example.other"))
        assertFalse(bound.matchesEditor(null))

        val unbound = ScreenActionGate.TypeToken(issuedAtMs = now, targetPackage = null, clockMs = { now })
        assertFalse(unbound.matchesEditor("com.example.notes"))
        assertFalse(unbound.matchesEditor(null))
    }
}
