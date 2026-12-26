using System.Collections.Specialized;
using System.ComponentModel;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Riffet.Core.State;
using Riffet.Features.QuickPrompt;
using Riffet.Features.Workbench;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.System;

namespace Riffet.Shell;

public sealed partial class MainWindow : Window
{
    private readonly AppModel _model;
    private readonly SessionTabsBar _sessionTabs;
    private bool _allowClose;
    private bool _compactSidebar;
    private bool _showCompactSidebar;

    public MainWindow(AppModel model)
    {
        _model = model;
        _sessionTabs = new SessionTabsBar(model.Workbench);
        InitializeComponent();

        ConfigureChrome();
        ApplyTheme();
        ThemeManager.Current.Changed += ApplyTheme;
        BindComponents();
        model.Workbench.OpenWindow = OpenSessionWindow;
        RegisterAccelerators();

        HomeTitleRow.SizeChanged += (_, _) => UpdateTabs();
        ConversationHost.TitleBarRow.SizeChanged += (_, _) => UpdateTabs();
        _model.Workbench.OpenTabs.CollectionChanged += OnTabsChanged;
        _model.Workbench.DetailRequested += RevealDetail;
        _model.Workbench.PropertyChanged += OnWorkbenchPropertyChanged;
        _model.PropertyChanged += OnModelChanged;
        Closed += (_, _) =>
        {
            _model.Workbench.OpenWindow = null;
            _model.SessionWindow?.Discard();
            ThemeManager.Current.Changed -= ApplyTheme;
            _model.Workbench.OpenTabs.CollectionChanged -= OnTabsChanged;
            _model.Workbench.DetailRequested -= RevealDetail;
            _model.Workbench.PropertyChanged -= OnWorkbenchPropertyChanged;
            _model.PropertyChanged -= OnModelChanged;
        };
        Activated += OnWindowActivated;
        SyncLayoutState();
        UpdateTabs();
    }

    private void ConfigureChrome()
    {
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(TitleBarDragArea);
        var gap = Space.Sm;
        var header = InterfaceStyles.Riffet.Header;
        WorkbenchGrid.Padding = new Thickness(0, gap, gap, gap);
        SidebarHeader.Height = HomeHeader.Height = header;
        SidebarHeader.ColumnSpacing = Space.Xs;
        SidebarHeader.Padding = new Thickness(gap, 0, gap, 0);
        ScopeContent.ColumnSpacing = gap;
        TerminalContainer.Margin = new Thickness(0, gap, 0, 0);
        RootGrid.SizeChanged += (_, _) => SyncLayoutState();

        if (MicaController.IsSupported())
        {
            SystemBackdrop = new MicaBackdrop { Kind = MicaKind.Base };
        }

        WindowRouter.SetInitialBounds(this, 1320, 800);
        AppWindow.Closing += OnAppWindowClosing;
    }

    private void ApplyTheme()
    {
        var theme = ThemeManager.Current;
        RootGrid.RequestedTheme = theme.IsDark ? ElementTheme.Dark : ElementTheme.Light;
        if (AppWindowTitleBar.IsCustomizationSupported())
            AppWindow.TitleBar.ButtonForegroundColor = ThemeManager.ToWinColor(theme.Palette.Fg);
    }

    private void BindComponents()
    {
        SidebarHost.Bind(_model);
        ServerPicker.Flyout = SidebarHost.CreateServerPicker(Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode.Bottom);
        HomeHost.OpenShell = TerminalDockHost.CreateTabAsync;
        HomeHost.Bind(_model);
        ConversationHost.Bind(_model);
        InspectorHost.Bind(_model);
        TerminalDockHost.Bind(_model);
        CommandPaletteHost.Bind(_model);
        OnboardingHost.Bind(_model, () => OnboardingHost.Visibility = Visibility.Collapsed);
    }

    private void RegisterAccelerators()
    {
        foreach (var shortcut in Shortcuts.All.Where(s => s.Id is "tabGoTo" or "tabLast" or "tabNext"
            or "tabPrevious" or "tabClose" or "tabReopen" or "openInNewWindow"))
        {
            var key = shortcut.Key[0] is >= '0' and <= '9'
                ? (VirtualKey)shortcut.Key[0]
                : Enum.Parse<VirtualKey>(shortcut.Key);
            var modifiers = (shortcut.Ctrl ? VirtualKeyModifiers.Control : VirtualKeyModifiers.None)
                | (shortcut.Shift ? VirtualKeyModifiers.Shift : VirtualKeyModifiers.None)
                | (shortcut.Alt ? VirtualKeyModifiers.Menu : VirtualKeyModifiers.None);
            var accelerator = new KeyboardAccelerator { Key = key, Modifiers = modifiers };
            accelerator.Invoked += (_, args) => args.Handled = InvokeTabShortcut(shortcut);
            RootGrid.KeyboardAccelerators.Add(accelerator);
        }
        AddAccelerator(VirtualKey.K, VirtualKeyModifiers.Control, () => OpenCommandPalette(commandMode: false));
        AddAccelerator(VirtualKey.P, VirtualKeyModifiers.Control | VirtualKeyModifiers.Shift, () => OpenCommandPalette(commandMode: true));
        AddAccelerator(VirtualKey.B, VirtualKeyModifiers.Control, ToggleSidebar);
        AddAccelerator(VirtualKey.N, VirtualKeyModifiers.Control, () => _model.Workbench.OpenNewSessionHome());
        AddAccelerator(VirtualKey.R, VirtualKeyModifiers.Control, () => _model.Host.RefreshLists());
        AddAccelerator((VirtualKey)188, VirtualKeyModifiers.Control, () => App.Router.OpenSettings()); // Ctrl+,
        AddAccelerator((VirtualKey)192, VirtualKeyModifiers.Control, ToggleTerminal); // Ctrl+`
        AddAccelerator(VirtualKey.I, VirtualKeyModifiers.Control | VirtualKeyModifiers.Menu, () => _model.Workbench.ToggleInspector());
        AddAccelerator(VirtualKey.Number1, VirtualKeyModifiers.Control | VirtualKeyModifiers.Menu, () => _model.Workbench.ToggleInspector(InspectorTab.Changes));
        AddAccelerator(VirtualKey.Number2, VirtualKeyModifiers.Control | VirtualKeyModifiers.Menu, () => _model.Workbench.ToggleInspector(InspectorTab.Files));
    }

    private bool InvokeTabShortcut(ShortcutSpec shortcut)
    {
        if (RootGrid.XamlRoot is not { } root || CommandPaletteHost.Visibility == Visibility.Visible ||
            OnboardingHost.Visibility == Visibility.Visible || _showCompactSidebar ||
            VisualTreeHelper.GetOpenPopupsForXamlRoot(root).Any(p => p.Child is not ToolTip)) return false;
        for (var node = FocusManager.GetFocusedElement(root) as DependencyObject;
             node != null; node = VisualTreeHelper.GetParent(node))
        {
            if (node == TerminalContainer || node == InspectorContainer ||
                node is WebView2 or PasswordBox or RichEditBox || node is TextBox && shortcut.Id == "tabClose")
                return false;
        }

        var wb = _model.Workbench;
        if (shortcut.Id == "openInNewWindow")
        {
            if (wb.SelectedSessionId is not { } current) return false;
            OpenSessionWindow(current);
            return true;
        }
        if (shortcut.Id == "tabReopen") return wb.ReopenTab();
        var tabs = wb.OpenTabs;
        if (tabs.Count == 0) return false;
        var active = wb.SelectedSessionId is { } id ? tabs.IndexOf(id) : -1;
        if (shortcut.Id == "tabClose")
        {
            if (active < 0) return false;
            wb.CloseTab(tabs[active]);
            return true;
        }
        var index = shortcut.Id switch
        {
            "tabGoTo" => shortcut.Key[0] - '1',
            "tabLast" => tabs.Count - 1,
            "tabNext" => (active + 1) % tabs.Count,
            "tabPrevious" => active <= 0 ? tabs.Count - 1 : active - 1,
            _ => -1,
        };
        if (index < 0 || index >= tabs.Count) return false;
        if (index != active) wb.SelectSession(tabs[index]);
        else RevealDetail();
        return true;
    }

    private void OpenSessionWindow(string sessionId)
    {
        if (_model.SessionWindow is { } open)
        {
            if (open.Target.SessionId == sessionId) open.ShowAndBringToFront();
            else _model.Workbench.LastErrorBanner = "请先关闭已打开的独立会话窗口。";
            return;
        }
        if (_model.ActiveServer is not { } server) return;
        var target = new Features.Conversation.ConversationTarget(server.BaseUrl, sessionId);
        if (!ConversationHost.CanMove(target))
        {
            _model.Workbench.LastErrorBanner = "请先完成会话中的操作。";
            return;
        }
        ConversationWindow.Open(_model, ConversationHost, target);
    }

    private void AddAccelerator(VirtualKey key, VirtualKeyModifiers modifiers, Action handler)
    {
        var acc = new KeyboardAccelerator { Key = key, Modifiers = modifiers };
        acc.Invoked += (_, args) =>
        {
            args.Handled = true;
            handler();
        };
        RootGrid.KeyboardAccelerators.Add(acc);
    }

    public void ShowAndBringToFront()
    {
        AppWindow.Show();
        Activate();
    }

    public void ForceClose()
    {
        _allowClose = true;
        Close();
    }

    public void ShowOnboardingOverlay()
    {
        OnboardingHost.Visibility = Visibility.Visible;
    }

    public void OpenCommandPalette(bool commandMode)
    {
        CommandPaletteHost.Open(commandMode);
    }

    public void FocusQuickPrompt(DesktopContextCapture? capture)
    {
        _model.Workbench.OpenNewSessionHome();
        HomeHost.AttachDesktopContext(capture);
    }

    public void ToggleVoiceDictation()
    {
        RevealDetail();
        if (ConversationHost.Visibility == Visibility.Visible)
        {
            ConversationHost.ToggleDictation();
        }
        else
        {
            HomeHost.ToggleDictation();
        }
    }

    private void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (!_allowClose && _model.Preferences.CloseToTray)
        {
            args.Cancel = true;
            sender.Hide();
            _model.Host.SetForeground(_model.SessionWindow?.IsActive == true);
        }
    }

    private void OnWindowActivated(object sender, WindowActivatedEventArgs args)
    {
        var active = args.WindowActivationState != WindowActivationState.Deactivated;
        _model.Host.SetForeground(active || _model.SessionWindow?.IsActive == true);
    }

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppModel.Preferences) or nameof(AppModel.ActiveServer))
            SyncLayoutState();
    }

    private void OnTabsChanged(object? sender, NotifyCollectionChangedEventArgs e) => UpdateTabs();

    private void UpdateTabs()
    {
        var wb = _model.Workbench;
        var inSession = wb.SelectedSessionId is not null;
        var row = inSession ? ConversationHost.TitleBarRow : HomeTitleRow;
        _sessionTabs.Update(inSession ? ConversationHost.SessionTabSlot : HomeTabSlot, row.ActualWidth);
        ConversationHost.ShowSessionCaption(wb.OpenTabs.Count <= 1);
    }

    private void OnWorkbenchPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(WorkbenchState.SelectedSession)) UpdateTabs();
        if (e.PropertyName == nameof(WorkbenchState.SelectedSessionId)) _showCompactSidebar = false;
        if (e.PropertyName is nameof(WorkbenchState.IsSidebarOpen)
            or nameof(WorkbenchState.IsInspectorOpen)
            or nameof(WorkbenchState.InspectorPlacement)
            or nameof(WorkbenchState.IsTerminalOpen)
            or nameof(WorkbenchState.SelectedSessionId)
            or nameof(WorkbenchState.CurrentServer))
        {
            SyncLayoutState();
        }
    }

    private void SyncLayoutState()
    {
        var wb = _model.Workbench;
        var prefs = _model.Preferences;

        var gap = Space.Sm;
        var width = RootGrid.ActualWidth;
        var docked = wb.IsInspectorOpen && wb.InspectorPlacement == InspectorPlacement.Docked;
        var panelWidth = Math.Clamp(prefs.RightPanelWidth, 300, Math.Max(300, width - 420 - 2 * gap));
        var sidebarWidth = Math.Clamp(prefs.SidebarWidth, 210, 400);
        var inspectorOnly = docked && width > 0 && width < 420 + panelWidth + 3 * gap;
        // In compact windows a manually opened sidebar overlays the content. Keep the
        // user's docked preference intact when the window grows again.
        _compactSidebar = width > 0 && width < sidebarWidth + 420 + gap + (docked ? panelWidth + gap : 0);
        if (!_compactSidebar || inspectorOnly) _showCompactSidebar = false;
        var sidebar = _compactSidebar ? _showCompactSidebar : wb.IsSidebarOpen;
        var pinned = sidebar && !_compactSidebar;
        SidebarColumn.Width = new GridLength(pinned ? sidebarWidth : gap);
        SidebarDismiss.Visibility = _showCompactSidebar ? Visibility.Visible : Visibility.Collapsed;
        SidebarHost.Width = sidebarWidth;
        SidebarHost.Visibility = ServerPicker.Visibility = sidebar ? Visibility.Visible : Visibility.Collapsed;
        Grid.SetColumnSpan(SidebarHost, pinned ? 1 : 3);
        Grid.SetColumn(SidebarHeader, sidebar ? 0 : 1);
        Grid.SetColumnSpan(SidebarHeader, _showCompactSidebar ? 3 : 1);
        SidebarHeader.Width = sidebar ? sidebarWidth : double.NaN;
        if (_showCompactSidebar) SidebarHeader.Background = ThemeManager.Brush("RiffetBgSidebarBrush");
        else SidebarHeader.ClearValue(Grid.BackgroundProperty);
        // A single pane keeps the editor and its send button out of the inspector's hit area.
        var changedPane = (Detail.Visibility == Visibility.Collapsed) != inspectorOnly;
        Detail.Visibility = SidebarHeader.Visibility = inspectorOnly ? Visibility.Collapsed : Visibility.Visible;
        InspectorHost.ShowCloseButton = inspectorOnly;
        InspectorContainer.Margin = new Thickness(inspectorOnly ? 0 : gap, 0, 0, 0);
        Grid.SetColumn(InspectorContainer, inspectorOnly ? 1 : 2);
        InspectorContainer.Width = inspectorOnly ? double.NaN : panelWidth;
        InspectorContainer.Visibility = docked ? Visibility.Visible : Visibility.Collapsed;
        TerminalContainer.Height = Math.Clamp(prefs.TerminalHeight, 140, Math.Max(140, RootGrid.ActualHeight * 0.6));
        TerminalContainer.Visibility = wb.IsTerminalOpen ? Visibility.Visible : Visibility.Collapsed;

        var hasSession = !string.IsNullOrEmpty(wb.SelectedSessionId);
        var changeTitleBar = ConversationHost.Visibility != (hasSession ? Visibility.Visible : Visibility.Collapsed);
        HomeHost.Visibility = HomeHeader.Visibility = hasSession ? Visibility.Collapsed : Visibility.Visible;
        ConversationHost.Visibility = hasSession ? Visibility.Visible : Visibility.Collapsed;

        // Caption buttons remain owned by Windows. The rightmost header reserves their physical width.
        var scale = RootGrid.XamlRoot?.RasterizationScale ?? 1;
        var inset = AppWindow.TitleBar.RightInset;
        var caption = inset > 0 ? inset / scale : 140;
        var leading = pinned ? 0 : _showCompactSidebar ? sidebarWidth : 2 * Space.Xxl;
        ConversationHost.HeaderLeftInset = leading;
        var trailing = docked ? 0 : caption;
        ConversationHost.HeaderInset = trailing;
        InspectorHost.HeaderInset = docked ? caption : 0;
        HomeHeader.Padding = new Thickness(leading + gap, 0, trailing + gap, 0);
        if (changeTitleBar || changedPane)
            SetTitleBar(inspectorOnly ? InspectorHost.TitleBarDragArea :
                hasSession ? ConversationHost.TitleBarDragArea : TitleBarDragArea);

        ServerIcon.NameKey = wb.CurrentServer is { IsWslLocal: true } ? "HardDrive" : "Globe2";
        ServerName.Text = wb.CurrentServer?.Name ?? "服务器";
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(ServerPicker, ServerName.Text);
    }

    private void RevealDetail()
    {
        if (Detail.Visibility == Visibility.Collapsed) _model.Workbench.IsInspectorOpen = false;
        if (!_showCompactSidebar) return;
        _showCompactSidebar = false;
        SyncLayoutState();
    }

    internal void ToggleTerminal()
    {
        var show = Detail.Visibility == Visibility.Collapsed || !_model.Workbench.IsTerminalOpen;
        RevealDetail();
        _model.Workbench.IsTerminalOpen = show;
    }

    private void OnToggleSidebarClick(object sender, RoutedEventArgs e) => ToggleSidebar();

    private void OnDismissSidebar(object sender, TappedRoutedEventArgs e)
    {
        e.Handled = true;
        RevealDetail();
    }

    internal void ToggleSidebar()
    {
        if (Detail.Visibility == Visibility.Collapsed) _model.Workbench.IsInspectorOpen = false;
        if (!_compactSidebar)
        {
            _model.Workbench.IsSidebarOpen = !_model.Workbench.IsSidebarOpen;
            return;
        }
        _showCompactSidebar = !_showCompactSidebar;
        SyncLayoutState();
    }

    private void OnOpenSearchClick(object sender, RoutedEventArgs e) => OpenCommandPalette(commandMode: false);

    private void OnToggleTerminalClick(object sender, RoutedEventArgs e) => ToggleTerminal();

    private void OnToggleInspectorClick(object sender, RoutedEventArgs e) =>
        _model.Workbench.ToggleInspector();
}
