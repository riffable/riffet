package riffet.ui.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.theme.rememberTabWarmup
import androidx.compose.ui.graphics.vector.ImageVector
import org.jetbrains.compose.resources.StringResource
import org.jetbrains.compose.resources.stringResource
import riffet.shared.AppLanguage
import riffet.shared.AppLanguages
import riffet.shared.DeviceControl
import riffet.shared.DisplaySettings
import riffet.shared.NativeFeature
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import riffet.ui.design.GroupRow
import riffet.ui.design.GroupTitle
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.shared.appLanguageSupported
import riffet.shared.supported
import riffet.ui.icons.IconPackState
import riffet.ui.icons.RiffetIcons
import riffet.shared.ThemeMode
import riffet.ui.app.title
import riffet.ui.theme.ThemeEntry
import riffet_mobile.shared.generated.resources.*

/**
 * The settings home's groups (mobile.md §2.4「设置首页」): first what this phone keeps for itself, then what lives on
 * the server it is connected to. A [server] group names that server at the end of its title, so the pages under it
 * need not say where their values are kept.
 */
internal enum class SettingsGroupKey(val title: StringResource, val server: Boolean) {
    APPEARANCE(Res.string.settings_appearance, false),
    GENERAL(Res.string.settings_general, false),
    MODELS(Res.string.settings_group_models, true),
    FEATURES(Res.string.settings_group_features, true),
    CONNECTION(Res.string.settings_group_access, true),
    SUPPORT(Res.string.settings_extra_group_support, false),
}

/**
 * Each row of the settings home, in its order. Most open a page; a [choice] row picks its value in place (a menu or
 * a picker sheet) and has no page of its own.
 */
internal enum class SettingsSection(
    val title: StringResource,
    val group: SettingsGroupKey,
    val icon: ImageVector,
    val serverSettings: Boolean = false,
    val choice: Boolean = false,
) {
    THEME_MODE(Res.string.settings_color_mode, SettingsGroupKey.APPEARANCE, RiffetIcons.Moon, choice = true),
    APPEARANCE(Res.string.settings_theme, SettingsGroupKey.APPEARANCE, RiffetIcons.Palette),
    STYLE(Res.string.settings_interface_style, SettingsGroupKey.APPEARANCE, RiffetIcons.LayoutPanelTop),
    TYPOGRAPHY(Res.string.settings_typography, SettingsGroupKey.APPEARANCE, RiffetIcons.Type),
    ICONS(Res.string.settings_icons, SettingsGroupKey.APPEARANCE, RiffetIcons.Shapes),
    MOTION(Res.string.settings_motion, SettingsGroupKey.APPEARANCE, RiffetIcons.Blend),
    LANGUAGE(Res.string.settings_language, SettingsGroupKey.GENERAL, RiffetIcons.Globe, choice = true),
    LAUNCH_TAB(Res.string.settings_launch_tab, SettingsGroupKey.GENERAL, RiffetIcons.AppWindow, choice = true),
    NOTIFICATIONS(Res.string.settings_notifications, SettingsGroupKey.GENERAL, RiffetIcons.Bell),
    GESTURES(Res.string.settings_gestures, SettingsGroupKey.GENERAL, RiffetIcons.Pointer),
    INTERACTION(Res.string.settings_input, SettingsGroupKey.GENERAL, RiffetIcons.Keyboard, true),
    BACKENDS(Res.string.settings_agent_settings, SettingsGroupKey.MODELS, RiffetIcons.SquareTerminal, true),
    PROVIDERS(Res.string.settings_model_providers, SettingsGroupKey.MODELS, RiffetIcons.Layers, true),
    AUXILIARY(Res.string.settings_auxiliary_models, SettingsGroupKey.MODELS, RiffetIcons.Brain, true),
    ASSISTANT(Res.string.assistant_settings_title, SettingsGroupKey.FEATURES, RiffetIcons.Bot, true),
    TASK_BOARD(Res.string.task_board_title, SettingsGroupKey.FEATURES, RiffetIcons.SquareKanban, true),
    EXTENSIONS(Res.string.settings_extra_section_extensions, SettingsGroupKey.FEATURES, RiffetIcons.Puzzle),
    PLUGINS(Res.string.plugins_title, SettingsGroupKey.FEATURES, RiffetIcons.LayoutGrid),
    FILES(Res.string.settings_extra_section_files, SettingsGroupKey.FEATURES, RiffetIcons.FilePenLine, true),
    CONNECTION(Res.string.settings_connection_access, SettingsGroupKey.CONNECTION, RiffetIcons.Wifi),
    NETWORK_CHANNELS(Res.string.settings_network_capability, SettingsGroupKey.CONNECTION, RiffetIcons.Shield),
    DEVICES(Res.string.settings_extra_section_devices, SettingsGroupKey.CONNECTION, RiffetIcons.Smartphone),
    SERVICE(Res.string.settings_extra_section_service, SettingsGroupKey.CONNECTION, RiffetIcons.Activity),
    DIAGNOSTICS(Res.string.settings_extra_section_diagnostics, SettingsGroupKey.SUPPORT, RiffetIcons.Bug),
    ABOUT(Res.string.settings_extra_section_about, SettingsGroupKey.SUPPORT, RiffetIcons.Info);

    val label: String @Composable get() = stringResource(title)

    /** Reads or writes the paired server's data: without a connection it shows the empty state instead of a page. */
    val needsServer: Boolean get() = serverSettings || this == EXTENSIONS || this == PLUGINS || this == PROVIDERS || this == BACKENDS ||
        this == DEVICES || this == SERVICE

    val available: Boolean get() = when (this) {
        LANGUAGE -> appLanguageSupported
        NOTIFICATIONS -> NativeFeature.ALERTS.supported || NativeFeature.BACKGROUND_WATCH.supported
        NETWORK_CHANNELS -> riffet.netcap.NetworkChannels.all.isNotEmpty()
        else -> true
    }
}

@Composable
internal fun appLanguageLabel(language: AppLanguage): String = stringResource(when (language) {
    AppLanguage.SYSTEM -> Res.string.settings_language_system
    AppLanguage.CHINESE -> Res.string.settings_language_chinese
    AppLanguage.ENGLISH -> Res.string.settings_language_english
})

internal val availableSectionGroups: List<Pair<SettingsGroupKey, List<SettingsSection>>>
    get() = SettingsSection.entries.filter { it.available }.groupBy { it.group }.toList()

/**
 * The settings home's rows (mobile.md §2.4「设置首页」), group by group. A row's value says what is set in words a
 * reader uses: the server's name, not its address; two parts that read the same are written once.
 */
@Composable
internal fun SectionList(
    themeMode: ThemeMode, onThemeModeChange: (ThemeMode) -> Unit,
    themes: List<ThemeEntry>, themeId: String,
    /** The connected server's name; empty without one. */
    server: String,
    iconPacks: IconPackState, connected: Boolean = true,
    /** A choice row a search result landed on: it opens as if tapped, then [onChoiceOpened] clears it. */
    openChoice: SettingsSection? = null,
    onChoiceOpened: () -> Unit = {},
    tablet: Boolean = false,
    selected: SettingsSection? = null,
    onSelect: (SettingsSection) -> Unit,
) {
    val groups = availableSectionGroups
    val ready = rememberTabWarmup(groups.size, immediate = tablet || openChoice != null)
    groups.take(ready).forEach { (group, sections) ->
        SettingsSectionGroup(
            group = group,
            sections = sections,
            themeMode = themeMode,
            onThemeModeChange = onThemeModeChange,
            themes = themes,
            themeId = themeId,
            server = server,
            iconPacks = iconPacks,
            connected = connected,
            openChoice = openChoice,
            onChoiceOpened = onChoiceOpened,
            tablet = tablet,
            selected = selected,
            onSelect = onSelect,
        )
    }
}

/**
 * The settings home's rows as lazy items, one item per group so only visible groups compose on frame 1.
 * Shares per-group rendering with [SectionList].
 */
internal fun LazyListScope.sectionListItems(
    themeMode: ThemeMode, onThemeModeChange: (ThemeMode) -> Unit,
    themes: List<ThemeEntry>, themeId: String,
    /** The connected server's name; empty without one. */
    server: String,
    iconPacks: IconPackState, connected: Boolean = true,
    /** A choice row a search result landed on: it opens as if tapped, then [onChoiceOpened] clears it. */
    openChoice: SettingsSection? = null,
    onChoiceOpened: () -> Unit = {},
    tablet: Boolean = false,
    selected: SettingsSection? = null,
    onSelect: (SettingsSection) -> Unit,
) {
    availableSectionGroups.forEach { (group, sections) ->
        item(key = group.name, contentType = "group") {
            SettingsSectionGroup(
                group = group,
                sections = sections,
                themeMode = themeMode,
                onThemeModeChange = onThemeModeChange,
                themes = themes,
                themeId = themeId,
                server = server,
                iconPacks = iconPacks,
                connected = connected,
                openChoice = openChoice,
                onChoiceOpened = onChoiceOpened,
                tablet = tablet,
                selected = selected,
                onSelect = onSelect,
            )
        }
    }
}

@Composable
private fun SettingsSectionGroup(
    group: SettingsGroupKey,
    sections: List<SettingsSection>,
    themeMode: ThemeMode,
    onThemeModeChange: (ThemeMode) -> Unit,
    themes: List<ThemeEntry>,
    themeId: String,
    server: String,
    iconPacks: IconPackState,
    connected: Boolean,
    openChoice: SettingsSection?,
    onChoiceOpened: () -> Unit,
    tablet: Boolean,
    selected: SettingsSection?,
    onSelect: (SettingsSection) -> Unit,
) {
    val display = DisplaySettings.shared
    val theme = if (group == SettingsGroupKey.APPEARANCE) {
        val appearance = riffet.ui.theme.LocalAppearanceResources.current
        appearance?.effective?.palette?.title?.let { riffet.ui.theme.localizedAppearanceTitle(it) }
            ?: themes.firstOrNull { it.id == themeId }?.name ?: themes.first().name
    } else ""
    val deviceAllowed = if (group == SettingsGroupKey.CONNECTION) {
        remember { DeviceControl.allowed }.collectAsStateWhileShown().value
    } else false
    val hasTeam = if (group == SettingsGroupKey.GENERAL) riffet.ui.app.LocalHasTeam.current else false
    val title = stringResource(group.title)
    val serverLabel = server.takeIf { group.server && connected && it.isNotEmpty() }
    val rows: @Composable () -> Unit = {
        sections.forEach { section ->
            val icon: @Composable () -> Unit = { SettingsRowIcon(section.icon) }
            when (section) {
                SettingsSection.THEME_MODE -> SettingsChoiceRow(
                    title = section.label,
                    options = ThemeMode.entries.map { it.name to themeModeLabel(it) },
                    value = themeMode.name, leading = icon,
                    openRequest = openChoice == section, onOpened = onChoiceOpened,
                    onSelect = { name -> ThemeMode.entries.firstOrNull { it.name == name }?.let(onThemeModeChange) },
                )
                SettingsSection.LANGUAGE -> SettingsChoiceRow(
                    title = section.label,
                    options = AppLanguage.entries.map { it.name to appLanguageLabel(it) },
                    value = AppLanguages.current.name, leading = icon,
                    openRequest = openChoice == section, onOpened = onChoiceOpened,
                    onSelect = { name -> AppLanguage.entries.firstOrNull { it.name == name }?.let(AppLanguages::change) },
                )
                SettingsSection.LAUNCH_TAB -> SettingsChoiceRow(
                    title = section.label,
                    options = riffet.ui.app.HomeTab.entries.map { it.key to stringResource(it.title(hasTeam)) },
                    value = riffet.ui.app.homeTabKey(display.launchTab), leading = icon,
                    openRequest = openChoice == section, onOpened = onChoiceOpened,
                    onSelect = display::changeLaunchTab,
                )
                else -> {
                    val offline = !connected && (section.needsServer || section == SettingsSection.CONNECTION)
                    val summary = if (offline) stringResource(Res.string.needs_server_state) else when (section) {
                        SettingsSection.STYLE -> interfaceStyleLabel(display.interfaceStyle) + " · " + surfaceMaterialLabel(display.surfaceMaterial)
                        SettingsSection.APPEARANCE -> theme
                        SettingsSection.TYPOGRAPHY -> listOf(textSizeLabel(display.textSize), spacingLabel(display.spacing)).distinct().joinToString(" · ")
                        SettingsSection.ICONS -> iconPacks.choices.firstOrNull { it.id == iconPacks.selected }?.title
                            ?.let { riffet.ui.theme.localizedAppearanceTitle(it) }.orEmpty()
                        SettingsSection.MOTION -> pageAnimationLabel(display.pageAnimation)
                        SettingsSection.ABOUT -> updateSummary()
                        SettingsSection.CONNECTION -> server
                        SettingsSection.NETWORK_CHANNELS -> networkChannelsSummary()
                        SettingsSection.DEVICES -> if (DeviceControl.platform != null && deviceAllowed) stringResource(Res.string.settings_allowed) else ""
                        else -> ""
                    }
                    if (tablet) {
                        val shape = RoundedCornerShape(LocalInterfaceStyle.current.metrics.rowRadius)
                        val modifier = if (selected == section) Modifier.clip(shape).background(LocalRiffetSurfaces.current.rowSelected) else Modifier
                        GroupRow(section.label, modifier = modifier, leading = icon,
                            value = summary.takeIf { section == SettingsSection.ABOUT && it.isNotEmpty() }, onClick = { onSelect(section) })
                    } else SettingsNavigationRow(section.label, summary, section.icon, muted = offline) { onSelect(section) }
                }
            }
        }
    }
    if (tablet) {
        Column(Modifier.fillMaxWidth()) {
            GroupTitle(title, value = serverLabel)
            rows()
        }
    } else SettingsGroup(title, value = serverLabel, content = rows)
}

@Composable
internal fun themeModeLabel(mode: ThemeMode): String = stringResource(when (mode) {
    ThemeMode.SYSTEM -> Res.string.settings_theme_mode_system
    ThemeMode.LIGHT -> Res.string.settings_theme_mode_light
    ThemeMode.DARK -> Res.string.settings_theme_mode_dark
})

/**
 * A settings row's leading glyph: bare, 22 with the 1.25 stroke, in the row's own text colour (mobile.md §3); the
 * style's tonal tile where it draws icons on tiles.
 */
@Composable
internal fun SettingsRowIcon(glyph: ImageVector) {
    val style = riffet.ui.design.LocalInterfaceStyle.current
    val colors = riffet.ui.theme.LocalRiffetColors.current
    if (style.variants.settingsIcons == riffet.ui.design.SettingsIconPresentation.TONAL) riffet.ui.design.IconTile(glyph, colors.accent)
    else riffet.ui.icons.Icon(glyph, null, androidx.compose.ui.Modifier.size(style.metrics.iconSize), colors.fg)
}
