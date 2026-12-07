package riffet.ui.home

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import org.jetbrains.compose.resources.stringResource
import riffet.shared.DisplaySettings
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.focus.blurOnTap
import riffet.ui.onboarding.HomeSetupCard
import riffet.ui.theme.appearancePageBackground
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.needs_server_state
import riffet_mobile.shared.generated.resources.onboarding_brand

/** The 新会话 tab with no server: the page's scene over the brand, and the setup card where the composer goes. */
@Composable
internal fun ProjectHomeUnconnected(onOpenMenu: () -> Unit, modifier: Modifier = Modifier) {
    Box(modifier.fillMaxSize().appearancePageBackground(LocalRiffetSurfaces.current.page).blurOnTap()) {
        NewSessionPage(
            style = DisplaySettings.shared.newSessionStyle,
            place = NewSessionPlace(
                title = stringResource(Res.string.onboarding_brand), onTitle = null,
                server = stringResource(Res.string.needs_server_state), online = false,
            ),
            onOpenMenu = onOpenMenu,
        ) {
            HomeSetupCard(api = null, projects = emptyList(), onSelectProject = {}, onAddDirectory = null)
        }
    }
}
