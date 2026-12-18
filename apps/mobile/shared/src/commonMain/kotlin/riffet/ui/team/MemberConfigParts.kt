package riffet.ui.team

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.AgentMemberCapabilities
import riffet.contracts.LinkedServerStatus
import riffet.contracts.ServerInfo
import riffet.shared.RiffetApi
import riffet.ui.design.GroupField
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.pickers.PickerSheet
import riffet.ui.pickers.ToolsPickerPage
import riffet.ui.pickers.rememberPluginToolGroups
import riffet.ui.pickers.rememberToolDevices
import riffet.ui.settings.SettingsChoiceRow
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsRow
import riffet.ui.settings.SettingsSwitchRow
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.member_config_consolidation
import riffet_mobile.shared.generated.resources.member_config_consolidation_desc
import riffet_mobile.shared.generated.resources.member_config_daily_runs
import riffet_mobile.shared.generated.resources.member_config_daily_runs_hint
import riffet_mobile.shared.generated.resources.member_config_delegations
import riffet_mobile.shared.generated.resources.member_config_delegations_desc
import riffet_mobile.shared.generated.resources.member_config_dispatch
import riffet_mobile.shared.generated.resources.member_config_dispatch_all
import riffet_mobile.shared.generated.resources.member_config_dispatch_edits
import riffet_mobile.shared.generated.resources.member_config_orchestrate
import riffet_mobile.shared.generated.resources.member_config_orchestrate_desc
import riffet_mobile.shared.generated.resources.member_config_workbench_admin
import riffet_mobile.shared.generated.resources.member_config_workbench_admin_desc
import riffet_mobile.shared.generated.resources.member_config_workspace
import riffet_mobile.shared.generated.resources.team_avatar

/** The emoji choices the new-member page has always offered; an emoji saved from elsewhere still shows as itself. */
internal val MemberEmoji = listOf("🙂", "🤖", "💻", "🛠️", "📦", "🔍", "📈", "📚", "🧪", "🎨", "📝", "🧭", "🚀", "🧠", "🦉", "🐴")

/**
 * Avatar picker shared by the new-member and edit pages. [original] is the edit snapshot:
 * until an emoji is explicitly picked the picture stays on screen and the save sends no avatar change.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MemberAvatarEditor(
    emoji: String,
    onEmojiChange: (String) -> Unit,
    original: AgentMember? = null,
    /** Grid highlight; null when the snapshot has no emoji. */
    selectedEmoji: String? = emoji,
    enabled: Boolean = true,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    var picking by remember { mutableStateOf(false) }
    val avatarLabel = stringResource(Res.string.team_avatar)
    Box(Modifier.fillMaxWidth().padding(top = metrics.controlInset), contentAlignment = Alignment.Center) {
        Box(
            Modifier.size(80.dp).clip(CircleShape).background(colors.bgActive).clickable(
                enabled = enabled,
                role = Role.Button,
                onClickLabel = avatarLabel,
            ) { picking = !picking },
            contentAlignment = Alignment.Center,
        ) {
            if (original != null) {
                MemberAvatar(original, 80.dp)
            } else {
                Text(emoji, style = LocalRiffetTypography.current.headline.copy(fontSize = 40.sp, lineHeight = 48.sp))
            }
        }
    }
    if (picking) SettingsGroup("") {
        FlowRow(
            Modifier.fillMaxWidth().padding(metrics.controlInset),
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        ) {
            MemberEmoji.forEach { option ->
                Box(
                    Modifier.size(metrics.controlHeight).clip(CircleShape)
                        .background(if (option == selectedEmoji) colors.bgActive else androidx.compose.ui.graphics.Color.Transparent)
                        .clickable(role = Role.Button) {
                            onEmojiChange(option)
                            picking = false
                        },
                    contentAlignment = Alignment.Center,
                ) { Text(option, style = LocalRiffetTypography.current.headline) }
            }
        }
    }
}

/**
 * The four capability switches and the dispatch choice the web dialog keeps under 能力. Workspace applies to
 * project-scoped members only, matching the web row; its saved value is still carried untouched for other scopes.
 */
@Composable
internal fun MemberConfigCapabilitiesSection(
    capabilities: AgentMemberCapabilities,
    dispatch: String,
    projectScope: Boolean,
    enabled: Boolean,
    onCapabilitiesChange: (AgentMemberCapabilities) -> Unit,
    onDispatchChange: (String) -> Unit,
) {
    SettingsGroup("") {
        if (projectScope) {
            SettingsSwitchRow(
                title = stringResource(Res.string.member_config_workspace),
                checked = capabilities.workspace,
                enabled = enabled,
                onCheckedChange = { onCapabilitiesChange(capabilities.copy(workspace = it)) },
            )
        }
        SettingsSwitchRow(
            title = stringResource(Res.string.member_config_orchestrate),
            description = stringResource(Res.string.member_config_orchestrate_desc),
            checked = capabilities.orchestrate,
            enabled = enabled,
            onCheckedChange = { onCapabilitiesChange(capabilities.copy(orchestrate = it)) },
        )
        if (capabilities.orchestrate) {
            SettingsChoiceRow(
                title = stringResource(Res.string.member_config_dispatch),
                options = listOf(
                    "edits" to stringResource(Res.string.member_config_dispatch_edits),
                    "all" to stringResource(Res.string.member_config_dispatch_all),
                ),
                value = dispatch,
                enabled = enabled,
                onSelect = onDispatchChange,
            )
        }
        SettingsSwitchRow(
            title = stringResource(Res.string.member_config_delegations),
            description = stringResource(Res.string.member_config_delegations_desc),
            checked = capabilities.delegations,
            enabled = enabled,
            onCheckedChange = { onCapabilitiesChange(capabilities.copy(delegations = it)) },
        )
        SettingsSwitchRow(
            title = stringResource(Res.string.member_config_workbench_admin),
            description = stringResource(Res.string.member_config_workbench_admin_desc),
            checked = capabilities.workbenchAdmin,
            enabled = enabled,
            onCheckedChange = { onCapabilitiesChange(capabilities.copy(workbenchAdmin = it)) },
        )
    }
}

/** Memory consolidation switch; the timing line is the only thing the title does not say. */
@Composable
internal fun MemberConfigConsolidationRow(
    consolidation: Boolean,
    enabled: Boolean,
    onConsolidationChange: (Boolean) -> Unit,
) {
    SettingsGroup("") {
        SettingsSwitchRow(
            title = stringResource(Res.string.member_config_consolidation),
            description = stringResource(Res.string.member_config_consolidation_desc),
            checked = consolidation,
            enabled = enabled,
            onCheckedChange = onConsolidationChange,
        )
    }
}

/** The daily run cap as a compact numeric field with the allowed range under the title. */
@Composable
internal fun MemberConfigDailyRunsRow(
    text: String,
    enabled: Boolean,
    max: Int,
    onTextChange: (String) -> Unit,
) {
    SettingsRow(
        title = stringResource(Res.string.member_config_daily_runs),
        description = stringResource(Res.string.member_config_daily_runs_hint, max),
        control = {
            GroupField(
                value = text,
                onValueChange = { next -> onTextChange(next.filter(Char::isDigit).take(3)) },
                enabled = enabled,
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                modifier = Modifier.width(96.dp),
            )
        },
    )
}

/**
 * The existing tools picker (phones, plugins, linked machines, Agent and conversation groups) as a sheet.
 * It reads its device/plugin lists only while open; the caller owns [value] and the unchanged-vs-patch decision.
 */
@Composable
internal fun MemberConfigToolsSheet(
    api: RiffetApi?,
    value: List<String>,
    servers: List<ServerInfo>,
    linkedStatus: Map<String, LinkedServerStatus>,
    onChange: (List<String>) -> Unit,
    onDismiss: () -> Unit,
) {
    val devices = rememberToolDevices(api, enabled = true)
    val plugins = rememberPluginToolGroups(api, enabled = true, value = value)
    PickerSheet(page = Unit, onDismiss = onDismiss, depth = { 0 }) {
        ToolsPickerPage(
            value = value,
            devices = devices,
            plugins = plugins,
            servers = servers,
            linkedStatus = linkedStatus,
            agents = true,
            allowServers = true,
            onChange = onChange,
        )
    }
}
