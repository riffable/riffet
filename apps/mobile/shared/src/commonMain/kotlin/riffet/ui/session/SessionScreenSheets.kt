package riffet.ui.session

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.LinkedServerStatus
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeContext
import riffet.contracts.Project
import riffet.contracts.ServerInfo
import riffet.contracts.Session
import riffet.shared.AppPreferences
import riffet.shared.PluginToolGroup
import riffet.shared.PreferenceKeys
import riffet.shared.PublicDevice
import riffet.shared.RiffetApi
import riffet.shared.SessionUpdate
import riffet.shared.ToolGroups
import riffet.ui.composer.compactPrompt
import riffet.ui.design.AlertDialog
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.RiffetTextButton as TextButton
import riffet.ui.design.RiffetTextField as OutlinedTextField
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.TabletopInputModal
import riffet.ui.pickers.ApprovalPickerPage
import riffet.ui.pickers.ContextBreakdownSheet
import riffet.ui.pickers.ExtensionsPick
import riffet.ui.pickers.ModePickerPage
import riffet.ui.pickers.ModelPickerGroup
import riffet.ui.pickers.ModelPickerPages
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.PickerSheet
import riffet.ui.pickers.SendSettingRow
import riffet.ui.pickers.SendSettingsPage
import riffet.ui.pickers.ToolsPickerPage
import riffet.ui.pickers.optionLabelOf
import riffet.ui.pickers.toolsSummary
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.SessionStore
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.confirm_restart_session_title
import riffet_mobile.shared.generated.resources.pickers_approval_title
import riffet_mobile.shared.generated.resources.pickers_catalog_failed
import riffet_mobile.shared.generated.resources.pickers_retry
import riffet_mobile.shared.generated.resources.pickers_tools_next_launch
import riffet_mobile.shared.generated.resources.pickers_tools_title
import riffet_mobile.shared.generated.resources.session_cancel
import riffet_mobile.shared.generated.resources.session_last_change_failed
import riffet_mobile.shared.generated.resources.session_mode
import riffet_mobile.shared.generated.resources.session_not_set
import riffet_mobile.shared.generated.resources.session_permission
import riffet_mobile.shared.generated.resources.session_profile_restart
import riffet_mobile.shared.generated.resources.session_profile_restart_effect
import riffet_mobile.shared.generated.resources.session_rename_session
import riffet_mobile.shared.generated.resources.session_restore
import riffet_mobile.shared.generated.resources.session_save
import riffet_mobile.shared.generated.resources.session_title

/** The pages of the composer's one sheet, by depth: the model panel, its 更多设置, and what those rows open. */
internal enum class SessionSheet { Model, Settings, Mode, Approval, Tools }

/** The one rename dialog, shared by the details drawer and the list row menu. */
@Composable
fun RenameSessionDialog(initial: String, onDismiss: () -> Unit, onConfirm: (String) -> Unit) {
    var text by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(text = stringResource(Res.string.session_rename_session)) },
        text = {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                singleLine = true,
                label = { Text(text = stringResource(Res.string.session_title)) },
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            TextButton(onClick = { onConfirm(text.trim()) }, enabled = text.isNotBlank()) { Text(text = stringResource(Res.string.session_save)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(text = stringResource(Res.string.session_cancel)) }
        },
    )
}

@Composable
internal fun ProfileRestartConfirmDialog(
    sessionTitle: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    ConfirmDialog(
        title = stringResource(Res.string.confirm_restart_session_title, sessionTitle),
        message = stringResource(Res.string.session_profile_restart_effect),
        confirmLabel = stringResource(Res.string.session_profile_restart),
        danger = true,
        onDismiss = onDismiss,
        onConfirm = onConfirm,
    )
}

@Composable
internal fun SessionPickerSheet(
    page: SessionSheet,
    toolsFromSettings: Boolean,
    modelAnchor: PickerAnchor?,
    current: Session,
    intended: Session,
    quickChat: Boolean,
    remoteSession: Boolean,
    ownerId: String?,
    project: Project?,
    preferences: AppPreferences?,
    api: RiffetApi?,
    store: SessionStore,
    controller: SessionDetailController?,
    detail: SessionDetailState?,
    capabilities: NativeBackendCapabilities?,
    context: NativeContext?,
    providerGroups: List<ModelPickerGroup>,
    writeBlocked: String?,
    writeBusy: Boolean,
    currentApprovalLabel: String?,
    toolsShown: Boolean,
    toolGroups: List<String>,
    activeDevices: List<PublicDevice>?,
    activePlugins: List<PluginToolGroup>?,
    activeServers: List<ServerInfo>,
    linkedStatus: Map<String, LinkedServerStatus>,
    callsOffered: Boolean,
    allowServers: Boolean,
    extensions: ExtensionsPick?,
    extensionsOff: List<String>,
    onSelectSheet: (SessionSheet?) -> Unit,
    onOpenToolsFromSettings: () -> Unit,
    onOpenContext: () -> Unit,
) {
    // The model panel is the root; 更多设置 opens the rest a level down, and each of those a level further.
    TabletopInputModal {
        PickerSheet(
            page = page,
            onDismiss = { onSelectSheet(null) },
            depth = { if (it == SessionSheet.Tools && !toolsFromSettings) 0 else it.ordinal },
            anchor = modelAnchor,
            embedAnchored = true,
        ) { shown ->
            when (shown) {
                SessionSheet.Settings -> {
                    // One notice, the most actionable first: a failed restore, why writes are blocked, then a
                    // catalog that could not be read. Each carries its one safe remedy.
                    val archived = current.archivedAt != null
                    val restore = if (archived && controller != null && detail?.actionBusy != true) {
                        stringResource(Res.string.session_restore) to { controller.update(SessionUpdate(archived = false)) }
                    } else {
                        null
                    }
                    val changeError = detail?.error?.takeIf { archived }
                    val catalogError = detail?.catalogError?.takeIf { writeBlocked == null }
                    SendSettingsPage(
                        notice = when {
                            changeError != null -> stringResource(Res.string.session_last_change_failed, changeError)
                            writeBlocked != null -> writeBlocked
                            catalogError != null -> stringResource(Res.string.pickers_catalog_failed, catalogError)
                            else -> null
                        },
                        noticeKind = if (changeError != null || (writeBlocked == null && catalogError != null)) SettingsNoticeKind.ERROR else SettingsNoticeKind.INFO,
                        noticeAction = when {
                            changeError != null || writeBlocked != null -> restore
                            catalogError != null && controller != null -> stringResource(Res.string.pickers_retry) to {
                                controller.retryCatalog(current.agent ?: "cursor", current.backendProfileId, current.projectId)
                            }
                            else -> null
                        },
                        context = context.takeUnless { quickChat },
                        // The breakdown is a sheet of its own (it has no page form), so this one steps aside for it.
                        onOpenContext = onOpenContext,
                        onBack = if (detail != null) ({ onSelectSheet(SessionSheet.Model) }) else null,
                        rows = buildList {
                            // A quick chat can switch between 对话 and its presets; only a backend with a single
                            // mode has nothing to offer.
                            capabilities?.modes?.takeIf { modes -> if (quickChat) modes.size > 1 else modes.isNotEmpty() }?.let { modes ->
                                add(
                                    SendSettingRow(
                                        label = stringResource(Res.string.session_mode),
                                        value = optionLabelOf(modes, intended.mode, stringResource(Res.string.session_mode)),
                                        enabled = writeBlocked == null && !writeBusy,
                                    ) { onSelectSheet(SessionSheet.Mode) },
                                )
                            }
                            if (!quickChat) {
                                capabilities?.permissions?.takeIf { it.isNotEmpty() }?.let {
                                    add(
                                        SendSettingRow(
                                            label = stringResource(Res.string.session_permission),
                                            value = currentApprovalLabel ?: stringResource(Res.string.session_not_set),
                                            enabled = writeBlocked == null && !writeBusy,
                                        ) { onSelectSheet(SessionSheet.Approval) },
                                    )
                                }
                            }
                            if (toolsShown) {
                                add(
                                    SendSettingRow(
                                        label = stringResource(Res.string.pickers_tools_title),
                                        value = toolsSummary(toolGroups, if (extensions != null) extensionsOff else emptyList(), switches = extensions != null),
                                        icon = RiffetIcons.Puzzle,
                                        enabled = writeBlocked == null,
                                    ) { onOpenToolsFromSettings() },
                                )
                            }
                        },
                    )
                }

                SessionSheet.Model -> if (controller != null && detail != null) {
                    ModelPickerPages(
                        catalog = detail.catalog,
                        catalogLoading = detail.catalogLoading,
                        catalogError = detail.catalogError,
                        // The newest pick, not the session: a parameter changed while the last write is still in
                        // flight must build on it, or the earlier change is overwritten.
                        selection = intended.model ?: "",
                        disabledReason = writeBlocked ?: "".takeIf { writeBusy },
                        onSelect = { controller.setModel(it) },
                        // Fast / Max / the thinking level keep the sheet open, as the web's `onParamChange` does.
                        onParamChange = { controller.setModel(it) },
                        // A quick chat leaves out only its mode, and only when it has more than one.
                        onMore = if (!quickChat || (capabilities?.modes?.size ?: 0) > 1) ({ onSelectSheet(SessionSheet.Settings) }) else null,
                        onRetryCatalog = { controller.retryCatalog(current.agent ?: "cursor", current.backendProfileId, current.projectId) },
                        loadUsage = { controller.usage(current.agent ?: "cursor") },
                        usageScopeKey = "${api?.baseUrl}|${ownerId.orEmpty()}|${current.backendId}|${current.id}|${current.backendProfileId.orEmpty()}",
                        usageServerId = ownerId.orEmpty(),
                        usageAvailable = if (ownerId == null) !store.list.value.unreachable else linkedStatus[ownerId] != LinkedServerStatus.OFFLINE,
                        usageRevision = store.list.value.backendRevision,
                        groups = providerGroups,
                        activeProfileId = current.backendProfileId,
                        onSelectChoice = { profileId, selection ->
                            if (profileId == current.backendProfileId) controller.setModel(selection) else controller.switchProfile(profileId, selection)
                        },
                    )
                }

                SessionSheet.Mode -> if (controller != null) capabilities?.let { caps ->
                    ModePickerPage(
                        options = caps.modes,
                        value = intended.mode,
                        currentLabel = optionLabelOf(caps.modes, intended.mode, stringResource(Res.string.session_mode)),
                        disabledReason = writeBlocked ?: "".takeIf { writeBusy },
                        onSelect = { controller.setMode(it) },
                        onBack = { onSelectSheet(SessionSheet.Settings) },
                    )
                }

                SessionSheet.Tools -> if (controller != null) {
                    ToolsPickerPage(
                        value = toolGroups,
                        devices = activeDevices,
                        plugins = activePlugins,
                        servers = activeServers,
                        linkedStatus = linkedStatus,
                        agents = callsOffered,
                        allowServers = allowServers,
                        onChange = { next ->
                            // Only a change of the machines is remembered: switching a plugin here says nothing about them.
                            val servers = { groups: List<String> -> groups.filter { it.startsWith(ToolGroups.SERVER_PREFIX) } }
                            if (!remoteSession && servers(next) != servers(toolGroups)) preferences?.let { saved ->
                                val scope = if (project?.system == "task-workspace") ToolGroups.PROJECTLESS_SCOPE else current.projectId
                                saved.setString(
                                    PreferenceKeys.TOOL_SERVERS,
                                    ToolGroups.encodeServers(saved.string(PreferenceKeys.TOOL_SERVERS), scope, next),
                                )
                            }
                            controller.setToolGroups(next)
                        },
                        extensions = extensions,
                        footnote = stringResource(Res.string.pickers_tools_next_launch).takeIf { current.terminalId != null || current.nativeSessionId != null },
                        error = detail?.error,
                        enabled = writeBlocked == null,
                        onBack = if (toolsFromSettings) ({ onSelectSheet(SessionSheet.Settings) }) else null,
                    )
                }

                SessionSheet.Approval -> if (controller != null) capabilities?.let { caps ->
                    ApprovalPickerPage(
                        options = caps.permissions,
                        value = intended.approval ?: "",
                        currentLabel = optionLabelOf(caps.permissions, intended.approval ?: "", stringResource(Res.string.pickers_approval_title)),
                        disabledReason = writeBlocked ?: "".takeIf { writeBusy },
                        onSelect = { controller.setApproval(it) },
                        onBack = { onSelectSheet(SessionSheet.Settings) },
                    )
                }
            }
        }
    }
}

@Composable
internal fun SessionAuxiliarySheets(
    contextOpen: Boolean,
    context: NativeContext?,
    capabilities: NativeBackendCapabilities?,
    current: Session,
    remoteOffline: Boolean,
    quickChat: Boolean,
    connection: RiffetConnectionState,
    store: SessionStore,
    writeScope: CoroutineScope?,
    scope: CoroutineScope,
    onDismissContext: () -> Unit,
    onBackFromContext: () -> Unit,
    slashQuery: SlashQueryKind?,
    api: RiffetApi?,
    ownerId: String?,
    workbenchSlashItems: List<riffet.contracts.NativeSlashItem>,
    detail: SessionDetailState?,
    onDismissSlashQuery: () -> Unit,
    workflowSheetOpen: Boolean,
    workflowState: WorkflowSessionState?,
    onOpenSession: ((Session) -> Unit)?,
    onDismissWorkflowSheet: () -> Unit,
) {
    if (contextOpen && context != null) {
        val compact = compactPrompt(capabilities, null)
        val canCompact = current.archivedAt == null && current.terminalHold == null && !remoteOffline && !quickChat && connection is RiffetConnectionState.Live
        ContextBreakdownSheet(
            usage = context,
            onDismiss = onDismissContext,
            onBack = onBackFromContext,
            onCompact = if (canCompact && compact != null) ({
                (writeScope ?: scope).launch {
                    store.enqueueCompaction(current, compact)
                }
            }) else null,
        )
    }
    slashQuery?.let { kind ->
        SlashQuerySheet(
            kind = kind,
            session = current,
            // Read from the server that owns this conversation, like the project branch fetch.
            api = api?.forServer(ownerId),
            extraCommands = workbenchSlashItems,
            modelCatalog = detail?.catalog.orEmpty(),
            onDismiss = onDismissSlashQuery,
        )
    }
    if (workflowSheetOpen && workflowState != null) {
        androidx.compose.runtime.key(workflowState) {
            WorkflowRunSheet(
                state = workflowState,
                onOpenSession = { targetId ->
                    val list = store.list.value
                    val target = list.sessions.firstOrNull { it.id == targetId }
                    if (target != null && onOpenSession != null &&
                        list.objectServers[target.id].orEmpty() == ownerId.orEmpty()
                    ) {
                        onDismissWorkflowSheet()
                        onOpenSession(target)
                        true
                    } else false
                },
                onDismiss = onDismissWorkflowSheet,
            )
        }
    }
}
