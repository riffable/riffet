package riffet.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.intl.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.parser.MarkdownParser
import org.jetbrains.compose.resources.stringResource
import riffet.shared.appUpdates
import riffet.ui.design.Group
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.Spinner
import riffet.ui.page.PageHost
import riffet.ui.page.PageStack
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.pageBackground
import riffet.ui.page.plus
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.timeline.MarkdownBody
import riffet.ui.timeline.TranscriptMarkdownFlavour
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun updateSummary(): String {
    val updates = appUpdates ?: return ""
    val state = updates.state.collectAsStateWhileShown()
    val version by remember(state) { derivedStateOf { state.value.takeIf { it.showBadge }?.available?.versionName } }
    return version?.let { stringResource(Res.string.update_available, it) }.orEmpty()
}

private enum class AboutRoute { ABOUT, UPDATE, NOTES }

@Composable
internal fun AppAboutPage(title: String, onBack: () -> Unit, searchTarget: SettingsSearchTarget? = null) {
    val pages = remember {
        PageStack(AboutRoute.ABOUT).apply {
            if (searchTarget?.id in setOf("about.check", "about.auto", "about.beta")) push(AboutRoute.UPDATE)
        }
    }
    PageHost(pages) { route, back ->
        val notes = { pages.push(AboutRoute.NOTES) }
        when (route) {
            AboutRoute.ABOUT -> SettingsPage(title, onBack, searchTarget = searchTarget) {
                AppAboutSection({ pages.push(AboutRoute.UPDATE) }, notes)
            }
            AboutRoute.UPDATE -> SoftwareUpdatePage(back, notes, searchTarget)
            AboutRoute.NOTES -> ReleaseNotesPage(back)
        }
    }
}

@Composable
internal fun ReleaseNotesPage(onBack: () -> Unit) {
    val updates = appUpdates ?: return
    val state by updates.state.collectAsStateWhileShown()
    val versions = state.history
    var selected by remember { mutableStateOf(state.available?.versionName) }
    val release = versions.find { it.versionName == selected } ?: versions.firstOrNull()
    if (release == null) {
        // A refresh can withdraw the last release while its notes are open.
        LaunchedEffect(Unit) { onBack() }
        return
    }
    val language = updateLanguage()
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    RiffetPageScaffold(
        modifier = Modifier.fillMaxSize().pageBackground(LocalRiffetSurfaces.current.page),
        topBar = { PageTopBar(stringResource(Res.string.update_notes), onBack) },
    ) { insets ->
        var attempt by remember { mutableIntStateOf(0) }
        var blocks by remember(release, language, attempt) { mutableStateOf<List<String>?>(null) }
        LaunchedEffect(release, language, attempt) {
            blocks = try {
                val source = updates.notes(release, language)
                withContext(Dispatchers.Default) { noteBlocks(source) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                emptyList()
            }
        }
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = insets.plus(start = metrics.pageInset, end = metrics.pageInset, bottom = metrics.sectionGap),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            item {
                Group(Modifier.bleed()) {
                    SettingsChoiceRow(
                        title = stringResource(Res.string.settings_app_version),
                        options = versions.map { it.versionName to it.versionName },
                        value = release.versionName, subtitle = release.publishedAt.substringBefore('T'),
                        onSelect = { selected = it },
                    )
                }
            }
            val content = blocks
            when {
                content == null -> item { Spinner() }
                content.isEmpty() -> item {
                    SettingsMessageBanner(stringResource(Res.string.update_notes_error), SettingsNoticeKind.ERROR,
                        stringResource(Res.string.settings_retry), { attempt++ })
                }
                else -> items(content) { block ->
                    MarkdownBody(block, colors.fg, typography.body, typography.monoSmall)
                }
            }
        }
    }
}

@Composable
internal fun updateLanguage() = if (Locale.current.language == "zh") "zh-Hans" else "en"

// A single list in the changelog can span hundreds of items. Keep fenced code and nested lists intact.
private fun noteBlocks(source: String): List<String> {
    val root = MarkdownParser(TranscriptMarkdownFlavour()).buildMarkdownTreeFromString(source)
    return root.children.flatMap { node ->
        if (node.type == MarkdownElementTypes.UNORDERED_LIST) node.children else listOf(node)
    }.map { source.substring(it.startOffset, it.endOffset) }.filter(String::isNotBlank)
}
