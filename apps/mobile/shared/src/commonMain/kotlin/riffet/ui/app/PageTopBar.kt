package riffet.ui.app

import riffet.ui.theme.EmphasisWeight

import riffet.ui.design.riffetMaterial
import riffet.ui.design.MaterialRole
import riffet.ui.design.RiffetMaterialContent
import androidx.compose.ui.graphics.RectangleShape

import riffet.ui.design.LocalRiffetSurfaces
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.material3.ExperimentalMaterial3Api
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.LargeTopAppBar
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.input.nestedscroll.nestedScroll
import riffet.ui.design.StyleTopBar
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LargeTitle
import riffet.ui.design.rememberLargeTitleState
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import riffet.ui.icons.RiffetIcons
import riffet.ui.design.LargeTitleBar
import riffet.ui.design.LargeTitleState
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.design.SearchReveal
import riffet.ui.design.rememberSearchRevealState
import riffet.ui.design.SearchRevealState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch


/**
 * Set on a tab's own first page: its bar leads with the navigation drawer's menu button instead of a
 * back arrow, the tab bar being the way out. Pages pushed over it reset this.
 */
internal val LocalTabMenu = staticCompositionLocalOf<(() -> Unit)?> { null }

/**
 * The bar of the three tab roots (新会话 / 任务 / 设置): the drawer's menu button, the title, then
 * the page's actions, on the page's own colour. With [largeTitle] the page leads with a
 * [riffet.ui.design.LargeTitle] and this bar's title only fades in as that one scrolls away.
 */
@Composable
internal fun TabTopBar(
    title: String,
    onOpenMenu: () -> Unit,
    modifier: Modifier = Modifier,
    largeTitle: LargeTitleState? = null,
    background: Color? = null,
    /** An overview root (mobile.md §1.1): the page title in the bar at 600 where the style's page title is lighter. */
    prominent: Boolean = false,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    LargeTitleBar(
        title = title,
        state = largeTitle ?: AlwaysCollapsed,
        background = background ?: colors.bg,
        modifier = modifier,
        // A tab root's title is a step over a pushed page's (mobile.md §1.1).
        titleStyle = if (prominent) typography.pageTitle.copy(fontWeight = EmphasisWeight) else typography.pageTitle,
        navigation = {
            PageBarAction(RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), onOpenMenu, tint = colors.fg)
        },
        actions = actions,
    )
}

/** A bar with no large title under it shows its own title from the start. */
private val AlwaysCollapsed = LargeTitleState({ 0 }, { true }, 1f)

/**
 * The bar every pushed page opens with: back arrow, a one-line title (with an optional line under
 * it), then the page's own actions at the end. It matches [TabTopBar]'s 56dp height, 56dp title
 * inset and `titleLarge`, so a pushed page and a tab root read as one family. On a tab's own first
 * page ([LocalTabMenu]) it is that bar. No divider; the page's content starts below.
 */
@Composable
internal fun PageTopBar(
    title: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    subtitleColor: Color? = null,
    /** A large page shows its title as a headline in the content and fades this one in on scroll. */
    titleAlpha: Float = 1f,
    actions: @Composable RowScope.() -> Unit = {},
) {
    LocalTabMenu.current?.let { menu ->
        TabTopBar(title = title, onOpenMenu = menu, modifier = modifier, actions = actions)
        return
    }
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val centered = LocalInterfaceStyle.current.components.navigation.centeredTitle
    StyleTopBar(
        modifier = modifier,
        title = {
            Column(horizontalAlignment = if (centered) Alignment.CenterHorizontally else Alignment.Start) {
                Box(Modifier.alpha(titleAlpha)) {
                    Text(title, style = typography.barTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (!subtitle.isNullOrEmpty()) {
                    Text(
                        subtitle,
                        style = typography.caption,
                        color = subtitleColor ?: colors.fg3,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        },
        navigation = { PageBarAction(RiffetIcons.ArrowLeft, stringResource(Res.string.app_back), onBack) },
        actions = actions,
    )
}

/** A plain icon action with a full touch target for [PageTopBar]. */
@Composable
internal fun PageBarAction(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    description: String,
    onClick: () -> Unit,
    enabled: Boolean = true,
    tint: Color? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val backChevron = LocalInterfaceStyle.current.components.navigation.backChevron
    val surface = LocalRiffetSurfaces.current
    Box(Modifier.size(metrics.controlHeight), contentAlignment = Alignment.Center) {
        riffet.ui.design.RiffetIconButton(onClick = onClick, enabled = enabled) {
            Icon(if (backChevron && icon == RiffetIcons.ArrowLeft) RiffetIcons.ChevronLeft else icon,
                contentDescription = description,
                tint = if (enabled) tint ?: colors.fg2 else surface.disabledContent,
                modifier = Modifier.size(metrics.iconSize))
        }
    }
}

/**
 * A search the page offers (mobile.md §4). By default an icon among the bar's actions that turns the
 * bar into a search field; back or the arrow closes it and clears the query. A [drawer] search is a
 * field above the content instead, folded until the page is pulled down at its top (a root page's
 * search, as iPhone's navigation bar drawer).
 */
internal class PageSearch(
    val query: String, val onQueryChange: (String) -> Unit, val placeholder: String, val drawer: Boolean = false,
    /** A bar search that opens with the page: a page that is only shown while searching (the settings home's search). */
    val open: Boolean = false,
    /** Runs after the bar's search closes (back or the arrow), the query already cleared. */
    val onClose: (() -> Unit)? = null,
)

/**
 * The bar's search icon for a [SearchReveal] field: it fades by as much as the field shows, handing
 * over to it as it unfolds and taking back as it scrolls away, and is gone while the field is all in view.
 */
@Composable
internal fun SearchRevealAction(state: SearchRevealState, description: String, tint: Color? = null, onClick: () -> Unit) {
    val inView by remember(state) { derivedStateOf { state.visible() >= 1f } }
    if (inView) return
    Box(Modifier.graphicsLayer { alpha = 1f - state.visible() }) { PageBarAction(RiffetIcons.Search, description, onClick, tint = tint) }
}

/** What the leading icon of a pushed page does: go back, or (an edit page) cancel. */
internal enum class PageNavigation { BACK, CLOSE, NONE }

/** The bar of a page with a [PageSearch] open: the field fills the bar, the arrow closes it. */
@Composable
private fun SearchTopBar(search: PageSearch, onClose: () -> Unit) {
    StyleTopBar(
        title = {
            riffet.ui.design.RiffetSearchField(
                query = search.query, onQueryChange = search.onQueryChange, placeholder = search.placeholder,
                clearDescription = stringResource(Res.string.session_clear_search), requestFocus = true,
                modifier = Modifier.padding(end = LocalInterfaceStyle.current.metrics.pageInset),
            )
        },
        navigation = { PageBarAction(RiffetIcons.ArrowLeft, stringResource(Res.string.app_close_search), onClose) },
    )
}

/**
 * The page every settings-like screen is built on: the top bar (back or cancel, title, then
 * [actions] — at most two icons, more go into a ⋯ menu), one scroll of inset content, and
 * optionally a [search] in the bar and pull-to-[onRefresh]. Keeps the scroll/content subtree in
 * place when the visual renderer changes.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ScrollablePage(
    title: String,
    onBack: () -> Unit,
    large: Boolean = false,
    compactTitle: Boolean = false,
    navigation: PageNavigation = PageNavigation.BACK,
    search: PageSearch? = null,
    refreshing: Boolean = false,
    onRefresh: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) {
    val page = pageColor()
    val scroll = rememberScrollState()
    val menu = LocalTabMenu.current?.takeIf { large }
    val style = LocalInterfaceStyle.current
    val showLargeTitle = large && !compactTitle && style.components.navigation.collapsingTitle
    val nativeLargeTitle = style.components.navigation.largeTitle == riffet.ui.design.ComponentBackend.MATERIAL
    val behavior = TopAppBarDefaults.exitUntilCollapsedScrollBehavior()
    val largeState = rememberLargeTitleState(scroll)
    val barSearch = search?.takeIf { !it.drawer }
    var searching by rememberSaveable { mutableStateOf(barSearch?.open == true || barSearch?.query?.isNotEmpty() == true) }
    val closeSearch: () -> Unit = { searching = false; search?.onQueryChange?.invoke(""); search?.onClose?.invoke() }
    PageBackHandler(enabled = searching && barSearch != null) { closeSearch() }
    var drawerFocused by remember { mutableStateOf(false) }
    var drawerFocusRequest by remember { mutableStateOf(false) }
    val drawer = rememberSearchRevealState(scroll, pinned = search?.drawer == true && (drawerFocused || drawerFocusRequest || search.query.isNotEmpty()))
    val scope = rememberCoroutineScope()
    val barActions: @Composable RowScope.() -> Unit = {
        if (barSearch != null) PageBarAction(RiffetIcons.Search, barSearch.placeholder, { searching = true })
        if (search?.drawer == true) SearchRevealAction(drawer, search.placeholder) {
            drawerFocusRequest = true
            scope.launch { scroll.animateScrollTo(0) }
        }
        actions()
    }
    RiffetPageScaffold(
        modifier = Modifier.fillMaxSize().pageBackground(page)
            .then(if (showLargeTitle && nativeLargeTitle) Modifier.nestedScroll(behavior.nestedScrollConnection) else Modifier),
        topBar = {
            val largeBarSurface = Modifier.riffetMaterial(MaterialRole.TOP_BAR, RectangleShape, page)
            val navigationIcon: @Composable () -> Unit = {
                when {
                    navigation == PageNavigation.NONE -> Unit
                    menu != null -> PageBarAction(RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), menu)
                    navigation == PageNavigation.CLOSE -> PageBarAction(RiffetIcons.Close, stringResource(Res.string.settings_cancel), onBack)
                    else -> PageBarAction(RiffetIcons.ArrowLeft, stringResource(Res.string.app_back), onBack)
                }
            }
            if (searching && barSearch != null) SearchTopBar(barSearch, closeSearch)
            else if (showLargeTitle && nativeLargeTitle) RiffetMaterialContent {
                LargeTopAppBar(
                    title = { Text(title, style = LocalRiffetTypography.current.largeTitle, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    navigationIcon = navigationIcon, actions = barActions, modifier = largeBarSurface,
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent, scrolledContainerColor = Color.Transparent),
                    windowInsets = WindowInsets(0, 0, 0, 0), scrollBehavior = behavior,
                )
            } else if (showLargeTitle) LargeTitleBar(title, largeState, page, navigation = navigationIcon, actions = barActions)
            else StyleTopBar(title = { Text(title, style = if (menu != null) LocalRiffetTypography.current.pageTitle else LocalRiffetTypography.current.barTitle,
                maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigation = navigationIcon, actions = barActions)
        },
    ) { contentInsets ->
        // The refresh box stays in the tree with or without [onRefresh], so adding one never remounts the page.
        val pull = rememberPullToRefreshState()
        PullToRefreshBox(isRefreshing = refreshing, onRefresh = { onRefresh?.invoke() }, modifier = Modifier.fillMaxSize(),
            state = pull, contentAlignment = Alignment.TopCenter,
            indicator = { if (onRefresh != null) PullToRefreshDefaults.Indicator(state = pull, isRefreshing = refreshing,
                modifier = Modifier.align(Alignment.TopCenter).padding(top = contentInsets.calculateTopPadding())) }) {
            // The drawer's connection stays in the chain without a drawer search, so adding one never remounts the page.
            Column(Modifier.widthIn(max = style.metrics.contentMaxWidth).fillMaxWidth().nestedScroll(drawer.connection).verticalScroll(scroll)
                .padding(contentInsets)
                .padding(start = style.metrics.pageInset, end = style.metrics.pageInset,
                    top = style.metrics.sectionGap / 2,
                    bottom = style.metrics.sectionGap + LocalTabContentBottomPadding.current)) {
                if (showLargeTitle && !nativeLargeTitle) LargeTitle(title, largeState, horizontalInset = 0.dp)
                if (search?.drawer == true) SearchReveal(drawer) {
                    riffet.ui.design.RiffetSearchField(
                        query = search.query, onQueryChange = search.onQueryChange, placeholder = search.placeholder,
                        clearDescription = stringResource(Res.string.session_clear_search),
                        onFocusChange = { focused ->
                            drawerFocused = focused
                            if (focused) drawerFocusRequest = false
                        },
                        requestFocus = drawerFocusRequest,
                        reveal = { drawer.fraction },
                        modifier = Modifier.padding(bottom = style.metrics.controlInset / 3),
                    )
                }
                content()
            }
        }
    }
}

/** The ⋯ at the end of a top bar, for the page's low-frequency tools (refresh, diagnostics, import). */
@Composable
internal fun PageMoreAction(items: @Composable ColumnScope.(close: () -> Unit) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        PageBarAction(RiffetIcons.Ellipsis, stringResource(Res.string.app_more), { open = true })
        riffet.ui.pickers.RiffetDropdownMenu(expanded = open, onDismissRequest = { open = false }) { items { open = false } }
    }
}

/** The bar's place for "working on it": a spinner the size of an action, while the page is disabled. */
@Composable
internal fun PageBarProgress() {
    Box(Modifier.size(LocalInterfaceStyle.current.metrics.controlHeight), contentAlignment = Alignment.Center) {
        riffet.ui.timeline.Spinner(size = 18.dp)
    }
}
