package riffet.ui.design

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.material3.Typography
import androidx.compose.runtime.Immutable
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp
import riffet.shared.InterfaceStyle
import riffet.ui.theme.RiffetDefaultTypography
import riffet.ui.theme.RiffetTypography

/** The only style identity dispatch. Components consume independent recipes. */
@Immutable
internal data class ThemePreset(
    val dimensions: Map<String, Double>,
    val variants: DesignVariants,
    val components: ComponentRecipes,
    val typography: TypographyDefaults,
    val motion: Map<String, Double>,
    val motionEasing: CubicBezierEasing,
    val mutedNativeContainer: Boolean = true,
)

@Immutable
internal data class TypographyDefaults(
    val native: Typography,
    val shared: RiffetTypography,
    val mapSharedAliases: Boolean = false,
)

private fun typographyDefaults(
    native: Typography,
    subhead: TextStyle = native.titleSmall,
    footnote: TextStyle = native.bodySmall,
    buttonSize: TextUnit = 14.sp,
    buttonSmall: TextStyle = native.labelLarge.copy(fontSize = buttonSize),
    dialogTitle: TextStyle = native.headlineSmall,
    dialogBody: TextStyle = native.bodyMedium,
    /** Material's menu items are 14sp; a style may keep body size. */
    menu: TextStyle = native.bodyMedium,
    pageTitle: TextStyle = native.titleLarge,
    row: TextStyle = native.bodyLarge,
    objectTitle: TextStyle = native.titleMedium,
    objectDetail: TextStyle = subhead,
    objectMeta: TextStyle = native.bodySmall,
    mapSharedAliases: Boolean = false,
) = TypographyDefaults(native, RiffetDefaultTypography.copy(
    title = native.titleLarge, barTitle = native.titleLarge, largeTitle = native.headlineLarge,
    body = native.bodyLarge, bodySmall = native.bodyMedium, subhead = subhead,
    caption = native.bodySmall, label = native.labelLarge, headline = native.titleMedium,
    footnote = footnote, button = native.labelLarge.copy(fontSize = buttonSize),
    buttonSmall = buttonSmall, input = native.bodyLarge,
    segmented = native.labelLarge.copy(fontSize = buttonSize), menu = menu,
    dialogTitle = dialogTitle, dialogBody = dialogBody, pageTitle = pageTitle, row = row,
    objectTitle = objectTitle, objectDetail = objectDetail, objectMeta = objectMeta,
), mapSharedAliases)

// Keep the platform's font and user font scale; avoid Latin tracking opening up Chinese labels.
internal val MaterialStyleTypography = Typography().run {
    copy(
        headlineLarge = headlineLarge.copy(letterSpacing = 0.sp, fontWeight = FontWeight.Medium),
        titleLarge = titleLarge.copy(letterSpacing = 0.sp, fontWeight = FontWeight.Medium),
        bodyLarge = bodyLarge.copy(letterSpacing = 0.sp),
        bodyMedium = bodyMedium.copy(letterSpacing = 0.sp),
        bodySmall = bodySmall.copy(letterSpacing = 0.sp),
        labelLarge = labelLarge.copy(letterSpacing = 0.sp),
    )
}

private val MaterialPreset = ThemePreset(
    dimensions = emptyMap(), variants = DesignVariants(SettingsIconPresentation.PLAIN, NavigationPresentation.FLAT, HomeTabPresentation.UNDERLINE, SecondaryButtonPresentation.TONAL),
    components = ComponentRecipes(), typography = typographyDefaults(MaterialStyleTypography),
    motion = DefaultMotionTokens, motionEasing = StandardMotionEasing,
)
// The app's own style: the shared components throughout, the theme's colour in three tiers (riffet-style.md §4),
// white plain pages and grey grouped ones, and rows in regular weight so a title or an unread row stands out.
// Six sizes (android.md §10, mobile.md §1.1): page title 20/26 on the tab roots, title 17/22 (bars, sheets, panels,
// dialogs), body 16/24 for prose and the composer only, row 15/20, secondary 13/18, meta 12/16. UI text runs at
// about 1.33 line height; 1.5 is for prose. 28 is left to onboarding's headline and the new-session page's project name.
// The conversation list's rows are a step larger, as on the iPhone (`MOBILE_OBJECT_ROW_TEXT`): 16/22, 14/20, time 13/18.
private val RiffetPageTitle = MaterialStyleTypography.titleLarge.copy(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.Medium)
private val RiffetStyleTypography = MaterialStyleTypography.copy(
    headlineLarge = MaterialStyleTypography.headlineLarge.copy(fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.Medium),
    headlineSmall = MaterialStyleTypography.headlineSmall.copy(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.Medium),
    titleLarge = MaterialStyleTypography.titleLarge.copy(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.Medium),
    titleMedium = MaterialStyleTypography.titleMedium.copy(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Normal, letterSpacing = 0.sp),
    titleSmall = MaterialStyleTypography.titleSmall.copy(fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Normal, letterSpacing = 0.sp),
    bodyMedium = MaterialStyleTypography.bodyMedium.copy(fontSize = 13.sp, lineHeight = 18.sp),
    bodySmall = MaterialStyleTypography.bodySmall.copy(fontSize = 12.sp, lineHeight = 16.sp),
    labelLarge = MaterialStyleTypography.labelLarge.copy(fontSize = 15.sp, lineHeight = 20.sp),
)
private val RiffetPreset = ThemePreset(
    dimensions = RiffetDimensions,
    variants = DesignVariants(SettingsIconPresentation.PLAIN, NavigationPresentation.FLOATING, HomeTabPresentation.UNDERLINE, SecondaryButtonPresentation.PLAIN),
    components = ComponentRecipes(
        controls = ControlRecipe(buttons = ComponentBackend.SHARED, switches = ComponentBackend.SHARED,
            choices = ComponentBackend.SHARED, chips = ComponentBackend.SHARED,
            segments = SegmentPresentation.SLIDING, segmentShadow = true, inline = InlinePresentation.TRANSPARENT, bareChips = true,
            filledDialogActions = true),
        inputs = InputRecipe(fields = ComponentBackend.SHARED, sliders = ComponentBackend.SHARED),
        lists = ListRecipe(dividers = false, roundedSelection = true, movingRows = true, plainMenuRows = true,
            trailingMenuIcons = true, outlinedMenu = true, grouped = true, accentSections = false,
            sectionBackground = false, focusBorder = true, compactChevron = true,
            valueBelowLabel = false, groupSeparatorLine = false, selectionAtEnd = true, plainObjectMarks = true),
        navigation = NavigationRecipe(topBar = ComponentBackend.SHARED, largeTitle = ComponentBackend.SHARED,
            capsulePanel = true, capsuleIndicator = true, accentSelection = true, collapsingTitle = false,
            rail = ComponentBackend.SHARED, tabs = ComponentBackend.SHARED, badges = ComponentBackend.SHARED),
        sheets = SheetRecipe(insetFloating = false, nativeDragHandle = false, dragHandle = false, flatRows = true, headerLine = false, compactHeader = true),
        dialogs = DialogRecipe(backend = ComponentBackend.SHARED),
        composer = ComposerRecipe(tonal = false, settingsSurface = false),
        // Plain pages are the palette's paper and a card on them is a quiet step of ink; grouped pages are a step
        // darker so their raised cards read; floating chrome is the raised paper. Tone separates surfaces, so nothing
        // is outlined and the only lines left are the soft ones between a card's rows.
        surfaces = SurfaceRecipe(groupedPageMix = 0.03f, card = CardPresentation.STEPPED,
            pressAlpha = 0.06f, transparentInput = false,
            navigationAlpha = 0.96f, scrimAlpha = 0.28f, tonalSecondary = false, accentThumb = false,
            softLines = true, neutralFills = true),
        ripple = false,
    ),
    typography = typographyDefaults(RiffetStyleTypography, subhead = RiffetStyleTypography.titleSmall,
        footnote = RiffetStyleTypography.titleSmall, buttonSize = 15.sp,
        buttonSmall = RiffetStyleTypography.labelLarge.copy(fontSize = 13.sp, lineHeight = 18.sp),
        dialogTitle = RiffetStyleTypography.headlineSmall, dialogBody = RiffetStyleTypography.titleMedium,
        menu = RiffetStyleTypography.titleMedium, pageTitle = RiffetPageTitle, row = RiffetStyleTypography.titleMedium,
        objectTitle = RiffetStyleTypography.titleMedium.merge(MobileObjectRowTitleText),
        objectDetail = RiffetStyleTypography.titleSmall.merge(MobileObjectRowDetailText),
        objectMeta = RiffetStyleTypography.titleSmall),
    motion = RiffetMotionTokens, motionEasing = StandardMotionEasing, mutedNativeContainer = false,
)
internal fun themePreset(style: InterfaceStyle): ThemePreset = when (style) {
    InterfaceStyle.RIFFET -> RiffetPreset
    InterfaceStyle.MATERIAL3 -> MaterialPreset
}
