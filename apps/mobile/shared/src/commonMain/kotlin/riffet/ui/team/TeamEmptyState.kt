package riffet.ui.team

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.EmptyState
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetButton
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.LocalTabContentBottomPadding
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.TabTopBar
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.team_empty
import riffet_mobile.shared.generated.resources.team_new_member
import riffet_mobile.shared.generated.resources.team_tab

/** Empty state for the 团队 tab when no active members exist yet. */
@Composable
internal fun TeamEmptyState(
    onNewMember: () -> Unit,
    onOpenMenu: (() -> Unit)? = null,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val bottomPadding = LocalTabContentBottomPadding.current
    RiffetPageScaffold(
        modifier = Modifier.fillMaxSize(),
        topBar = {
            if (onOpenMenu != null) {
                TabTopBar(
                    title = stringResource(Res.string.team_tab),
                    onOpenMenu = onOpenMenu,
                    prominent = true,
                )
            } else {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        stringResource(Res.string.team_tab),
                        style = typography.pageTitle.copy(fontWeight = EmphasisWeight),
                        color = colors.fg,
                    )
                }
            }
        },
    ) { insets ->
        EmptyState(
            message = stringResource(Res.string.team_empty),
            icon = RiffetIcons.Users,
            modifier = Modifier.padding(insets).padding(bottom = bottomPadding),
            actions = {
                RiffetButton(
                    text = stringResource(Res.string.team_new_member),
                    onClick = onNewMember,
                    primary = true,
                )
            },
        )
    }
}
