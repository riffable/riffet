package riffet.ui.settings

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import org.jetbrains.compose.resources.stringResource
import kotlinx.coroutines.launch
import riffet.contracts.AssistantPack
import riffet.contracts.AssistantRunUsage
import riffet.contracts.ModelInfo
import riffet.ui.design.ConfirmDialog
import riffet.shared.RiffetApi
import riffet.shared.teamRunUsage
import riffet.stats.compactCount
import riffet.ui.assistant.AssistantSetup
import riffet.ui.assistant.AssistantSheet
import riffet.ui.assistant.AssistantSheets
import riffet_mobile.shared.generated.resources.*

/** 团队: the capability packs shared by every member and the delegations members follow. */
@Composable
internal fun AssistantSettingsSection(api: RiffetApi, onProfile: () -> Unit) {
    val scope = rememberCoroutineScope()
    val setup = remember(api) { AssistantSetup(api, scope) }
    var sheet by remember { mutableStateOf<AssistantSheet?>(null) }
    var usage by remember(api) { mutableStateOf<AssistantRunUsage?>(null) }
    LaunchedEffect(api) {
        try { usage = api.teamRunUsage() } catch (cancellation: CancellationException) { throw cancellation } catch (_: Throwable) { }
    }
    LaunchedEffect(setup, sheet) { if (sheet == null) setup.load() }
    LaunchedEffect(setup) { setup.loadPacks() }
    var packBusy by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<AssistantPack?>(null) }
    fun setPack(id: String, on: Boolean) {
        packBusy = true
        scope.launch {
            try { setup.setPack(id, on) } catch (cancellation: CancellationException) { throw cancellation } catch (_: Throwable) { setup.loadPacks() } finally { packBusy = false }
        }
    }

    @Composable fun spent(job: String): String? {
        val read = usage ?: return null
        val row = read.jobs.firstOrNull { it.job == job }?.takeIf { it.runs > 0 } ?: return null
        return stringResource(Res.string.assistant_usage, read.days, row.runs, compactCount(row.tokens.toDouble()))
    }

    val activeDelegations = setup.delegations?.count { it.state == "active" }

    SettingsGroup("") {
        SettingsNavigationRow(stringResource(Res.string.team_user_profile), "", onClick = onProfile)
    }
    val packs = setup.packs.orEmpty()
    if (packs.isNotEmpty()) {
        SettingsGroup(stringResource(Res.string.assistant_packs)) {
            packs.forEach { pack ->
                SettingsSwitchRow(
                    title = pack.title, description = pack.description,
                    checked = pack.installed, enabled = !packBusy,
                    onCheckedChange = { on -> if (!on && !pack.builtIn) removing = pack else setPack(pack.id, on) },
                )
            }
        }
        SettingsFootnote(stringResource(Res.string.assistant_packs_note))
    }
    SettingsGroup("") {
        SettingsNavigationRow(
            stringResource(Res.string.assistant_delegations),
            spent("delegation") ?: activeDelegations?.let { stringResource(Res.string.assistant_delegations_active, it) }.orEmpty(),
        ) { sheet = AssistantSheet.DELEGATIONS }
    }
    AssistantSheets(setup, sheet) { sheet = null }
    removing?.let { pack ->
        ConfirmDialog(
            title = stringResource(Res.string.assistant_pack_remove_title, pack.title),
            message = stringResource(Res.string.assistant_pack_remove_message),
            confirmLabel = stringResource(Res.string.assistant_pack_remove), danger = true,
            onConfirm = { removing = null; setPack(pack.id, false) },
            onDismiss = { removing = null },
        )
    }
}

internal data class ModelRead(
    val models: List<ModelInfo> = emptyList(),
    val available: Boolean = true,
    val reason: String? = null,
    val error: String? = null,
    val loading: Boolean = false,
)
