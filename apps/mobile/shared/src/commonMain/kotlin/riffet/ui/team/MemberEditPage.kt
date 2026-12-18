package riffet.ui.team

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.text.style.TextOverflow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.AgentMemberAvatarInput
import riffet.contracts.AgentMemberCapabilities
import riffet.contracts.AgentMemberCreate
import riffet.contracts.AgentMemberScope
import riffet.contracts.AgentMemberTarget
import riffet.contracts.Project
import riffet.contracts.TEAM_BUDGET_DEFAULT_DAILY_RUNS
import riffet.contracts.TEAM_BUDGET_MAX_DAILY_RUNS
import riffet.shared.RiffetApi
import riffet.shared.ToolGroups
import riffet.shared.assistantSettings
import riffet.shared.createTeamMember
import riffet.shared.isAssistant
import riffet.shared.updateTeamMember
import riffet.ui.agents.AgentGlyph
import riffet.ui.agents.agentName
import riffet.ui.design.GroupField
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.home.HomeConfigModelSheet
import riffet.ui.home.ProjectPickerSheet
import riffet.ui.home.homeConfigSummary
import riffet.ui.home.memberSettings
import riffet.ui.home.rememberMemberConfig
import riffet.ui.pickers.toolsSummary
import riffet.ui.settings.EditPage
import riffet.ui.settings.PageBanner
import riffet.ui.settings.SettingsChoiceRow
import riffet.ui.settings.SettingsFootnote
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.member_config_daily_runs_invalid
import riffet_mobile.shared.generated.resources.member_config_description
import riffet_mobile.shared.generated.resources.member_config_edit_title
import riffet_mobile.shared.generated.resources.member_config_name_required
import riffet_mobile.shared.generated.resources.member_config_project_required
import riffet_mobile.shared.generated.resources.member_config_tool_groups
import riffet_mobile.shared.generated.resources.settings_save
import riffet_mobile.shared.generated.resources.team_agent_model
import riffet_mobile.shared.generated.resources.team_create
import riffet_mobile.shared.generated.resources.team_mode_continuous
import riffet_mobile.shared.generated.resources.team_mode_fresh
import riffet_mobile.shared.generated.resources.team_name
import riffet_mobile.shared.generated.resources.team_new_member
import riffet_mobile.shared.generated.resources.team_project
import riffet_mobile.shared.generated.resources.team_role
import riffet_mobile.shared.generated.resources.team_role_footer
import riffet_mobile.shared.generated.resources.team_fact_scope
import riffet_mobile.shared.generated.resources.team_scope_global
import riffet_mobile.shared.generated.resources.team_scope_personal
import riffet_mobile.shared.generated.resources.team_scope_project
import riffet_mobile.shared.generated.resources.team_session_mode

/** Create uses the scope defaults. Editing starts from the member snapshot captured by the route. */
@Composable
internal fun MemberEditPage(
    store: SessionStore,
    api: RiffetApi?,
    onBack: () -> Unit,
    member: AgentMember? = null,
    onCreated: (AgentMember) -> Unit,
) {
    val list by store.list.collectAsState() // compose-pitfalls: allow pushed modal edit page
    val scope = rememberCoroutineScope()
    val colors = riffet.ui.theme.LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val editing = member != null

    var emoji by remember(member?.id) {
        mutableStateOf(member?.avatar?.takeIf { it.kind == "emoji" }?.value ?: MemberEmoji.first())
    }
    // 编辑时只有主动点选 emoji 才算改头像；图片头像在点选前原样保留。
    var emojiPicked by remember(member?.id) { mutableStateOf(false) }
    var name by remember(member?.id) { mutableStateOf(member?.name ?: "") }
    var role by remember { mutableStateOf("") }
    var description by remember(member?.id) { mutableStateOf(member?.description ?: "") }
    var scopeKind by remember(member?.id) { mutableStateOf(member?.scope?.kind ?: "personal") }
    // 只有 project 成员的绑定项目能进选择器；personal/global 的 projectId 是助理系统项目，不能当绑定项目。
    var projectId by remember(member?.id) {
        mutableStateOf(
            if (member?.scope?.kind == "project") {
                member.scope.projectIds?.firstOrNull() ?: member.projectId
            } else {
                null
            },
        )
    }
    var modeChoice by remember(member?.id) { mutableStateOf(member?.sessionMode) }
    var capabilities by remember(member?.id) {
        mutableStateOf(member?.capabilities ?: AgentMemberCapabilities())
    }
    var dispatch by remember(member?.id) { mutableStateOf(member?.dispatch ?: "edits") }
    var consolidation by remember(member?.id) { mutableStateOf(member?.memory?.consolidation ?: true) }
    var dailyRunsText by remember(member?.id) {
        mutableStateOf(
            member?.budget?.dailyRuns?.takeIf { it > 0 }?.toString()
                ?: TEAM_BUDGET_DEFAULT_DAILY_RUNS.toString(),
        )
    }
    var toolGroups by remember(member?.id) { mutableStateOf(ToolGroups.picks(member?.toolGroups)) }
    var targetTouched by remember(member?.id) { mutableStateOf(false) }

    var projectSheet by remember { mutableStateOf(false) }
    var modelSheet by remember { mutableStateOf(false) }
    var toolsSheet by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val failed = stringResource(Res.string.app_operation_failed)
    val nameRequired = stringResource(Res.string.member_config_name_required)
    val projectRequired = stringResource(Res.string.member_config_project_required)
    val runsInvalid = stringResource(Res.string.member_config_daily_runs_invalid, TEAM_BUDGET_MAX_DAILY_RUNS)

    val projects = remember(list.projects, list.objectServers) {
        // 团队配置属于入口服务器；合并列表里来自互联机器的项目不参与绑定。
        list.projects.filter {
            it.archivedAt == null && !it.isAssistant && it.system != "task-workspace" && it.worktree == null &&
                !list.objectServers.containsKey(it.id)
        }
    }
    // 新建时未显式选项目则落到第一个项目；编辑时只认真实选中的绑定项目，找不到（如已归档）保留 id 供保存。
    val project: Project? = projects.firstOrNull { it.id == projectId }
        ?: if (!editing && scopeKind == "project") projects.firstOrNull() else null
    val boundProjectId = project?.id ?: projectId
    fun selectScope(kind: String) {
        scopeKind = kind
        // 切到绑定项目而当前 id 不是可选代码项目时，落到第一个，与 web 的默认选择一致。
        if (kind == "project" && projects.none { it.id == projectId }) {
            projectId = projects.firstOrNull()?.id
        }
    }
    // Fresh by default for a project's member, which is a place to run things; continuous for the rest.
    val mode = modeChoice ?: if (scopeKind == "project") "fresh" else "continuous"

    // The catalog is read against the project the member would start in. Edit seeds it with the member's target.
    val config = rememberMemberConfig(api, member?.id ?: "new-member")
    val catalogProject = if (scopeKind == "project") {
        boundProjectId
    } else {
        member?.projectId
            ?: list.projects.firstOrNull { it.isAssistant && it.archivedAt == null && it.id !in list.objectServers }?.id
            ?: projects.firstOrNull()?.id
            ?: list.projects.firstOrNull { it.id !in list.objectServers }?.id
    }
    val settings = remember(list.settings, config.backends, member) {
        if (member != null) memberSettings(list.settings, member, null, config.backends)
        else assistantSettings(list.settings, config.backends, null)
    }
    LaunchedEffect(config, catalogProject, settings, list.backendRevision) {
        catalogProject?.let { config.sync(it, settings, list.backendRevision) }
    }

    val baselineToolGroups = remember(member) { ToolGroups.picks(member?.toolGroups) }
    val parsedRuns = dailyRunsText.trim().toIntOrNull()
    val runsValid = parsedRuns != null && parsedRuns in 1..TEAM_BUDGET_MAX_DAILY_RUNS
    val emojiPatch = when {
        !editing -> emoji
        !emojiPicked -> null
        emoji == member.avatar?.value -> null
        else -> emoji
    }
    val toolGroupsPatch = toolGroups.takeIf { it != baselineToolGroups }
    val targetPatch = if (targetTouched && member != null) {
        AgentMemberTarget(
            backendId = config.agent,
            profileId = config.profileId,
            model = config.model.takeIf { it.isNotBlank() },
            // 与 web 一致：完整目标带上原有 permissionMode，避免扩展把它清成 null。
            permissionMode = member.target?.permissionMode,
        )
    } else null
    val scopeDraft = AgentMemberScope(
        scopeKind,
        projectIds = if (scopeKind == "project") listOfNotNull(boundProjectId) else null,
    )
    // Keep a multi-project binding intact when the displayed first project did not change.
    val scopeValue = member?.scope?.takeIf {
        it.kind == scopeKind && (scopeKind != "project" || boundProjectId == (it.projectIds?.firstOrNull() ?: member.projectId))
    } ?: scopeDraft

    val dirty = if (!editing) {
        name.isNotBlank() || role.isNotBlank()
    } else {
        name.trim() != member.name ||
            description.trim() != member.description.orEmpty() ||
            emojiPatch != null ||
            scopeValue != member.scope ||
            mode != member.sessionMode ||
            (targetPatch != null && targetPatch != member.target) ||
            capabilities != member.capabilities ||
            dispatch != (member.dispatch ?: "edits") ||
            consolidation != member.memory.consolidation ||
            parsedRuns != member.budget.dailyRuns ||
            toolGroupsPatch != null
    }
    val canSave = if (!editing) {
        name.isNotBlank() && api != null && (scopeKind != "project" || project != null)
    } else {
        dirty && name.isNotBlank() && api != null && runsValid &&
            (scopeKind != "project" || boundProjectId != null)
    }

    fun save() {
        val client = api ?: return
        if (busy) return
        if (name.isBlank()) {
            error = nameRequired
            return
        }
        if (scopeKind == "project" && boundProjectId == null) {
            error = projectRequired
            return
        }
        if (member != null && !runsValid) {
            error = runsInvalid
            return
        }
        busy = true
        error = null
        scope.launch {
            try {
                val saved = if (member == null) {
                    client.createTeamMember(
                        AgentMemberCreate(
                            name = name.trim(),
                            avatar = AgentMemberAvatarInput("emoji", emoji),
                            instructions = role.trim().takeIf { it.isNotEmpty() },
                            scope = scopeValue,
                            sessionMode = mode,
                            target = AgentMemberTarget(
                                backendId = config.agent,
                                profileId = config.profileId,
                                model = config.model.takeIf { it.isNotBlank() },
                            ),
                        ),
                    )
                } else {
                    client.updateTeamMember(
                        member = member,
                        name = name,
                        description = description,
                        emoji = emojiPatch,
                        scope = scopeValue,
                        sessionMode = mode,
                        target = targetPatch,
                        capabilities = capabilities,
                        dispatch = dispatch,
                        consolidation = consolidation,
                        dailyRuns = checkNotNull(parsedRuns),
                        toolGroups = toolGroupsPatch,
                    )
                }
                store.applyTeamMember(saved)
                onCreated(saved)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                error = failure.message?.takeIf { it.isNotBlank() } ?: failed
            } finally {
                busy = false
            }
        }
    }

    EditPage(
        title = stringResource(if (editing) Res.string.member_config_edit_title else Res.string.team_new_member),
        onBack = onBack,
        dirty = dirty,
        busy = busy,
        onSave = ::save,
        canSave = canSave,
        saveLabel = stringResource(if (editing) Res.string.settings_save else Res.string.team_create),
    ) {
        error?.let { PageBanner(it, SettingsNoticeKind.ERROR) }
        MemberAvatarEditor(
            emoji = emoji,
            onEmojiChange = { option -> emoji = option; emojiPicked = true },
            original = member?.takeUnless { emojiPicked },
            selectedEmoji = if (editing && !emojiPicked) member.avatar?.value else emoji,
            enabled = !busy,
        )
        SettingsGroup("") {
            GroupField(
                value = name,
                onValueChange = { name = it.take(48) },
                placeholder = stringResource(Res.string.team_name),
                enabled = !busy,
            )
        }
        if (editing) {
            SettingsGroup("") {
                GroupField(
                    value = description,
                    onValueChange = { description = it.take(300) },
                    placeholder = stringResource(Res.string.member_config_description),
                    singleLine = false,
                    minLines = 2,
                    enabled = !busy,
                )
            }
        } else {
            SettingsGroup("") {
                GroupField(
                    value = role,
                    onValueChange = { role = it },
                    placeholder = stringResource(Res.string.team_role),
                    singleLine = false,
                    minLines = 4,
                    enabled = !busy,
                )
            }
            SettingsFootnote(stringResource(Res.string.team_role_footer))
        }
        SettingsGroup("") {
            SettingsChoiceRow(
                title = stringResource(Res.string.team_fact_scope),
                options = listOf(
                    "personal" to stringResource(Res.string.team_scope_personal),
                    "project" to stringResource(Res.string.team_scope_project),
                    "global" to stringResource(Res.string.team_scope_global),
                ),
                value = scopeKind, enabled = !busy,
                onSelect = { selectScope(it) },
            )
            if (scopeKind == "project") GroupRow(
                title = stringResource(Res.string.team_project),
                value = project?.name ?: list.projects.firstOrNull { it.id == projectId }?.name,
                chevron = true, enabled = !busy,
                onClick = { projectSheet = true },
            )
            SettingsChoiceRow(
                title = stringResource(Res.string.team_session_mode),
                options = listOf("continuous" to stringResource(Res.string.team_mode_continuous), "fresh" to stringResource(Res.string.team_mode_fresh)),
                value = mode, enabled = !busy,
                onSelect = { modeChoice = it },
            )
            // The summary (model, effort, profile) runs long: under the title rather than squeezing it. The agent
            // mark and name sit at the end so the card's dividers keep one inset.
            val agentEnabled = !busy && catalogProject != null
            val agentLabel = agentName(config.agent)
            val agentTextColor = if (agentEnabled) colors.fg3 else LocalRiffetSurfaces.current.disabledContent
            GroupRow(
                title = stringResource(Res.string.team_agent_model),
                subtitle = homeConfigSummary(config),
                trailing = {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
                    ) {
                        AgentGlyph(config.agent, size = metrics.smallIconSize)
                        Text(
                            text = agentLabel,
                            style = LocalRiffetTypography.current.bodySmall,
                            color = agentTextColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                },
                chevron = true,
                enabled = agentEnabled,
                onClick = { modelSheet = true },
            )
            if (editing) {
                MemberConfigDailyRunsRow(
                    text = dailyRunsText,
                    enabled = !busy,
                    max = TEAM_BUDGET_MAX_DAILY_RUNS,
                    onTextChange = { dailyRunsText = it },
                )
            }
        }
        if (editing) {
            MemberConfigCapabilitiesSection(
                capabilities = capabilities,
                dispatch = dispatch,
                projectScope = scopeKind == "project",
                enabled = !busy,
                onCapabilitiesChange = { capabilities = it },
                onDispatchChange = { dispatch = it },
            )
            MemberConfigConsolidationRow(
                consolidation = consolidation,
                enabled = !busy,
                onConsolidationChange = { consolidation = it },
            )
            SettingsGroup("") {
                GroupRow(
                    title = stringResource(Res.string.member_config_tool_groups),
                    value = toolsSummary(toolGroups),
                    chevron = true,
                    enabled = !busy,
                    onClick = { toolsSheet = true },
                )
            }
        }
    }

    if (projectSheet) ProjectPickerSheet(
        projects = projects, selectedId = project?.id,
        onSelect = { picked ->
            if (picked != null) projectId = picked.id
        },
        onDismiss = { projectSheet = false },
    )
    if (modelSheet && catalogProject != null) {
        HomeConfigModelSheet(
            config, catalogProject, settings,
            onDismiss = { modelSheet = false },
            onUserChange = { targetTouched = true },
        )
    }
    if (toolsSheet) {
        MemberConfigToolsSheet(
            api = api,
            value = toolGroups,
            servers = list.servers,
            linkedStatus = list.linkedStatus,
            onChange = { toolGroups = it },
            onDismiss = { toolsSheet = false },
        )
    }
}
