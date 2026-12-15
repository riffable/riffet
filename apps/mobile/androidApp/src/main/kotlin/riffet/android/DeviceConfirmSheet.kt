package riffet.android

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import riffet.shared.DisplaySettings
import riffet.shared.PreferenceKeys
import riffet.shared.ThemeId
import riffet.shared.ThemeMode
import riffet.shared.createAppPreferences
import riffet.ui.app.rememberRiffetSheetMetrics
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetButton
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.RiffetTheme
import riffet.ui.theme.themeCatalog

/**
 * The owner's confirmation of an irreversible step or a pre-authorisation, over the app being
 * driven. It shows what the device read itself (app, button, typed text); the agent's own words
 * appear only as the pre-authorisation's summary.
 */
@Composable
internal fun DeviceConfirmSheet(request: ConfirmRequest, onAllow: () -> Unit, onDeny: () -> Unit) {
    SheetTheme {
        val colors = LocalRiffetColors.current
        val typography = LocalRiffetTypography.current
        val surfaces = LocalRiffetSurfaces.current
        val metrics = rememberRiffetSheetMetrics()
        val sheetShape = RoundedCornerShape(topStart = metrics.groupRadius, topEnd = metrics.groupRadius)
        val quoteShape = RoundedCornerShape(metrics.controlRadius)
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(surfaces.scrim)
                .clickable(onClick = {}, indication = null, interactionSource = null),
            contentAlignment = Alignment.BottomCenter,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = metrics.sheetMaxWidth)
                    .fillMaxWidth()
                    .clip(sheetShape)
                    .background(surfaces.floating)
                    .navigationBarsPadding()
                    .padding(horizontal = metrics.pageInset, vertical = metrics.rowPadding),
            ) {
                Text(request.title(androidx.compose.ui.platform.LocalContext.current), style = typography.title, color = colors.fg)
                request.app?.let {
                    Spacer(Modifier.height(metrics.controlInset / 3))
                    Text(it, style = typography.caption, color = colors.fg3)
                }
                val quoted = request.content ?: request.target
                if (!request.summary.isNullOrBlank()) {
                    Spacer(Modifier.height(metrics.controlInset))
                    Text(request.summary, style = typography.body, color = colors.fg2)
                }
                if (!quoted.isNullOrBlank()) {
                    Spacer(Modifier.height(metrics.controlInset))
                    Text(
                        quoted,
                        style = typography.body,
                        color = colors.fg,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 240.dp)
                            .clip(quoteShape)
                            .background(surfaces.press)
                            .verticalScroll(rememberScrollState())
                            .padding(metrics.controlInset),
                    )
                }
                request.validMinutes?.let {
                    Spacer(Modifier.height(metrics.controlInset * 2 / 3))
                    Text(stringResource(riffet.shared.R.string.host_device_grant_valid, it), style = typography.caption, color = colors.fg3)
                }
                Spacer(Modifier.height(metrics.sectionGap))
                // Allow leads as the filled primary; deny is the secondary one below it.
                Column(verticalArrangement = Arrangement.spacedBy(metrics.controlInset * 2 / 3)) {
                    RiffetButton(stringResource(riffet.shared.R.string.host_device_confirm_allow), primary = true, onClick = onAllow, modifier = Modifier.fillMaxWidth())
                    RiffetButton(stringResource(riffet.shared.R.string.host_device_confirm_deny), primary = false, onClick = onDeny, modifier = Modifier.fillMaxWidth())
                }
            }
        }
    }
}

/** The reader's theme, as the quick chat sheet reads it. */
@Composable
private fun SheetTheme(content: @Composable () -> Unit) {
    val preferences = createAppPreferences()
    val dark = when (preferences.themeMode()) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val themes = themeCatalog(null)
    val id = ThemeId.stored(preferences.string(PreferenceKeys.THEME_ID))
    val display = DisplaySettings.shared
    val resources = riffet.ui.app.rememberAppearanceResources(RiffetHost.connection.apiOrNull())
    val density = LocalDensity.current
    CompositionLocalProvider(
        LocalDensity provides Density(density.density, density.fontScale * display.textSize.scale),
        riffet.ui.theme.LocalAppearanceResources provides resources,
    ) {
        RiffetTheme(
            darkTheme = dark, entry = resources?.palette ?: themes.firstOrNull { it.id == id } ?: themes.first(),
            uiFont = resources?.uiFont, monoFont = resources?.monoFont,
            interfaceStyle = display.interfaceStyle, amoled = display.amoled,
            surfaceMaterial = display.surfaceMaterial, materialStrength = display.materialStrength, content = content,
        )
    }
}
