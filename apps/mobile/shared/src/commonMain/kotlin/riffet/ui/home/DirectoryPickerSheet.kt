package riffet.ui.home

import riffet.ui.gesture.riffetHorizontalScroll
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.ToggleChip
import riffet.ui.settings.SettingsNoticeKind
import androidx.compose.ui.semantics.Role
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.design.RiffetProgressIndicator as CircularProgressIndicator
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.BrowseResult
import riffet.shared.RiffetApi
import riffet.ui.favorites.FolderFavoriteChips
import riffet.ui.favorites.rememberFolderFavorites
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.AnimatedSheetNotice
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetInset
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetPageMotion
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.shared.browse
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_cannot_read_directory
import riffet_mobile.shared.generated.resources.session_choose_directory_title
import riffet_mobile.shared.generated.resources.session_empty_directory
import riffet_mobile.shared.generated.resources.session_home_directory
import riffet_mobile.shared.generated.resources.session_loading
import riffet_mobile.shared.generated.resources.session_refresh
import riffet_mobile.shared.generated.resources.session_show_hidden_files
import riffet_mobile.shared.generated.resources.session_use_directory
import riffet_mobile.shared.generated.resources.session_using_directory

/**
 * The phone's directory picker: `apps/web/src/app/DirectoryPicker.tsx`, as a sheet.
 *
 * It browses the filesystem of the machine running the server — the only machine whose directories
 * matter, since a session reads and writes there. Every listing comes from `POST /api/browse`, which
 * also reports the host's home and the current path's parent, so this sheet never has to guess at
 * either; that is what the helpers in `DirectoryPaths.kt` consume.
 *
 * Choosing a directory does not create anything on its own: the caller binds it with
 * `SessionStore.openDirectory` (idempotent per canonical path) and only then switches to it, so
 * "use this directory" means the same thing here as it does on the web.
 *
 * @param initialPath where to open the sheet; the current project's directory on the home screen.
 * @param busy the caller is binding the chosen directory; the sheet stays open and disables its
 *   action so a second tap cannot start a second bind.
 * @param error the caller's own failure (a refused or vanished directory), shown without losing the
 *   listing the reader is standing in.
 */
@Composable
internal fun DirectoryPickerSheet(
    api: RiffetApi,
    initialPath: String?,
    busy: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onPick: (String) -> Unit,
    /** Host folder favorites belong to the entry server only (`docs/SERVER-LINKS.md §3`). */
    showFavorites: Boolean = true,
    /** Server name shown beside the title when browsing a linked server's filesystem. */
    serverLabel: String? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val pageMotion = LocalRiffetPageMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val scope = rememberCoroutineScope()
    var result by remember { mutableStateOf<BrowseResult?>(null) }
    var loading by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    var showHidden by remember { mutableStateOf(false) }
    // Taps can outrun the server; only the newest request may write, or a slow earlier listing
    // would land on top of the directory the reader has already moved into.
    var request by remember { mutableStateOf(0) }
    val favorites = rememberFolderFavorites(api, enabled = showFavorites)

    fun load(path: String?) {
        val token = ++request
        scope.launch {
            loading = true
            failure = null
            try {
                val next = api.browse(path)
                if (token != request) return@launch
                result = next
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (cause: Throwable) {
                if (token == request) failure = cause.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.session_cannot_read_directory)
            } finally {
                if (token == request) loading = false
            }
        }
    }

    LaunchedEffect(Unit) { load(initialPath) }

    val crumbs = remember(result?.path) { browseCrumbs(result?.path.orEmpty()) }
    val crumbScroll = rememberScrollState()
    LaunchedEffect(result?.path, crumbs.size) {
        crumbScroll.scrollTo(crumbScroll.maxValue)
    }

    val surfaces = LocalRiffetSurfaces.current
    val title = if (serverLabel != null) "${stringResource(Res.string.session_choose_directory_title)} · $serverLabel" else stringResource(Res.string.session_choose_directory_title)
    PickerOverlay(
        title = title,
        onDismiss = onDismiss,
        fullHeight = true,
    ) {
        // Single unified tonal path bar: Home shortcut, vertically-centred auto-scrolled breadcrumbs,
        // and pinned refresh action.
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = SheetInset)
                .padding(bottom = metrics.controlInset / 2)
                .height(metrics.buttonHeight)
                .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                .background(surfaces.input)
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, enabled = result != null && !loading) { load(result?.home) },
                contentAlignment = Alignment.Center,
            ) {
                Icon(RiffetIcons.House, contentDescription = stringResource(Res.string.session_home_directory), tint = colors.fg2, modifier = Modifier.size(16.dp))
            }
            Row(
                modifier = Modifier
                    .weight(1f)
                    .riffetHorizontalScroll(crumbScroll),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (crumbs.isEmpty()) {
                    Text(
                        text = stringResource(Res.string.session_loading),
                        style = typography.caption,
                        color = colors.fg3,
                        maxLines = 1,
                        modifier = Modifier.padding(horizontal = 4.dp),
                    )
                } else crumbs.forEachIndexed { index, crumb ->
                    if (index > 0) {
                        Icon(RiffetIcons.ChevronRight, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(12.dp))
                    }
                    Box(
                        modifier = Modifier
                            .height(36.dp)
                            .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                            .clickable(role = Role.Button, enabled = !loading) { load(crumb.path) }
                            .padding(horizontal = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = crumb.label,
                            style = typography.caption.copy(fontFamily = typography.monoFamily),
                            color = if (index == crumbs.lastIndex) colors.fg else colors.fg2,
                            maxLines = 1,
                        )
                    }
                }
            }
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, enabled = result != null && !loading) { load(result?.path) },
                contentAlignment = Alignment.Center,
            ) {
                if (loading) {
                    CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                } else {
                    Icon(RiffetIcons.Refresh, contentDescription = stringResource(Res.string.session_refresh), tint = colors.fg3, modifier = Modifier.size(16.dp))
                }
            }
        }

        // Favorite folders, shown only when the user has saved any.
        if (showFavorites) FolderFavoriteChips(
            favorites,
            currentPath = result?.path,
            onOpen = { load(it.path) },
            modifier = Modifier.padding(horizontal = SheetInset, vertical = 4.dp),
        )

        AnimatedSheetNotice(failure, SettingsNoticeKind.ERROR)
        if (showFavorites) AnimatedSheetNotice(favorites.error, SettingsNoticeKind.ERROR)
        AnimatedSheetNotice(error, SettingsNoticeKind.ERROR)

        // Initial load fades cleanly; navigating into/out of subdirectories follows directional motion.
        val dim by animateFloatAsState(if (loading && result != null) 0.5f else 1f, motion.effects(), label = "listingDim")
        AnimatedContent(
            targetState = result,
            modifier = Modifier.fillMaxWidth().weight(1f).graphicsLayer { alpha = dim },
            contentKey = { it?.path },
            transitionSpec = {
                val from = initialState?.path
                val to = targetState?.path
                if (from == null || to == null) pageMotion.revealTransition()
                else pageMotion.transition(forward = !from.startsWith(to.trimEnd('/') + "/"))
            },
            label = "directoryListing",
        ) { listing ->
            val entries = browseEntries(listing, showHidden)
            LazyColumn(state = rememberLazyListState(), modifier = Modifier.fillMaxSize()) {
                if (listing?.parent != null) {
                    item(key = "..") {
                        OptionRow(
                            label = "..",
                            description = listing.parent?.let { browseDisplayPath(it, listing.home) },
                            descriptionOverflow = TextOverflow.StartEllipsis,
                            icon = RiffetIcons.FolderOpen,
                            selected = false,
                            onClick = { load(listing.parent) },
                        )
                    }
                }
                items(entries, key = { it.name }) { entry ->
                    val path = browseChildPath(listing?.path.orEmpty(), entry.name)
                    OptionRow(
                        label = entry.name,
                        icon = RiffetIcons.Folder,
                        selected = false,
                        onClick = { load(path) },
                        tone = if (entry.hidden) colors.fg3 else null,
                    )
                }
                if (!loading && entries.isEmpty() && failure == null) {
                    item(key = "empty") {
                        Text(
                            text = stringResource(Res.string.session_empty_directory),
                            style = typography.bodySmall,
                            color = colors.fg3,
                            modifier = Modifier.fillMaxWidth().padding(SheetInset),
                        )
                    }
                }
            }
        }

        // Clean borderless footer: compact toggle chip on the left, primary confirm action on the right.
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            ToggleChip(
                label = stringResource(Res.string.session_show_hidden_files),
                selected = showHidden,
                onToggle = { showHidden = it },
            )
            Spacer(Modifier.weight(1f))
            HomeActionButton(
                label = if (busy) stringResource(Res.string.session_using_directory) else stringResource(Res.string.session_use_directory),
                enabled = result != null && !busy && !loading,
                primary = true,
                onClick = { result?.let { onPick(it.path) } },
            )
        }
    }
}
