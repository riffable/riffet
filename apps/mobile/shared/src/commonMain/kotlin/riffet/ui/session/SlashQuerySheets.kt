package riffet.ui.session

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentIds
import riffet.contracts.LoadedExtensions
import riffet.contracts.ModelInfo
import riffet.contracts.NativeBackendId
import riffet.contracts.NativeSlashCatalog
import riffet.contracts.NativeSlashItem
import riffet.contracts.NativeBackendUsage
import riffet.contracts.Session
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.agentSlashCatalog
import riffet.shared.agentUsage
import riffet.shared.loadedSessionExtensions
import riffet.ui.composer.isLocalSlash
import riffet.ui.design.EmptyState
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.RiffetSearchField
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.pickers.AccountQuotaStrip
import riffet.ui.pickers.AccountUsageSupplement
import riffet.ui.pickers.ModelStatusTags
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SectionLabel
import riffet.ui.pickers.SheetInset
import riffet.ui.pickers.pickerRowDivider
import riffet.ui.sessionlist.relativeLabel
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.pickers_retry
import riffet_mobile.shared.generated.resources.plugin_copied
import riffet_mobile.shared.generated.resources.session_clear_search
import riffet_mobile.shared.generated.resources.sq_catalog_incomplete
import riffet_mobile.shared.generated.resources.sq_disabled
import riffet_mobile.shared.generated.resources.sq_fetched_ago
import riffet_mobile.shared.generated.resources.sq_fetched_just_now
import riffet_mobile.shared.generated.resources.sq_help_title
import riffet_mobile.shared.generated.resources.sq_load_failed
import riffet_mobile.shared.generated.resources.sq_mcp_config_scope
import riffet_mobile.shared.generated.resources.sq_mcp_connected
import riffet_mobile.shared.generated.resources.sq_mcp_error
import riffet_mobile.shared.generated.resources.sq_mcp_pending
import riffet_mobile.shared.generated.resources.sq_mcp_session_scope
import riffet_mobile.shared.generated.resources.sq_mcp_title
import riffet_mobile.shared.generated.resources.sq_mcp_tools
import riffet_mobile.shared.generated.resources.sq_mcp_unavailable
import riffet_mobile.shared.generated.resources.sq_mcp_unknown
import riffet_mobile.shared.generated.resources.sq_no_commands
import riffet_mobile.shared.generated.resources.sq_no_match
import riffet_mobile.shared.generated.resources.sq_no_mcp
import riffet_mobile.shared.generated.resources.sq_no_skills
import riffet_mobile.shared.generated.resources.sq_no_usage
import riffet_mobile.shared.generated.resources.sq_search
import riffet_mobile.shared.generated.resources.sq_skills_title
import riffet_mobile.shared.generated.resources.sq_usage_models
import riffet_mobile.shared.generated.resources.sq_usage_title
import riffet_mobile.shared.generated.resources.timeline_copy

/** The five bare slash queries the workbench answers locally (web ConversationQueries.tsx). */
internal enum class SlashQueryKind { HELP, SKILLS, MCP, USAGE }

private sealed interface SqLoad<out T> {
    data object Loading : SqLoad<Nothing>
    data class Ready<T>(val value: T) : SqLoad<T>
    data class Error(val code: String?, val message: String?) : SqLoad<Nothing>
}

private data class SqRow(val name: String, val detail: String? = null, val meta: String? = null, val copy: String? = null)

@Composable
internal fun SlashQuerySheet(
    kind: SlashQueryKind,
    session: Session,
    api: RiffetApi?,
    /** Workbench commands merged into /help, already localised and capability-gated. */
    extraCommands: List<NativeSlashItem>,
    /** Model value→label map for the usage panel. */
    modelCatalog: List<ModelInfo>,
    onDismiss: () -> Unit,
) {
    val title = when (kind) {
        SlashQueryKind.HELP -> stringResource(Res.string.sq_help_title)
        SlashQueryKind.SKILLS -> stringResource(Res.string.sq_skills_title)
        SlashQueryKind.MCP -> stringResource(Res.string.sq_mcp_title)
        SlashQueryKind.USAGE -> stringResource(Res.string.sq_usage_title)
    }
    PickerOverlay(title = title, onDismiss = onDismiss, fullHeight = true) {
        val bodyModifier = Modifier.weight(1f).fillMaxWidth()
        when (kind) {
            SlashQueryKind.HELP -> SlashCatalogDirectory(
                skills = false, session = session, api = api, extraCommands = extraCommands, modifier = bodyModifier,
            )
            SlashQueryKind.SKILLS -> SlashCatalogDirectory(
                skills = true, session = session, api = api, extraCommands = emptyList(), modifier = bodyModifier,
            )
            SlashQueryKind.MCP -> SlashMcpDirectory(session = session, api = api, modifier = bodyModifier)
            SlashQueryKind.USAGE -> SlashUsagePanel(session = session, api = api, modelCatalog = modelCatalog, modifier = bodyModifier)
        }
    }
}

@Composable
private fun SlashCatalogDirectory(
    skills: Boolean,
    session: Session,
    api: RiffetApi?,
    extraCommands: List<NativeSlashItem>,
    modifier: Modifier = Modifier,
) {
    var load by remember(session.id) { mutableStateOf<SqLoad<NativeSlashCatalog>>(SqLoad.Loading) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(api, session.id, attempt) {
        if (api == null) {
            load = SqLoad.Error(null, null)
            return@LaunchedEffect
        }
        load = SqLoad.Loading
        try {
            val catalog = api.agentSlashCatalog(
                agentId = session.agent ?: AgentIds.wire(NativeBackendId.CURSOR),
                sessionId = session.id,
            )
            load = SqLoad.Ready(catalog)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            load = SqLoad.Error((failure as? RiffetHttpException)?.code, failure.message)
        }
    }
    val catalog = (load as? SqLoad.Ready)?.value
    var query by remember { mutableStateOf("") }
    val disabledText = stringResource(Res.string.sq_disabled)
    val rows = remember(catalog, extraCommands, session.extensionsOff, skills, disabledText) {
        buildCatalogRows(skills, catalog, extraCommands, session.extensionsOff, disabledText)
    }
    val visible = remember(query, rows) {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) rows else rows.filter { row ->
            listOf(row.name, row.detail, row.meta).any { it?.lowercase()?.contains(needle) == true }
        }
    }
    val colors = LocalRiffetColors.current
    Column(modifier) {
        if (catalog?.reason != null) {
            Text(
                stringResource(Res.string.sq_catalog_incomplete),
                style = LocalRiffetTypography.current.caption,
                color = colors.fg3,
                modifier = Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = 4.dp),
            )
        }
        if (rows.isNotEmpty()) {
            RiffetSearchField(
                query = query,
                onQueryChange = { query = it },
                placeholder = stringResource(Res.string.sq_search),
                clearDescription = stringResource(Res.string.session_clear_search),
                modifier = Modifier.padding(horizontal = SheetInset, vertical = 4.dp),
            )
        }
        Box(Modifier.fillMaxWidth().weight(1f)) {
            when {
                load is SqLoad.Loading -> SqLoading()
                load is SqLoad.Error -> {
                    val error = load as SqLoad.Error
                    SqError(
                        message = error.message?.takeIf { it.isNotBlank() }
                            ?: stringResource(Res.string.sq_load_failed),
                        onRetry = { attempt += 1 },
                    )
                }
                rows.isEmpty() -> EmptyState(
                    message = stringResource(if (skills) Res.string.sq_no_skills else Res.string.sq_no_commands),
                    fill = false,
                )
                visible.isEmpty() -> EmptyState(message = stringResource(Res.string.sq_no_match), fill = false)
                else -> LazyColumn(Modifier.fillMaxSize()) {
                    items(visible, key = { it.name }) { row -> SqDirectoryRow(row) }
                }
            }
        }
    }
}

private fun buildCatalogRows(
    skills: Boolean,
    catalog: NativeSlashCatalog?,
    extraCommands: List<NativeSlashItem>,
    extensionsOff: List<String>?,
    disabledText: String,
): List<SqRow> {
    if (skills) {
        return catalog?.items?.filter { it.isSkill }.orEmpty().map { item ->
            val disabled = extensionsOff?.contains("skill:${item.name}") == true
            SqRow(
                name = "/${item.name}",
                detail = item.description,
                meta = if (disabled) disabledText else item.hint,
                copy = "/${item.name}",
            )
        }
    }
    val local = extraCommands.filter { isLocalSlash(it.name, "", catalog) }
    val localNames = local.mapTo(HashSet()) { it.name.lowercase() }
    val provider = catalog?.items?.filter { !it.isSkill }
        ?.filter { it.name.lowercase() !in localNames }
        .orEmpty()
    return buildList {
        local.forEach { item ->
            add(SqRow(name = "/${item.name}", detail = item.description, meta = item.hint, copy = "/${item.name}"))
        }
        provider.forEach { item ->
            add(SqRow(name = "/${item.name}", detail = item.description, meta = item.hint, copy = "/${item.name}"))
        }
    }
}

@Composable
private fun SlashMcpDirectory(session: Session, api: RiffetApi?, modifier: Modifier = Modifier) {
    var load by remember(session.id) { mutableStateOf<SqLoad<LoadedExtensions>>(SqLoad.Loading) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(api, session.id, attempt) {
        if (api == null) {
            load = SqLoad.Error(null, null)
            return@LaunchedEffect
        }
        load = SqLoad.Loading
        try {
            val data = api.loadedSessionExtensions(
                agentId = session.agent ?: AgentIds.wire(NativeBackendId.CURSOR),
                profileId = session.backendProfileId,
                sessionId = session.id,
            )
            load = SqLoad.Ready(data)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            load = SqLoad.Error((failure as? RiffetHttpException)?.code, failure.message)
        }
    }
    val data = (load as? SqLoad.Ready)?.value
    val disabledText = stringResource(Res.string.sq_disabled)
    val connected = stringResource(Res.string.sq_mcp_connected)
    val errorState = stringResource(Res.string.sq_mcp_error)
    val pending = stringResource(Res.string.sq_mcp_pending)
    val unknown = stringResource(Res.string.sq_mcp_unknown)
    val toolsFormat = stringResource(Res.string.sq_mcp_tools)
    val rows = remember(data, session.extensionsOff, disabledText, connected, errorState, pending, unknown, toolsFormat) {
        buildMcpRows(data, session.extensionsOff, disabledText, connected, errorState, pending, unknown, toolsFormat)
    }
    var query by remember { mutableStateOf("") }
    val visible = remember(query, rows) {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) rows else rows.filter { row ->
            listOf(row.name, row.detail, row.meta).any { it?.lowercase()?.contains(needle) == true }
        }
    }
    val fetched = data?.checkedAt?.let { fetchedLabel(it) }
    val scope = data?.let {
        stringResource(if (it.runtimeMcp != null) Res.string.sq_mcp_session_scope else Res.string.sq_mcp_config_scope)
    }
    Column(modifier) {
        if (data != null) {
            Text(
                listOfNotNull(scope, fetched).joinToString(" · "),
                style = LocalRiffetTypography.current.caption,
                color = LocalRiffetColors.current.fg3,
                modifier = Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = 4.dp),
            )
        }
        if (rows.isNotEmpty()) {
            RiffetSearchField(
                query = query,
                onQueryChange = { query = it },
                placeholder = stringResource(Res.string.sq_search),
                clearDescription = stringResource(Res.string.session_clear_search),
                modifier = Modifier.padding(horizontal = SheetInset, vertical = 4.dp),
            )
        }
        Box(Modifier.fillMaxWidth().weight(1f)) {
            when {
                load is SqLoad.Loading -> SqLoading()
                load is SqLoad.Error -> {
                    val error = load as SqLoad.Error
                    val message = if (error.code == "MCP_QUERY_UNAVAILABLE") {
                        stringResource(Res.string.sq_mcp_unavailable)
                    } else {
                        error.message?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.sq_load_failed)
                    }
                    SqError(message = message, onRetry = { attempt += 1 })
                }
                rows.isEmpty() -> EmptyState(message = stringResource(Res.string.sq_no_mcp), fill = false)
                visible.isEmpty() -> EmptyState(message = stringResource(Res.string.sq_no_match), fill = false)
                else -> LazyColumn(Modifier.fillMaxSize()) {
                    items(visible, key = { it.name }) { row -> SqDirectoryRow(row) }
                }
            }
        }
    }
}

private fun buildMcpRows(
    data: LoadedExtensions?,
    extensionsOff: List<String>?,
    disabledText: String,
    connected: String,
    errorState: String,
    pending: String,
    unknown: String,
    toolsFormat: String,
): List<SqRow> {
    if (data == null) return emptyList()
    val tools = { count: Int? ->
        count?.takeIf { it > 0 }?.let { toolsFormat.replace("%1\$d", it.toString()) }
    }
    val runtime = data.runtimeMcp
    if (runtime != null) {
        return runtime.map { item ->
            val state = when (item.state.lowercase()) {
                "loaded", "connected", "ready", "active" -> connected
                "error", "failed" -> errorState
                "pending", "connecting" -> pending
                else -> unknown
            }
            SqRow(
                name = item.name,
                detail = if (item.enabled == false) disabledText else state,
                meta = tools(item.tools),
            )
        }
    }
    return data.mcp.map { item ->
        val off = extensionsOff?.contains("mcp:${item.name}") == true
        SqRow(
            name = item.name,
            detail = if (off) disabledText else null,
            meta = tools(item.tools),
        )
    }
}

@Composable
private fun SlashUsagePanel(session: Session, api: RiffetApi?, modelCatalog: List<ModelInfo>, modifier: Modifier = Modifier) {
    var load by remember(session.id) { mutableStateOf<SqLoad<NativeBackendUsage>>(SqLoad.Loading) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(api, session.id, attempt) {
        if (api == null) {
            load = SqLoad.Error(null, null)
            return@LaunchedEffect
        }
        load = SqLoad.Loading
        try {
            val agent = session.agent ?: AgentIds.wire(NativeBackendId.CURSOR)
            val profileId = session.backendProfileId
            // Matches web ProviderUsage: a profile-scoped read is global account quota; otherwise pin the session.
            val usage = if (profileId != null) {
                api.agentUsage(agentId = agent, profileId = profileId, global = true)
            } else {
                api.agentUsage(agentId = agent, sessionId = session.id)
            }
            load = SqLoad.Ready(usage)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            load = SqLoad.Error((failure as? RiffetHttpException)?.code, failure.message)
        }
    }
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Box(modifier) {
        when (val state = load) {
            is SqLoad.Loading -> SqLoading()
            is SqLoad.Error -> SqError(
                message = state.message?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.sq_load_failed),
                onRetry = { attempt += 1 },
            )
            is SqLoad.Ready -> {
                val usage = state.value
                val fetched = usage.fetchedAt?.let { fetchedLabel(it) }
                val modelRows = usage.models.entries.sortedBy { it.key }
                if (usage.account == null && usage.summary == null && modelRows.isEmpty()) {
                    EmptyState(message = stringResource(Res.string.sq_no_usage), fill = false)
                } else {
                    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                        if (fetched != null) {
                            Text(
                                fetched,
                                style = typography.caption,
                                color = colors.fg3,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = 4.dp),
                            )
                        }
                        usage.account?.let { account ->
                            AccountQuotaStrip(account, Modifier.padding(horizontal = SheetInset))
                            AccountUsageSupplement(
                                usage = usage,
                                openDetails = null,
                                modifier = Modifier.padding(horizontal = SheetInset),
                            )
                        }
                        if (modelRows.isNotEmpty()) {
                            SectionLabel(stringResource(Res.string.sq_usage_models))
                            modelRows.forEach { (key, status) ->
                                val label = modelCatalog.firstOrNull { it.value == key }?.name ?: key
                                Row(
                                    Modifier.fillMaxWidth().pickerRowDivider()
                                        .heightIn(min = LocalInterfaceStyle.current.metrics.controlHeight)
                                        .padding(horizontal = SheetInset, vertical = LocalInterfaceStyle.current.metrics.controlInset / 2),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        label,
                                        style = typography.row,
                                        color = colors.fg,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    ModelStatusTags(status)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SqLoading() {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        RiffetProgressIndicator()
    }
}

@Composable
private fun SqError(message: String, onRetry: () -> Unit) {
    val colors = LocalRiffetColors.current
    Column(
        Modifier.fillMaxSize().padding(horizontal = SheetInset),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(message, style = LocalRiffetTypography.current.bodySmall, color = colors.danger)
        Spacer(Modifier.size(8.dp))
        riffet.ui.design.RiffetTextButton(onClick = onRetry) {
            Text(stringResource(Res.string.pickers_retry))
        }
    }
}

@Composable
private fun SqDirectoryRow(row: SqRow) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val clipboard = LocalClipboardManager.current
    val snackbar = LocalRiffetSnackbar.current
    val copied = stringResource(Res.string.plugin_copied)
    val copyDescription = stringResource(Res.string.timeline_copy)
    Row(
        Modifier.fillMaxWidth()
            .then(if (row.copy != null) Modifier.clickable {
                clipboard.setText(AnnotatedString(row.copy ?: row.name))
                snackbar?.show(copied)
            } else Modifier)
            .pickerRowDivider()
            .heightIn(min = metrics.controlHeight)
            .padding(start = SheetInset, end = 4.dp, top = metrics.controlInset / 2, bottom = metrics.controlInset / 2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                row.name,
                style = typography.monoSmall,
                color = colors.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            row.detail?.takeIf { it.isNotBlank() }?.let { detail ->
                Text(
                    detail,
                    style = typography.caption,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        row.meta?.takeIf { it.isNotBlank() }?.let { meta ->
            Spacer(Modifier.width(metrics.controlInset))
            Text(meta, style = typography.caption, color = colors.fg3, maxLines = 1)
        }
        if (row.copy != null) {
            riffet.ui.design.RiffetIconButton(onClick = {
                clipboard.setText(AnnotatedString(row.copy ?: row.name))
                snackbar?.show(copied)
            }, modifier = Modifier.size(metrics.controlHeight)) {
                Icon(RiffetIcons.Copy, copyDescription, Modifier.size(metrics.iconSize), tint = colors.fg3)
            }
        }
    }
}

@Composable
private fun fetchedLabel(iso: String): String? {
    val at = instantMillis(iso) ?: return null
    val now = platformNowMillis()
    val minutes = (now - at).coerceAtLeast(0L) / 60_000L
    return if (minutes < 1L) {
        stringResource(Res.string.sq_fetched_just_now)
    } else {
        val age = relativeLabel(iso, now).orEmpty()
        stringResource(Res.string.sq_fetched_ago, age)
    }
}
