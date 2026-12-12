package riffet.ui.team

import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import riffet.contracts.AgentIds
import riffet.ui.session.backendName
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.NativeBackendId
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.shared.RiffetApi
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.focus.blurOnTap
import riffet.ui.home.AssistantHomeParts
import riffet.ui.home.MemberComposer
import riffet.ui.home.memberSettings
import riffet.ui.session.SessionHeader
import riffet.ui.home.rememberMemberConfig
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.team_mode_fresh

/**
 * A member that the 团队 tab rests on without a conversation to show (mobile.md §9.12): a `fresh` member starting a
 * topic ([head] above a composer whose send opens it), a `continuous` member with no main conversation yet the
 * assistant's empty state. The bar is the tab's [header]. The conversation the composer makes comes back through
 * [onOpenSession].
 */
@Composable
internal fun MemberPage(
    store: SessionStore,
    api: RiffetApi?,
    member: AgentMember,
    project: Project?,
    header: SessionHeader,
    onOpenSession: (Session) -> Unit,
    onStarted: (String, String?, String) -> Unit,
    head: (@Composable () -> Unit)? = null,
) {
    val list by store.list.collectAsState()
    val config = rememberMemberConfig(api, member.id)
    val defaultMember = list.teamMembers?.firstOrNull { it.isDefault }
    val settings = remember(list.settings, config.backends, member.target, defaultMember?.target) { memberSettings(list.settings, member, defaultMember, config.backends) }
    if (project != null) LaunchedEffect(config, project.id, settings, list.backendRevision) { config.sync(project.id, settings, list.backendRevision) }
    val scroll = rememberScrollState()
    RiffetPageScaffold(
        modifier = Modifier.fillMaxSize().blurOnTap(),
        topBarTint = header.tint,
        glow = header.glow,
        topBar = { header.content {} },
    ) { insets ->
        if (project != null) MemberComposer(
            store = store, api = api, project = project, config = config,
            parts = AssistantHomeParts(
                cards = {}, onStarted = onStarted, member = member,
                docked = head?.let { content ->
                    { padding -> Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(top = padding.calculateTopPadding())) { content() } }
                },
            ),
            onOpenSession = onOpenSession,
            contentPadding = insets,
        )
    }
}

/**
 * What a `fresh` member is for and its mode, in the body while no topic is shown (mobile.md §9.12): a new topic not
 * yet sent, or a member with none. The topics themselves are the strip under the bar.
 */
@Composable
internal fun FreshMemberIntro(member: AgentMember) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    Column(Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset).padding(top = metrics.sectionGap)) {
        val description = member.description.orEmpty()
        if (description.isNotBlank()) Text(
            description, style = type.subhead, color = colors.fg2, textAlign = TextAlign.Center,
            maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.fillMaxWidth(),
        )
        val agent = member.target?.backendId?.let { riffet.ui.agents.agentName(it) }
        Text(
            listOfNotNull(stringResource(Res.string.team_mode_fresh), agent).joinToString(" · "),
            style = type.caption, color = colors.fg3, textAlign = TextAlign.Center, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth().padding(top = metrics.controlInset / 3),
        )
    }
}
