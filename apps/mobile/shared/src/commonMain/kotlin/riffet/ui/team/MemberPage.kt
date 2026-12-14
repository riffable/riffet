package riffet.ui.team

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.shared.RiffetApi
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.NewSessionMarkSize
import riffet.ui.design.NewSessionPlaceGap
import riffet.ui.focus.blurOnTap
import riffet.ui.home.AssistantHomeParts
import riffet.ui.home.HomeStageScene
import riffet.ui.home.MemberComposer
import riffet.ui.home.NewSessionStage
import riffet.ui.home.NewSessionTitle
import riffet.ui.home.memberSettings
import riffet.ui.home.rememberMemberConfig
import riffet.ui.home.rememberNewSessionFold
import riffet.ui.icons.LiveBrandMark
import riffet.ui.page.LocalTabletPanes
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.session.SessionHeader
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.team_mode_fresh

/**
 * A member's new-session page on the 团队 tab: shares [NewSessionStage] and [HomeStageScene] with
 * [riffet.ui.home.NewSessionPage], so starting a session with a member is structurally identical
 * to the main New Session page (centred mark + caption above, bottom-docked merged composer below).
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
    val list by store.list.collectAsState() // compose-pitfalls: allow pushed member page
    val colors = LocalRiffetColors.current
    val config = rememberMemberConfig(api, member.id)
    val defaultMember = list.teamMembers?.firstOrNull { it.isDefault }
    val settings = remember(list.settings, config.backends, member.target, defaultMember?.target) { memberSettings(list.settings, member, defaultMember, config.backends) }
    if (project != null) LaunchedEffect(config, project.id, settings, list.backendRevision) { config.sync(project.id, settings, list.backendRevision) }
    val fold = rememberNewSessionFold()
    val tablet = LocalTabletPanes.current != null
    RiffetPageScaffold(
        modifier = Modifier.fillMaxSize().blurOnTap(),
        solidTopBar = true,
        topBarTint = header.tint,
        glow = header.glow,
        topBar = { header.content {} },
    ) { insets ->
        val composer: @Composable () -> Unit = {
            if (project != null) MemberComposer(
                store = store,
                api = api,
                project = project,
                config = config,
                parts = AssistantHomeParts(cards = {}, onStarted = onStarted, member = member),
                onOpenSession = onOpenSession,
                contentPadding = insets,
            )
        }
        val mark: @Composable () -> Unit = {
            if (member.isDefault) LiveBrandMark(modifier = Modifier.fillMaxSize(), fg = colors.fg, accent = colors.accent)
            else MemberAvatar(member, NewSessionMarkSize)
        }
        val caption: @Composable () -> Unit = { MemberStageCaption(member) }
        if (tablet) {
            HomeStageScene(fold = fold, insets = insets, mark = mark, caption = caption, centeredDock = composer)
        } else {
            NewSessionStage(
                insets = insets,
                scene = { HomeStageScene(fold = fold, insets = insets, mark = mark, caption = caption) },
                bottom = composer,
            )
        }
    }
}

@Composable
private fun MemberStageCaption(member: AgentMember) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val description = member.description.orEmpty().trim()
    val freshLine = if (!member.continuous) {
        val agent = member.target?.backendId?.let { riffet.ui.agents.agentName(it) }
        listOfNotNull(stringResource(Res.string.team_mode_fresh), agent).joinToString(" · ")
    } else null
    Column(
        modifier = Modifier.padding(horizontal = metrics.pageInset),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        NewSessionTitle(
            title = member.name,
            chevron = false,
            style = typography.largeTitle,
            chevronSize = metrics.smallIconSize,
            minFontSize = typography.pageTitle.fontSize,
        )
        if (description.isNotEmpty()) {
            Spacer(Modifier.height(NewSessionPlaceGap / 2))
            Text(
                text = description,
                style = typography.subhead,
                color = colors.fg3,
                textAlign = TextAlign.Center,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (!freshLine.isNullOrBlank()) {
            Spacer(Modifier.height(if (description.isNotEmpty()) metrics.controlInset / 3 else NewSessionPlaceGap / 2))
            Text(
                text = freshLine,
                style = typography.caption,
                color = colors.fg3,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** Kept for callers; MemberStageCaption now renders member identity inside [HomeStageScene]. */
@Composable
internal fun FreshMemberIntro(member: AgentMember) {
    MemberStageCaption(member)
}
