package riffet.ui.git

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.BranchInfo
import riffet.contracts.PullRequestInfo
import riffet.ui.design.GroupField
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.Spinner
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.PageBarAction
import riffet.ui.page.PageBarProgress
import riffet.ui.settings.EditPage
import riffet.ui.settings.SettingsButton
import riffet.ui.settings.SettingsFootnote
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsPage
import riffet.ui.settings.SettingsRow
import riffet.ui.settings.SettingsSwitch
import riffet.ui.settings.SettingsValueRow
import riffet.ui.settings.SettingsActionRow
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.gitpr_base_label
import riffet_mobile.shared.generated.resources.gitpr_base_placeholder
import riffet_mobile.shared.generated.resources.gitpr_branch_upstream_label
import riffet_mobile.shared.generated.resources.gitpr_body_label
import riffet_mobile.shared.generated.resources.gitpr_body_locked
import riffet_mobile.shared.generated.resources.gitpr_body_placeholder
import riffet_mobile.shared.generated.resources.gitpr_check_failure
import riffet_mobile.shared.generated.resources.gitpr_check_neutral
import riffet_mobile.shared.generated.resources.gitpr_check_pending
import riffet_mobile.shared.generated.resources.gitpr_check_success
import riffet_mobile.shared.generated.resources.gitpr_checks
import riffet_mobile.shared.generated.resources.gitpr_checks_failed
import riffet_mobile.shared.generated.resources.gitpr_checks_passed
import riffet_mobile.shared.generated.resources.gitpr_checks_running
import riffet_mobile.shared.generated.resources.gitpr_conflicts
import riffet_mobile.shared.generated.resources.gitpr_create
import riffet_mobile.shared.generated.resources.gitpr_create_failed
import riffet_mobile.shared.generated.resources.gitpr_create_title
import riffet_mobile.shared.generated.resources.gitpr_draft
import riffet_mobile.shared.generated.resources.gitpr_gh_auth
import riffet_mobile.shared.generated.resources.gitpr_gh_unavailable
import riffet_mobile.shared.generated.resources.gitpr_hint_from
import riffet_mobile.shared.generated.resources.gitpr_hint_push
import riffet_mobile.shared.generated.resources.gitpr_load_failed
import riffet_mobile.shared.generated.resources.gitpr_no_pr
import riffet_mobile.shared.generated.resources.gitpr_open_external
import riffet_mobile.shared.generated.resources.gitpr_review_approved
import riffet_mobile.shared.generated.resources.gitpr_review_changes
import riffet_mobile.shared.generated.resources.gitpr_review_required
import riffet_mobile.shared.generated.resources.gitpr_remote_none
import riffet_mobile.shared.generated.resources.gitpr_state_closed
import riffet_mobile.shared.generated.resources.gitpr_state_draft
import riffet_mobile.shared.generated.resources.gitpr_state_merged
import riffet_mobile.shared.generated.resources.gitpr_state_open
import riffet_mobile.shared.generated.resources.gitpr_title
import riffet_mobile.shared.generated.resources.gitpr_title_label
import riffet_mobile.shared.generated.resources.gitpr_title_placeholder
import riffet_mobile.shared.generated.resources.gitpr_upstream_none
import riffet_mobile.shared.generated.resources.gitp_branch
import riffet_mobile.shared.generated.resources.git_refresh
import riffet_mobile.shared.generated.resources.settings_retry

@Composable
internal fun GitPullRequestPage(
    controller: GitPullRequestController,
    onBack: () -> Unit,
    onCreate: () -> Unit,
) {
    val state by controller.state.collectAsState()

    LaunchedEffect(controller) { controller.load() }

    SettingsPage(
        title = stringResource(Res.string.gitpr_title),
        onBack = onBack,
        actions = {
            if (state.loading) PageBarProgress()
            else PageBarAction(
                RiffetIcons.Refresh,
                stringResource(Res.string.git_refresh),
                onClick = { controller.load() },
            )
        },
    ) {
        val loadFallback = stringResource(Res.string.gitpr_load_failed)
        val pr = state.pr
        if (pr != null) {
            GitErrorBanner(gitPrErrorText(state.error, loadFallback))
            GitPrDetail(pr)
        } else {
            val errorText = gitPrErrorText(state.error, loadFallback)
            when {
                state.loading -> Box(
                    Modifier.fillMaxWidth().padding(vertical = 40.dp),
                    contentAlignment = Alignment.Center,
                ) { Spinner(size = 20.dp) }

                errorText != null -> GitPrUnavailable(errorText, isSetup = state.error != GitPrError.FAILED) {
                    controller.load()
                }

                else -> GitPrEmpty(state.branch, creating = state.creating, onCreate = onCreate)
            }
        }
    }
}

@Composable
private fun GitPrUnavailable(message: String, isSetup: Boolean, onRetry: () -> Unit) {
    SettingsGroup(title = "") {
        Column(Modifier.fillMaxWidth().padding(horizontal = LocalInterfaceStyle.current.metrics.rowPadding, vertical = 12.dp)) {
            Text(message, style = LocalRiffetTypography.current.bodySmall, color = LocalRiffetColors.current.fg3)
        }
    }
    if (!isSetup) {
        SettingsGroup(title = "") {
            SettingsActionRow(stringResource(Res.string.settings_retry), onClick = onRetry)
        }
    }
}

@Composable
private fun GitPrEmpty(branch: BranchInfo?, creating: Boolean, onCreate: () -> Unit) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    SettingsGroup(title = stringResource(Res.string.gitp_branch)) {
        SettingsValueRow(stringResource(Res.string.gitp_branch), branch?.branch ?: "…", mono = true)
        SettingsValueRow(
            stringResource(Res.string.gitpr_branch_upstream_label),
            branch?.upstream ?: stringResource(Res.string.gitpr_upstream_none),
            mono = true,
        )
    }
    if (branch != null && branch.remotes.isEmpty()) {
        SettingsFootnote(stringResource(Res.string.gitpr_remote_none))
    }
    SettingsButton(
        text = stringResource(Res.string.gitpr_create),
        onClick = onCreate,
        enabled = !creating && branch?.head != null && branch.remotes.isNotEmpty(),
        primary = true,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = metrics.groupInset, vertical = 8.dp),
    )
    Text(
        text = stringResource(Res.string.gitpr_no_pr),
        style = LocalRiffetTypography.current.caption,
        color = colors.fg3,
        modifier = Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun GitPrDetail(pr: PullRequestInfo) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val uriHandler = LocalUriHandler.current

    SettingsGroup(title = "") {
        GroupRow(
            title = pr.title,
            titleLines = 2,
            onClick = pr.url.takeIf(::isPrLink)?.let { url ->
                { runCatching { uriHandler.openUri(url) } }
            },
            trailing = {
                Icon(
                    RiffetIcons.ExternalLink,
                    contentDescription = stringResource(Res.string.gitpr_open_external),
                    tint = colors.fg3,
                    modifier = Modifier.size(metrics.smallIconSize),
                )
            },
        )
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = metrics.rowPadding, vertical = metrics.controlInset / 2),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                GitPrBadge(prStateLabel(pr), prStateTone(pr))
                pr.reviewDecision?.let { decision ->
                    gitPrReviewLabel(decision)?.let { label ->
                        GitPrBadge(label, gitPrReviewTone(decision))
                    }
                }
                if (pr.mergeable == "CONFLICTING") {
                    GitPrBadge(stringResource(Res.string.gitpr_conflicts), colors.danger)
                }
            }
            Text(
                text = "${pr.baseRefName} ← ${pr.headRefName}",
                style = typography.monoSmall,
                color = colors.fg3,
                maxLines = 1,
                overflow = TextOverflow.StartEllipsis,
            )
        }
        if (isPrLink(pr.url)) {
            SettingsActionRow(
                title = stringResource(Res.string.gitpr_open_external),
                leading = {
                    Icon(RiffetIcons.ExternalLink, contentDescription = null, tint = colors.accent, modifier = Modifier.size(metrics.iconSize))
                },
                onClick = { runCatching { uriHandler.openUri(pr.url) } },
            )
        }
    }

    if (pr.checks.state != "none") {
        GitPrChecks(pr)
    }
}

private fun isPrLink(url: String): Boolean =
    url.startsWith("https://", true) || url.startsWith("http://", true)

@Composable
private fun GitPrChecks(pr: PullRequestInfo) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val uriHandler = LocalUriHandler.current
    val items = pr.checks.items
    val passed = items.count { it.state == "success" }
    val running = items.count { it.state == "pending" }
    val failed = items.count { it.state == "failure" }
    val passedText = stringResource(Res.string.gitpr_checks_passed, passed, items.size)
    val runningText = if (running > 0) stringResource(Res.string.gitpr_checks_running, running) else null
    val failedText = if (failed > 0) stringResource(Res.string.gitpr_checks_failed, failed) else null
    val summary = listOfNotNull(passedText, runningText, failedText).joinToString(" · ")
    val successLabel = stringResource(Res.string.gitpr_check_success)
    val failureLabel = stringResource(Res.string.gitpr_check_failure)
    val pendingLabel = stringResource(Res.string.gitpr_check_pending)
    val neutralLabel = stringResource(Res.string.gitpr_check_neutral)

    SettingsGroup(title = stringResource(Res.string.gitpr_checks)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = metrics.rowPadding, vertical = metrics.controlInset / 2)) {
            Text(summary, style = LocalRiffetTypography.current.caption, color = colors.fg2)
        }
        items.forEach { check ->
            val stateLabel = when (check.state) {
                "success" -> successLabel
                "failure" -> failureLabel
                "pending" -> pendingLabel
                else -> neutralLabel
            }
            GroupRow(
                title = check.name,
                titleLines = 2,
                leading = { GitPrCheckIcon(check.state, stateLabel) },
                onClick = check.url?.takeIf(::isPrLink)?.let { url ->
                    { runCatching { uriHandler.openUri(url) } }
                },
                trailing = if (check.url.isNullOrBlank()) null else {
                    {
                        Icon(
                            RiffetIcons.ExternalLink,
                            contentDescription = null,
                            tint = colors.fg4,
                            modifier = Modifier.size(metrics.smallIconSize),
                        )
                    }
                },
            )
        }
    }
}

@Composable
private fun GitPrCheckIcon(state: String, label: String) {
    val colors = LocalRiffetColors.current
    val size = 18.dp
    when (state) {
        "success" -> Icon(RiffetIcons.CircleCheck, contentDescription = label, tint = colors.success, modifier = Modifier.size(size))
        "failure" -> Icon(RiffetIcons.Close, contentDescription = label, tint = colors.danger, modifier = Modifier.size(size))
        "pending" -> Spinner(size = 16.dp)
        else -> Icon(RiffetIcons.CircleDashed, contentDescription = label, tint = colors.fg4, modifier = Modifier.size(size))
    }
}

@Composable
private fun GitPrBadge(text: String, tone: androidx.compose.ui.graphics.Color) {
    val metrics = LocalInterfaceStyle.current.metrics
    val typography = LocalRiffetTypography.current
    Box(
        Modifier
            .clip(RoundedCornerShape(metrics.controlRadius))
            .background(tone.copy(alpha = 0.14f))
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(text, style = typography.caption, color = tone, maxLines = 1)
    }
}

@Composable
private fun prStateLabel(pr: PullRequestInfo): String = when {
    pr.state == "MERGED" -> stringResource(Res.string.gitpr_state_merged)
    pr.state == "CLOSED" -> stringResource(Res.string.gitpr_state_closed)
    pr.isDraft -> stringResource(Res.string.gitpr_state_draft)
    else -> stringResource(Res.string.gitpr_state_open)
}

@Composable
private fun prStateTone(pr: PullRequestInfo): androidx.compose.ui.graphics.Color {
    val colors = LocalRiffetColors.current
    return when {
        pr.state == "MERGED" -> colors.accent
        pr.state == "CLOSED" -> colors.danger
        pr.isDraft -> colors.fg3
        else -> colors.success
    }
}

@Composable
private fun gitPrReviewLabel(decision: String): String? = when (decision) {
    "APPROVED" -> stringResource(Res.string.gitpr_review_approved)
    "CHANGES_REQUESTED" -> stringResource(Res.string.gitpr_review_changes)
    "REVIEW_REQUIRED" -> stringResource(Res.string.gitpr_review_required)
    else -> null
}

@Composable
private fun gitPrReviewTone(decision: String): androidx.compose.ui.graphics.Color {
    val colors = LocalRiffetColors.current
    return when (decision) {
        "APPROVED" -> colors.success
        "CHANGES_REQUESTED" -> colors.danger
        else -> colors.warning
    }
}

@Composable
private fun gitPrErrorText(error: GitPrError?, fallback: String): String? = when (error) {
    null -> null
    GitPrError.GH_MISSING -> stringResource(Res.string.gitpr_gh_unavailable)
    GitPrError.GH_AUTH -> stringResource(Res.string.gitpr_gh_auth)
    GitPrError.FAILED -> fallback
}

/** The create form: title (blank = server fills from commits), description, base and draft. */
@Composable
internal fun GitCreatePullRequestPage(
    controller: GitPullRequestController,
    onBack: () -> Unit,
) {
    val state by controller.state.collectAsState()
    var title by remember { mutableStateOf("") }
    var body by remember { mutableStateOf("") }
    var base by remember { mutableStateOf("") }
    var draft by remember { mutableStateOf(false) }
    val titleText = title.trim()
    val titleGiven = titleText.isNotEmpty()
    val failureText = gitPrErrorText(state.createError, stringResource(Res.string.gitpr_create_failed))

    val branch = state.branch
    val branchName = branch?.branch.orEmpty()
    val pushesFirst = branch == null || branch.upstream == null || branch.ahead > 0
    val hint = if (pushesFirst) {
        stringResource(Res.string.gitpr_hint_push, branchName)
    } else {
        stringResource(Res.string.gitpr_hint_from, branchName)
    }

    EditPage(
        title = stringResource(Res.string.gitpr_create_title),
        onBack = onBack,
        dirty = title.isNotBlank() || body.isNotBlank() || base.isNotBlank() || draft,
        busy = state.creating,
        canSave = true,
        saveLabel = stringResource(Res.string.gitpr_create),
        onSave = {
            controller.create(title, body, base, draft) { onBack() }
        },
    ) {
        GitErrorBanner(failureText)
        SettingsFootnote(hint)
        SettingsGroup(title = stringResource(Res.string.gitpr_title_label)) {
            GroupField(
                value = title,
                onValueChange = { title = it },
                placeholder = stringResource(Res.string.gitpr_title_placeholder),
                enabled = !state.creating,
            )
        }
        SettingsGroup(title = stringResource(Res.string.gitpr_body_label)) {
            GroupField(
                value = body,
                onValueChange = { body = it },
                placeholder = if (titleGiven) stringResource(Res.string.gitpr_body_placeholder)
                else stringResource(Res.string.gitpr_body_locked),
                enabled = titleGiven && !state.creating,
                singleLine = false,
                minLines = 4,
            )
        }
        SettingsGroup(title = stringResource(Res.string.gitpr_base_label)) {
            GroupField(
                value = base,
                onValueChange = { base = it },
                placeholder = stringResource(Res.string.gitpr_base_placeholder),
                enabled = !state.creating,
                mono = true,
            )
        }
        SettingsGroup(title = "") {
            SettingsRow(title = stringResource(Res.string.gitpr_draft)) {
                SettingsSwitch(checked = draft, enabled = !state.creating) { draft = it }
            }
        }
    }
}
