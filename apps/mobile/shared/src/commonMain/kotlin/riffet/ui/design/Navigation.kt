package riffet.ui.design

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.LocalTextStyle
import androidx.compose.runtime.CompositionLocalProvider
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_jump_latest
import riffet_mobile.shared.generated.resources.session_jump_latest_unread

/** The chrome renderer is the only place deciding title alignment and platform bar metrics. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun StyleTopBar(
    title: @Composable () -> Unit,
    navigation: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    background: Color = LocalRiffetSurfaces.current.page,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val style = LocalInterfaceStyle.current
    val chrome = modifier.riffetMaterial(MaterialRole.TOP_BAR, RectangleShape, background)
    val colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent, scrolledContainerColor = Color.Transparent)
    val heading: @Composable () -> Unit = {
        CompositionLocalProvider(LocalTextStyle provides LocalRiffetTypography.current.barTitle) { title() }
    }
    RiffetMaterialContent {
        if (!style.components.navigation.centeredTitle) TopAppBar(
            title = heading, navigationIcon = navigation, actions = actions, modifier = chrome,
            colors = colors, windowInsets = WindowInsets(0, 0, 0, 0), expandedHeight = style.barHeight,
        ) else CenterAlignedTopAppBar(
            title = heading, navigationIcon = navigation, actions = actions, modifier = chrome,
            colors = colors, windowInsets = WindowInsets(0, 0, 0, 0), expandedHeight = style.barHeight,
        )
    }
}

/** Floating action for returning to the newest content in a transcript or terminal. */
@Composable
internal fun JumpToLatest(
    visible: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    unread: Boolean = false,
    label: String = stringResource(if (unread) Res.string.session_jump_latest_unread else Res.string.session_jump_latest),
) {
    val motion = LocalRiffetMotion.current
    AnimatedVisibility(visible = visible, modifier = modifier, enter = motion.popIn(), exit = motion.popOut()) {
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        Box(
            modifier = Modifier
                .size(metrics.controlHeight)
                .clip(CircleShape)
                .clickable(onClickLabel = label, role = Role.Button, onClick = onClick)
                .semantics { contentDescription = label },
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(metrics.buttonHeight)
                    .floatingShadow(CircleShape)
                    .clip(CircleShape)
                    .riffetMaterial(MaterialRole.CONTROL, CircleShape, LocalRiffetSurfaces.current.floating),
                contentAlignment = Alignment.Center,
            ) {
                Icon(RiffetIcons.ArrowDown, contentDescription = null, tint = colors.fg2, modifier = Modifier.size(metrics.buttonIconSize))
            }
            if (unread) Box(
                Modifier.align(Alignment.TopEnd).padding(top = 6.dp, end = 6.dp).size(8.dp).background(colors.accent, CircleShape),
            )
        }
    }
}
