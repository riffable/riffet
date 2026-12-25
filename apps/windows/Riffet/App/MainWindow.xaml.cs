using System.ComponentModel;
using Microsoft.UI;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Riffet.Core.State;
using Riffet.Features.QuickPrompt;
using Riffet.Theme.Generated;
using Windows.System;
using WinRT.Interop;

namespace Riffet.Shell;

public sealed partial class MainWindow : Window
{
    private readonly AppModel _model;
    private AppWindow? _appWindow;
    private bool _allowClose;

    public MainWindow(AppModel model)
    {
        _model = model;
        InitializeComponent();

        ConfigureChrome();
        BindComponents();
        RegisterAccelerators();

        _model.Workbench.PropertyChanged += OnWorkbenchPropertyChanged;
        Activated += OnWindowActivated;
        SizeChanged += OnWindowSizeChanged;
        SyncLayoutState();
    }

    private void ConfigureChrome()
    {
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(TitleBarDragArea);

        if (MicaController.IsSupported())
        {
            SystemBackdrop = new MicaBackdrop { Kind = MicaKind.Base };
        }

        var hwnd = WindowNative.GetWindowHandle(this);
        var windowId = Win32Interop.GetWindowIdFromWindow(hwnd);
        _appWindow = AppWindow.GetFromWindowId(windowId);
        if (_appWindow is not null)
        {
            _appWindow.Resize(new Windows.Graphics.SizeInt32(1320, 860));
            _appWindow.Closing += OnAppWindowClosing;
        }
    }

    private void BindComponents()
    {
        SidebarHost.Bind(_model);
        HomeHost.Bind(_model);
        ConversationHost.Bind(_model);
        InspectorHost.Bind(_model);
        TerminalDockHost.Bind(_model);
        CommandPaletteHost.Bind(_model);
        OnboardingHost.Bind(_model, () => OnboardingHost.Visibility = Visibility.Collapsed);
    }

    private void RegisterAccelerators()
    {
        AddAccelerator(VirtualKey.K, VirtualKeyModifiers.Control, () => OpenCommandPalette(commandMode: false));
        AddAccelerator(VirtualKey.P, VirtualKeyModifiers.Control | VirtualKeyModifiers.Shift, () => OpenCommandPalette(commandMode: true));
        AddAccelerator(VirtualKey.B, VirtualKeyModifiers.Control, () => _model.Workbench.IsSidebarOpen = !_model.Workbench.IsSidebarOpen);
        AddAccelerator(VirtualKey.N, VirtualKeyModifiers.Control, () => _model.Workbench.OpenNewSessionHome());
        AddAccelerator(VirtualKey.R, VirtualKeyModifiers.Control, () => _model.Host.RefreshLists());
        AddAccelerator((VirtualKey)188, VirtualKeyModifiers.Control, () => App.Router.OpenSettings()); // Ctrl+,
        AddAccelerator((VirtualKey)192, VirtualKeyModifiers.Control, () => _model.Workbench.IsTerminalOpen = !_model.Workbench.IsTerminalOpen); // Ctrl+`
        AddAccelerator(VirtualKey.I, VirtualKeyModifiers.Control | VirtualKeyModifiers.Menu, () => _model.Workbench.ToggleInspector());
        AddAccelerator(VirtualKey.Number1, VirtualKeyModifiers.Control | VirtualKeyModifiers.Menu, () => _model.Workbench.ToggleInspector(InspectorTab.Changes));
        AddAccelerator(VirtualKey.Number2, VirtualKeyModifiers.Control | VirtualKeyModifiers.Menu, () => _model.Workbench.ToggleInspector(InspectorTab.Files));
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
        _appWindow?.Show();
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
            _model.Host.SetForeground(false);
        }
    }

    private void OnWindowActivated(object sender, WindowActivatedEventArgs args)
    {
        var active = args.WindowActivationState != WindowActivationState.Deactivated;
        _model.Host.SetForeground(active);
    }

    private void OnWindowSizeChanged(object sender, WindowSizeChangedEventArgs args)
    {
        // Responsive collapse matching docs/design/system/windows.md §3:
        // auto-collapse sidebar if width cannot fit sidebar + 420 main + right panel.
        var needed = InterfaceStyles.Riffet.SidebarWidth + 420 +
            (_model.Workbench.IsInspectorOpen ? InterfaceStyles.Riffet.RightPanel : 0);
        if (args.Size.Width < needed && _model.Workbench.IsSidebarOpen)
        {
            _model.Workbench.IsSidebarOpen = false;
        }
    }

    private void OnWorkbenchPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.IsSidebarOpen)
            or nameof(WorkbenchState.IsInspectorOpen)
            or nameof(WorkbenchState.IsTerminalOpen)
            or nameof(WorkbenchState.SelectedSessionId)
            or nameof(WorkbenchState.ServerScope))
        {
            SyncLayoutState();
        }
    }

    private void SyncLayoutState()
    {
        var wb = _model.Workbench;
        var prefs = _model.Preferences;

        SidebarColumn.Width = wb.IsSidebarOpen ? new GridLength(prefs.SidebarWidth) : new GridLength(0);
        SidebarHost.Visibility = wb.IsSidebarOpen ? Visibility.Visible : Visibility.Collapsed;

        InspectorColumn.Width = wb.IsInspectorOpen && wb.InspectorPlacement == InspectorPlacement.Docked
            ? new GridLength(prefs.RightPanelWidth)
            : new GridLength(0);
        InspectorContainer.Visibility = wb.IsInspectorOpen && wb.InspectorPlacement == InspectorPlacement.Docked
            ? Visibility.Visible
            : Visibility.Collapsed;

        TerminalRow.Height = wb.IsTerminalOpen ? new GridLength(prefs.TerminalHeight) : new GridLength(0);
        TerminalContainer.Visibility = wb.IsTerminalOpen ? Visibility.Visible : Visibility.Collapsed;

        var hasSession = !string.IsNullOrEmpty(wb.SelectedSessionId);
        HomeHost.Visibility = hasSession ? Visibility.Collapsed : Visibility.Visible;
        ConversationHost.Visibility = hasSession ? Visibility.Visible : Visibility.Collapsed;

        ServerScopeLabel.Text = wb.ServerScope switch
        {
            ServerScopeKind.AllServers => "全部服务器",
            ServerScopeKind.SingleServer => wb.CurrentServer?.Name ?? "本机相关",
            _ => "本机相关",
        };
    }

    private void OnToggleSidebarClick(object sender, RoutedEventArgs e) =>
        _model.Workbench.IsSidebarOpen = !_model.Workbench.IsSidebarOpen;

    private void OnServerScopeClick(object sender, RoutedEventArgs e)
    {
        _model.Workbench.ServerScope = _model.Workbench.ServerScope switch
        {
            ServerScopeKind.LocalRelated => ServerScopeKind.AllServers,
            ServerScopeKind.AllServers => ServerScopeKind.SingleServer,
            _ => ServerScopeKind.LocalRelated,
        };
    }

    private void OnOpenSearchClick(object sender, RoutedEventArgs e) => OpenCommandPalette(commandMode: false);

    private void OnToggleTerminalClick(object sender, RoutedEventArgs e) =>
        _model.Workbench.IsTerminalOpen = !_model.Workbench.IsTerminalOpen;

    private void OnToggleInspectorClick(object sender, RoutedEventArgs e) =>
        _model.Workbench.ToggleInspector();
}
