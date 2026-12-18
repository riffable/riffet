package riffet.ui.settings

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMemberUserProfile
import riffet.shared.RiffetApi
import riffet.shared.saveTeamUserProfile
import riffet.shared.teamUserProfile
import riffet.ui.design.GroupField
import riffet.ui.page.LocalPageBack
import riffet_mobile.shared.generated.resources.*

/** The owner's USER.md is shared by all members of the entry server. */
@Composable
internal fun TeamProfilePage(api: RiffetApi, onBack: () -> Unit) = key(api) {
    val scope = rememberCoroutineScope()
    val pageBack = LocalPageBack.current
    var profile by remember { mutableStateOf<AgentMemberUserProfile?>(null) }
    var draft by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val failed = stringResource(Res.string.app_operation_failed)
    val dirty = profile != null && draft != profile?.text
    val length = draft.trim().length

    fun request(save: Boolean) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                val saved = if (save) api.saveTeamUserProfile(draft) else api.teamUserProfile()
                profile = saved
                draft = saved.text
                if (save) pageBack?.leaveConfirmed() ?: onBack()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                error = failure.message?.takeIf(String::isNotBlank) ?: failed
            } finally {
                busy = false
            }
        }
    }
    LaunchedEffect(api) { request(false) }

    EditPage(
        title = stringResource(Res.string.team_user_profile), onBack = onBack, dirty = dirty,
        busy = busy, canSave = dirty && length <= (profile?.maxChars ?: 0), onSave = { request(true) },
    ) {
        error?.let { PageBanner(it, SettingsNoticeKind.ERROR) }
        val current = profile
        if (current != null) {
            SettingsGroup("") {
                GroupField(value = draft, onValueChange = { draft = it }, enabled = !busy,
                    mono = true, singleLine = false, minLines = 6)
            }
            SettingsFootnote(stringResource(Res.string.team_user_profile_scope))
            SettingsFootnote("$length/${current.maxChars}")
        } else if (error != null) {
            SettingsGroup("") {
                SettingsActionRow(stringResource(Res.string.settings_retry), onClick = { request(false) })
            }
        }
    }
}
