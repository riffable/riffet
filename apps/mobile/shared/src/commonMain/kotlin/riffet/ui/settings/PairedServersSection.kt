package riffet.ui.settings

import riffet.ui.design.GroupRow
import riffet.ui.design.NoticeActionLink
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.groupDividerInset
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import riffet.ui.design.AlertDialog
import riffet.ui.design.ConfirmDialog
import riffet.ui.icons.Icon
import riffet.ui.design.RiffetIconButton
import androidx.compose.material3.Text
import riffet.ui.design.RiffetTextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import riffet.ui.page.PageLeaveGuard
import riffet.ui.page.PageBackHandler
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import riffet.shared.PairedServer
import riffet.shared.RiffetApi
import riffet.shared.RiffetConnection
import riffet.shared.RiffetUnauthenticatedException
import riffet.i18n.L10n
import riffet.ui.icons.RiffetIcons
import riffet.ui.pairing.displayServerAddress
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuLabel
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.design.Spinner

/** Also used before a connection exists, so an old pairing never requires a new code. */
@Composable
internal fun PairedServersSection(
    connection: RiffetConnection,
    onPaired: (RiffetApi) -> Unit,
    onPair: (String?) -> Unit,
    onDisconnected: () -> Unit,
    operationScope: CoroutineScope? = null,
    connectionOperation: MutableState<String?> = remember { mutableStateOf<String?>(null) },
    selfName: String? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val composedScope = rememberCoroutineScope()
    val scope = operationScope ?: composedScope
    var servers by remember(connection) { mutableStateOf<List<PairedServer>>(emptyList()) }
    var loading by remember(connection) { mutableStateOf(true) }
    var busy by connectionOperation
    var error by remember { mutableStateOf<Pair<String?, String>?>(null) }
    var forgetting by remember { mutableStateOf<PairedServer?>(null) }
    var renamingOrigin by rememberSaveable { mutableStateOf<String?>(null) }
    var renameName by rememberSaveable { mutableStateOf("") }
    var renameError by rememberSaveable { mutableStateOf<String?>(null) }
    val current = connection.apiOrNull()?.baseUrl
    val readFailed = stringResource(Res.string.settings_paired_load_failed)
    val needsRepair = stringResource(Res.string.settings_paired_needs_repair)
    val connectFailed = stringResource(Res.string.settings_paired_connect_failed)
    val forgetFailed = stringResource(Res.string.settings_forget_failed)
    val renameFailed = stringResource(Res.string.settings_rename_server_failed)
    PageBackHandler(enabled = busy != null) { }
    PageLeaveGuard { busy == null }
    LaunchedEffect(connection, current) {
        try {
            servers = connection.pairedServers()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            error = null to readFailed
        } finally {
            loading = false
        }
    }
    fun connect(server: PairedServer) {
        if (busy != null || server.baseUrl == current) return
        busy = server.origin
        error = null
        scope.launch {
            try {
                onPaired(connection.switchServer(server.origin))
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: RiffetUnauthenticatedException) {
                error = server.origin to needsRepair
            } catch (_: Throwable) {
                error = server.origin to connectFailed
            } finally {
                busy = null
            }
        }
    }
    val surfaces = LocalRiffetSurfaces.current
    val ordered = servers.sortedWith(compareByDescending<PairedServer> { it.baseUrl == current }.thenByDescending { it.lastUsedAt })
    SettingsGroup(stringResource(Res.string.settings_paired_servers)) {
        if (loading) Box(Modifier.fillMaxWidth().heightIn(min = 72.dp), contentAlignment = Alignment.Center) { Spinner(size = 20.dp) }
        ordered.forEach { server ->
            key(server.origin) {
                val isCurrent = server.baseUrl == current
                val shownName = (if (isCurrent) selfName else null) ?: server.displayName
                val hostLabel = displayServerAddress(server.baseUrl)
                var menu by remember { mutableStateOf(false) }
                Row(
                    Modifier
                        .groupDividerInset(metrics.rowPadding + metrics.iconSlot + metrics.controlInset)
                        .fillMaxWidth()
                        .heightIn(min = maxOf(metrics.controlHeight, if (hostLabel == shownName) metrics.rowHeight else metrics.rowSubtitleHeight))
                        .semantics { selected = isCurrent }
                        .clickable(enabled = busy == null, role = Role.RadioButton) { connect(server) }
                        .padding(start = metrics.rowPadding, end = metrics.controlInset / 3, top = metrics.rowPadding / 2, bottom = metrics.rowPadding / 2),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.width(metrics.iconSlot), contentAlignment = Alignment.Center) {
                        Icon(RiffetIcons.Monitor, contentDescription = null, tint = colors.fg2, modifier = Modifier.size(metrics.iconSize))
                    }
                    Spacer(Modifier.width(metrics.controlInset))
                    Column(Modifier.weight(1f)) {
                        Text(shownName, style = typography.row, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (hostLabel != shownName) {
                            Spacer(Modifier.height(metrics.hairlineWidth * 2))
                            Text(hostLabel, style = typography.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        error?.takeIf { it.first == server.origin }?.let {
                            if (it.second == needsRepair) {
                                // The one remedy is pairing again, so the state is that action.
                                RiffetTextButton(onClick = { onPair(server.baseUrl) }, enabled = busy == null) {
                                    Text(stringResource(Res.string.settings_pair_again))
                                }
                            } else {
                                Text(it.second, style = typography.caption, color = colors.danger)
                            }
                        }
                    }
                    when {
                        busy == server.origin -> {
                            Spacer(Modifier.width(metrics.controlInset / 2))
                            Spinner(size = metrics.smallIconSize)
                        }
                        isCurrent -> {
                            Spacer(Modifier.width(metrics.controlInset / 2))
                            Icon(RiffetIcons.Check, contentDescription = stringResource(Res.string.settings_paired_current), tint = surfaces.primaryAction, modifier = Modifier.size(metrics.smallIconSize))
                        }
                    }
                    Box {
                        RiffetIconButton(onClick = { menu = true }, enabled = busy == null) {
                            Icon(RiffetIcons.Ellipsis, stringResource(Res.string.settings_paired_actions), tint = colors.fg2, modifier = Modifier.size(metrics.buttonIconSize))
                        }
                        RiffetDropdownMenu(menu, { menu = false }) {
                            RiffetMenuLabel(hostLabel)
                            RiffetMenuSeparator()
                            RiffetMenuItem(stringResource(Res.string.session_rename), {
                                menu = false
                                renameName = server.name.orEmpty()
                                renameError = null
                                renamingOrigin = server.origin
                            }, icon = RiffetIcons.Pencil)
                            RiffetMenuItem(stringResource(Res.string.settings_pair_again), { menu = false; onPair(server.baseUrl) }, icon = RiffetIcons.Refresh)
                            RiffetMenuSeparator()
                            RiffetMenuItem(stringResource(Res.string.settings_forget_server), { menu = false; forgetting = server }, icon = RiffetIcons.Trash, danger = true)
                        }
                    }
                }
            }
        }
        if (ordered.isNotEmpty() && !LocalInterfaceStyle.current.components.lists.dividers) RiffetMenuSeparator()
        GroupRow(
            title = stringResource(Res.string.settings_pair_new_server),
            leading = { Icon(RiffetIcons.Plus, null, tint = colors.accent, modifier = Modifier.size(metrics.iconSize)) },
            titleColor = colors.accent,
            enabled = busy == null, role = Role.Button, onClick = { onPair(null) },
        )
    }
    SettingsFootnote(stringResource(Res.string.settings_paired_local_only))
    error?.takeIf { it.first == null }?.let { PageBanner(it.second, SettingsNoticeKind.ERROR) }
    servers.firstOrNull { it.origin == renamingOrigin }?.let { server ->
        val validName = PairedServer.isValidName(renameName)
        val nameLabel = stringResource(Res.string.settings_name)
        AlertDialog(
            onDismissRequest = { if (busy == null) renamingOrigin = null },
            title = { Text(stringResource(Res.string.settings_rename_server)) },
            text = {
                val focus = remember { FocusRequester() }
                LaunchedEffect(server.origin) { focus.requestFocus() }
                Column(verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                    SettingsField(
                        value = renameName,
                        onValueChange = { renameName = it; renameError = null },
                        placeholder = nameLabel,
                        enabled = busy == null,
                        modifier = Modifier.focusRequester(focus).semantics { contentDescription = nameLabel },
                    )
                    Text(stringResource(Res.string.settings_server_name_note), style = typography.caption, color = colors.fg3)
                    val message = if (!validName) L10n.uiText("connection.invalidServerName") else renameError
                    message?.let { Text(it, style = typography.caption, color = colors.danger) }
                }
            },
            confirmButton = {
                RiffetTextButton(enabled = busy == null && validName, onClick = rename@ {
                    if (connectionOperation.value != null) return@rename
                    val name = renameName
                    busy = server.origin
                    renameError = null
                    scope.launch {
                        try {
                            val renamed = connection.renameServer(server.origin, name)
                            servers = servers.map { if (it.origin == renamed.origin) renamed else it }
                            renamingOrigin = null
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (_: Throwable) {
                            renameError = renameFailed
                        } finally {
                            busy = null
                        }
                    }
                }) { Text(stringResource(Res.string.settings_save)) }
            },
            dismissButton = { RiffetTextButton(enabled = busy == null, onClick = { renamingOrigin = null }) { Text(stringResource(Res.string.settings_cancel)) } },
        )
    }
    forgetting?.let { server ->
        ConfirmDialog(
            title = stringResource(Res.string.confirm_forget_server_title, server.displayName),
            message = stringResource(Res.string.settings_forget_server_body),
            confirmLabel = stringResource(Res.string.settings_forget),
            danger = true,
            enabled = busy == null,
            onDismiss = { if (busy == null) forgetting = null },
            onConfirm = forget@ {
                    if (connectionOperation.value != null) return@forget
                    busy = server.origin
                    scope.launch {
                        try {
                            val disconnected = connection.forgetServer(server.origin)
                            forgetting = null
                            if (disconnected) onDisconnected() else servers = connection.pairedServers()
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (_: Throwable) {
                            error = server.origin to forgetFailed
                            forgetting = null
                        } finally {
                            busy = null
                        }
                    }
            },
        )
    }
}

/** A failed section keeps its own retry and details without adding a page-level notice. */
@Composable
private fun ConnectionGroup(title: String, error: String?, onRetry: () -> Unit, content: @Composable () -> Unit) {
    SettingsGroup(title, action = if (error == null) null else ({
        NoticeActionLink(stringResource(Res.string.settings_retry), onRetry)
    })) {
        if (error != null) {
            var expanded by remember(error) { mutableStateOf(false) }
            GroupRow(
                title = error,
                titleLines = if (expanded) Int.MAX_VALUE else 1,
                chevron = true,
                chevronIcon = if (expanded) RiffetIcons.ChevronDown else RiffetIcons.ChevronRight,
                onClick = { expanded = !expanded },
            )
        }
        content()
    }
}

/** Servers linked with the currently connected server (`GET /api/servers`). */
@Composable
internal fun LinkedServersSection(api: RiffetApi) {
    val colors = LocalRiffetColors.current
    var revision by remember(api) { mutableIntStateOf(0) }
    var peers by remember(api) { mutableStateOf<List<riffet.contracts.ServerInfo>?>(null) }
    var error by remember(api) { mutableStateOf<String?>(null) }
    val loadFailed = stringResource(Res.string.settings_load_failed_title)
    LaunchedEffect(api, revision) {
        try {
            peers = api.servers().filter { it.self != true }
            error = null
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            error = failure.settingsMessage(loadFailed)
            if (peers == null) peers = emptyList()
        }
    }
    val metrics = LocalInterfaceStyle.current.metrics
    val list = peers.orEmpty()
    if (list.isEmpty() && error == null) return
    ConnectionGroup(stringResource(Res.string.settings_linked_servers), error, { revision++ }) {
        list.forEach { server ->
            val dotColor = when {
                !server.compatible -> colors.danger
                server.online -> colors.success
                else -> colors.fg4
            }
            val statusText = when {
                !server.compatible -> stringResource(Res.string.settings_link_incompatible)
                server.online -> stringResource(Res.string.settings_device_online)
                else -> stringResource(Res.string.settings_device_offline)
            }
            val direction = when {
                server.inbound && server.outbound -> stringResource(Res.string.settings_link_both)
                server.outbound -> stringResource(Res.string.settings_link_outbound)
                server.inbound -> stringResource(Res.string.settings_link_inbound)
                else -> stringResource(Res.string.settings_link_readonly)
            }
            val subtitle = listOfNotNull(
                server.note?.takeIf { it.isNotBlank() },
                direction,
            ).joinToString(" · ")
            GroupRow(
                title = server.alias?.takeIf { it.isNotBlank() } ?: server.name,
                subtitle = subtitle,
                leading = { Icon(RiffetIcons.Monitor, contentDescription = null, tint = colors.fg2, modifier = Modifier.size(metrics.iconSize)) },
                trailing = { ServerStatusPill(statusText, dotColor, danger = !server.compatible) },
            )
        }
    }
}

/** Inline tonal status pill: dot + status label in one compact badge, replacing a lone floating dot. */
@Composable
private fun ServerStatusPill(text: String, dotColor: Color, danger: Boolean = false) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val typography = LocalRiffetTypography.current
    Row(
        modifier = Modifier
            .clip(CircleShape)
            .background(if (danger) colors.dangerSoft else surfaces.press)
            .padding(horizontal = metrics.controlInset * 2 / 3, vertical = metrics.controlInset / 4),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
    ) {
        riffet.ui.timeline.StatusDot(dotColor, 6.dp)
        Text(
            text = text,
            style = typography.caption,
            color = if (danger) colors.danger else colors.fg2,
            maxLines = 1,
        )
    }
}

/** Unseen this long, a device record is folded away, matching web `DevicesSection.tsx` (7 days). */
private const val DEVICE_IDLE_MILLIS = 7L * 24 * 60 * 60 * 1000L

/** Devices paired with the currently connected server (`GET /api/devices`), with revoke and pair-new-device in one group. */
@Composable
internal fun ConnectedDevicesSection(api: RiffetApi, onPairDevice: () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val scope = rememberCoroutineScope()
    var revision by remember(api) { mutableIntStateOf(0) }
    var devices by remember(api) { mutableStateOf<List<riffet.shared.PublicDevice>?>(null) }
    var error by remember(api) { mutableStateOf<String?>(null) }
    var revoking by remember(api) { mutableStateOf<riffet.shared.PublicDevice?>(null) }
    var revokingIdle by remember(api) { mutableStateOf(false) }
    var idleOpen by remember(api) { mutableStateOf(false) }
    var busyId by remember(api) { mutableStateOf<String?>(null) }
    val revokeFailed = stringResource(Res.string.settings_device_revoke_failed)
    val now = riffet.ui.timeline.rememberTickingNow(active = true, intervalMillis = 60_000L)

    val loadFailed = stringResource(Res.string.settings_load_failed_title)
    LaunchedEffect(api, revision) {
        try {
            devices = api.devices().sortedWith(
                compareByDescending<riffet.shared.PublicDevice> { it.online }
                    .thenByDescending { it.lastSeenAt ?: it.createdAt },
            )
            error = null
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            error = failure.settingsMessage(loadFailed)
            if (devices == null) devices = emptyList()
        }
    }

    @Composable
    fun deviceRow(device: riffet.shared.PublicDevice) {
        key(device.id) {
            val icon = when (device.platform?.lowercase()) {
                "android", "ios" -> RiffetIcons.Smartphone
                "mac", "macos", "windows", "linux" -> RiffetIcons.Monitor
                else -> RiffetIcons.Globe
            }
            val seenAgo = (device.lastSeenAt ?: device.createdAt).let { riffet.ui.sessionlist.relativeTimeAgo(it, now) }
            val statusParts = listOfNotNull(
                if (device.online) stringResource(Res.string.settings_device_online)
                else seenAgo?.let { stringResource(Res.string.settings_device_last_seen, it) },
                stringResource(Res.string.settings_device_control_on).takeIf { device.allowControl },
            )
            var menu by remember { mutableStateOf(false) }
            GroupRow(
                title = device.name,
                subtitle = statusParts.joinToString(" · ").takeIf { it.isNotEmpty() },
                leading = {
                    Box(Modifier.size(metrics.iconSize), contentAlignment = Alignment.Center) {
                        Icon(icon, null, tint = colors.fg2, modifier = Modifier.size(metrics.iconSize))
                    }
                },
                trailing = {
                    if (busyId == device.id) {
                        Spinner(size = metrics.smallIconSize)
                    } else {
                        Box {
                            RiffetIconButton(onClick = { menu = true }, enabled = busyId == null) {
                                Icon(RiffetIcons.Ellipsis, stringResource(Res.string.settings_paired_actions), tint = colors.fg2, modifier = Modifier.size(20.dp))
                            }
                            RiffetDropdownMenu(menu, { menu = false }) {
                                RiffetMenuItem(
                                    text = stringResource(Res.string.settings_device_revoke),
                                    onClick = { menu = false; revoking = device },
                                    icon = RiffetIcons.Trash,
                                    danger = true,
                                )
                            }
                        }
                    }
                },
            )
        }
    }

    val all = devices
    val (activeDevices, idleDevices) = remember(all, now) {
        if (all == null) emptyList<riffet.shared.PublicDevice>() to emptyList()
        else all.partition { device ->
            if (device.online) true
            else {
                val seenMs = riffet.ui.timeline.instantMillis(device.lastSeenAt ?: device.createdAt)
                seenMs == null || (now - seenMs) <= DEVICE_IDLE_MILLIS
            }
        }
    }

    ConnectionGroup(stringResource(Res.string.settings_connected_devices), error, { revision++ }) {
        if (all == null) {
            Box(Modifier.fillMaxWidth().heightIn(min = 56.dp), contentAlignment = Alignment.Center) { Spinner(size = 18.dp) }
        } else {
            activeDevices.forEach { deviceRow(it) }
            if (activeDevices.isNotEmpty() && !LocalInterfaceStyle.current.components.lists.dividers) RiffetMenuSeparator()
        }
        GroupRow(
            title = stringResource(Res.string.settings_pair_device),
            leading = { Icon(RiffetIcons.Plus, null, tint = colors.accent, modifier = Modifier.size(metrics.iconSize)) },
            titleColor = colors.accent,
            chevron = true,
            role = Role.Button,
            onClick = onPairDevice,
        )
    }

    if (idleDevices.isNotEmpty()) {
        SettingsGroup("") {
            GroupRow(
                title = stringResource(Res.string.settings_devices_inactive, idleDevices.size),
                leading = { Icon(if (idleOpen) RiffetIcons.ChevronDown else RiffetIcons.ChevronRight, null, tint = colors.fg3, modifier = Modifier.size(metrics.smallIconSize)) },
                trailing = if (idleOpen) ({
                    RiffetTextButton(enabled = busyId == null, onClick = { revokingIdle = true }) {
                        Text(stringResource(Res.string.settings_devices_revoke_all), color = colors.danger)
                    }
                }) else null,
                onClick = { idleOpen = !idleOpen },
            )
            if (idleOpen) {
                idleDevices.forEach { deviceRow(it) }
            }
        }
    }

    if (revokingIdle && idleDevices.isNotEmpty()) {
        ConfirmDialog(
            title = stringResource(Res.string.settings_devices_revoke_all_title, idleDevices.size),
            message = stringResource(Res.string.settings_device_revoke_body),
            confirmLabel = stringResource(Res.string.settings_devices_revoke_all),
            danger = true,
            enabled = busyId == null,
            onDismiss = { if (busyId == null) revokingIdle = false },
            onConfirm = {
                if (busyId != null) return@ConfirmDialog
                busyId = "idle-batch"
                error = null
                scope.launch {
                    var revokedAny = false
                    try {
                        idleDevices.forEach {
                            api.revokeDevice(it.id)
                            revokedAny = true
                        }
                        revokingIdle = false
                        idleOpen = false
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (failure: Throwable) {
                        error = failure.message?.takeIf { it.isNotBlank() } ?: revokeFailed
                        revokingIdle = false
                    } finally {
                        if (revokedAny) revision++
                        busyId = null
                    }
                }
            },
        )
    }

    revoking?.let { target ->
        ConfirmDialog(
            title = stringResource(Res.string.settings_device_revoke_title, target.name),
            message = stringResource(Res.string.settings_device_revoke_body),
            confirmLabel = stringResource(Res.string.settings_device_revoke),
            danger = true,
            enabled = busyId == null,
            onDismiss = { if (busyId == null) revoking = null },
            onConfirm = {
                if (busyId != null) return@ConfirmDialog
                busyId = target.id
                error = null
                scope.launch {
                    try {
                        api.revokeDevice(target.id)
                        revoking = null
                        revision++
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (failure: Throwable) {
                        error = failure.message?.takeIf { it.isNotBlank() } ?: revokeFailed
                        revoking = null
                    } finally {
                        busyId = null
                    }
                }
            },
        )
    }
}
