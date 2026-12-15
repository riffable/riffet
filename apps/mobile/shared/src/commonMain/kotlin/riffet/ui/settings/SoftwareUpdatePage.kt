package riffet.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.shared.AndroidRelease
import riffet.shared.AppUpdates
import riffet.shared.UpdateState
import riffet.shared.appBuildInfo
import riffet.shared.appUpdates
import riffet.ui.design.AlertDialog
import riffet.ui.design.Group
import riffet.ui.design.GroupedSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetTextButton
import riffet.ui.downloads.DownloadProgress
import riffet.ui.files.formatBytes
import riffet.ui.icons.BrandMark
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.pageBackground
import riffet.ui.page.plus
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageVisibility
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.timeline.formatDateTime
import riffet.ui.timeline.platformUtcOffsetMillis
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun UpdateLinks(updates: AppUpdates, onUpdates: () -> Unit, onNotes: () -> Unit) {
    val state by updates.state.collectAsStateWhileShown()
    val summary = when {
        state.ready -> stringResource(Res.string.update_ready)
        state.progress != null -> "${state.progress}%"
        state.showBadge -> state.available?.versionName.orEmpty()
        else -> ""
    }
    SettingsGroup("") {
        SettingsNavigationRow(stringResource(Res.string.update_title), summary, onClick = onUpdates)
        if (state.history.isNotEmpty()) SettingsNavigationRow(stringResource(Res.string.update_notes), "", onClick = onNotes)
    }
}

private fun Map<String, List<String>>.localized(language: String) = get(language) ?: get("en").orEmpty()

private fun AndroidRelease.details() = publishedAt.substringBefore('T') + " · " + formatBytes(apk.size)

@Composable
internal fun SoftwareUpdatePage(onBack: () -> Unit, onNotes: () -> Unit, searchTarget: SettingsSearchTarget?) {
    val updates = appUpdates ?: return
    val state by updates.state.collectAsStateWhileShown()
    val available = state.available
    val busy = state.progress != null || state.installing
    val scope = rememberCoroutineScope()
    val active = LocalPageActive.current
    val visibility = LocalPageVisibility.current
    var dialog by remember { mutableStateOf<Long?>(null) }
    val version = remember { appBuildInfo().version }
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val language = updateLanguage()
    val notes = available?.mobileNotes?.localized(language).orEmpty()
    val check = {
        scope.launch { dialog = updates.checkNow()?.versionCode }
        Unit
    }
    CompositionLocalProvider(LocalSettingsSearchTarget provides searchTarget) {
        GroupedSurfaces {
            RiffetPageScaffold(
                modifier = Modifier.fillMaxSize().pageBackground(LocalRiffetSurfaces.current.groupedPage),
                topBar = { PageTopBar(stringResource(Res.string.update_title), onBack) },
            ) { insets ->
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = insets.plus(start = metrics.pageInset, end = metrics.pageInset,
                        top = metrics.controlInset, bottom = metrics.sectionGap),
                    verticalArrangement = Arrangement.spacedBy(metrics.controlInset),
                ) {
                    item {
                        Text("Riffet ${available?.versionName ?: version}", style = type.title, color = colors.fg)
                        if (available != null) Text(available.details(), style = type.caption, color = colors.fg3)
                        else if (state.checked && !state.failed && !state.checking)
                            Text(stringResource(Res.string.update_current), style = type.body, color = colors.fg3)
                    }
                    if (notes.isNotEmpty()) {
                        item { Text(stringResource(Res.string.update_changes), style = type.subhead, color = colors.fg2) }
                        items(notes) { UpdateNote(it) }
                    }
                    item {
                        Group(Modifier.bleed()) {
                            if (available != null) when {
                                state.progress != null -> SettingsActionRow(
                                    "${stringResource(Res.string.downloads_cancel_download)} · ${state.progress}%", updates::cancel,
                                )
                                state.ready -> SettingsActionRow(
                                    stringResource(Res.string.update_install), { scope.launch { updates.install(available) } },
                                    busy = state.installing, enabled = !state.checking,
                                )
                                else -> SettingsActionRow(
                                    stringResource(Res.string.update_start), {
                                        updates.download(available)
                                        dialog = available.versionCode
                                    }, enabled = !state.checking,
                                )
                            }
                            if (state.history.isNotEmpty()) SettingsNavigationRow(
                                stringResource(Res.string.update_full_notes), "", onClick = onNotes,
                            )
                            SettingsActionRow(stringResource(Res.string.update_check), check, busy = state.checking, enabled = !busy)
                        }
                        if (state.downloadFailed) SettingsFootnote(stringResource(Res.string.update_invalid))
                        if (state.failed && !state.checking) SettingsFootnote(stringResource(Res.string.update_failed))
                    }
                    item {
                        SettingsGroup("") {
                            SettingsSwitchRow(stringResource(Res.string.update_automatic), checked = state.automatic,
                                enabled = !state.checking, onCheckedChange = updates::automatic)
                            SettingsSwitchRow(stringResource(Res.string.update_beta), checked = state.beta,
                                enabled = !busy && !state.checking, onCheckedChange = updates::beta)
                        }
                        state.lastCheckedAt?.let { time ->
                            SettingsFootnote(stringResource(Res.string.update_last, formatDateTime(time, platformUtcOffsetMillis(time))))
                        }
                    }
                }
            }
        }
    }
    if (active && visibility?.active != false && available != null && dialog == available.versionCode) {
        UpdateDialog(updates, state, available, onNotes, onClose = { dialog = null })
    }
}

@Composable
private fun UpdateNote(line: String) {
    val type = LocalRiffetTypography.current
    val colors = LocalRiffetColors.current
    Row(horizontalArrangement = Arrangement.spacedBy(LocalInterfaceStyle.current.metrics.menuGroupGap)) {
        Text("•", style = type.body, color = colors.fg3)
        Text(line, style = type.body, color = colors.fg)
    }
}

@Composable
internal fun UpdateDialog(
    updates: AppUpdates, state: UpdateState, release: AndroidRelease, onNotes: () -> Unit, onClose: () -> Unit,
) {
    val progress = state.progress
    val scope = rememberCoroutineScope()
    val language = updateLanguage()
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val later = { updates.later(release); onClose() }
    val title = when {
        progress != null -> stringResource(Res.string.update_downloading, release.versionName)
        state.ready -> stringResource(Res.string.update_ready)
        else -> stringResource(Res.string.update_available, release.versionName)
    }
    AlertDialog(
        onDismissRequest = later,
        wideContent = true,
        title = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                BrandMark(Modifier.size(metrics.controlHeight), fg = colors.fg, accent = colors.accent)
                Column {
                    Text(title)
                    Text(if (state.ready) "Riffet ${release.versionName}" else release.details(), style = type.caption, color = colors.fg3)
                }
            }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(metrics.pageInset)) {
                if (progress != null) DownloadProgress(progress)
                else if (!state.ready) {
                    if (state.downloadFailed) Text(stringResource(Res.string.update_invalid), color = colors.danger)
                    for (line in release.summary.localized(language)) UpdateNote(line)
                    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        RiffetTextButton(onClick = onNotes) { Text(stringResource(Res.string.update_full_notes)) }
                        RiffetTextButton(onClick = { updates.skip(release); onClose() }) { Text(stringResource(Res.string.update_skip)) }
                    }
                }
            }
        },
        confirmButton = {
            when {
                progress != null -> RiffetTextButton(onClick = onClose) { Text(stringResource(Res.string.update_background)) }
                state.ready -> RiffetTextButton(enabled = !state.installing && !state.checking, onClick = {
                    scope.launch {
                        updates.install(release)
                        if (updates.state.value.ready) onClose()
                    }
                }) { Text(stringResource(Res.string.update_install)) }
                else -> RiffetTextButton(enabled = !state.checking, onClick = { updates.download(release) }) {
                    Text(stringResource(if (state.downloadFailed) Res.string.settings_retry else Res.string.update_start))
                }
            }
        },
        dismissButton = {
            if (progress != null) RiffetTextButton(onClick = { updates.cancel(); onClose() }) {
                Text(stringResource(Res.string.downloads_cancel_download))
            } else RiffetTextButton(onClick = later) {
                Text(stringResource(if (state.ready) Res.string.update_install_later else Res.string.update_later))
            }
        },
    )
}
