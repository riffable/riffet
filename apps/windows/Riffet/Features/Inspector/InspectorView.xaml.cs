using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Input;
using Riffet.Shell;
using Riffet.Core.State;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.System;

namespace Riffet.Features.Inspector;

public sealed partial class InspectorView : UserControl
{
    private AppModel? _model;
    private InspectorFloatWindow? _window;
    private Window? _owner;
    private InspectorPlacement _lastPlacement;
    private InspectorPlacement _beforeFullscreen;
    private readonly List<(TextBlock Label, Border Indicator)> _tabs = [];

    internal bool ShowCloseButton
    {
        set => CloseButton.Visibility = value ? Visibility.Visible : Visibility.Collapsed;
    }

    internal FrameworkElement TitleBarDragArea => HeaderDragArea;

    public double HeaderInset
    {
        set => Header.Margin = new Thickness(0, 0, value, 0);
    }

    public InspectorView()
    {
        InitializeComponent();
        Header.Padding = new Thickness(Space.Xs, 0, Space.Xs, 0);
        AddTab("GitCompare", "变更");
        AddTab("Files", "文件");
        AddTab("Globe", "浏览器");
        AddTab("Blocks", "插件");
        Header.SizeChanged += (_, _) => UpdateHeader();
        Loaded += (_, _) => AttachOwner();
        var escape = new KeyboardAccelerator { Key = VirtualKey.Escape };
        escape.Invoked += (_, e) =>
        {
            if (_window is null && CloseButton.Visibility != Visibility.Visible) return;
            e.Handled = true;
            ExitDetached();
        };
        InspectorContent.KeyboardAccelerators.Add(escape);
    }

    private void AddTab(string icon, string title)
    {
        var label = new TextBlock { Text = title, VerticalAlignment = VerticalAlignment.Center };
        RiffetFont.BarTitle().ApplyTo(label);
        var row = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center,
            Spacing = Space.Xs,
            Margin = new Thickness(Space.Xs, 0, Space.Xs, 0),
            Children = { new RiffetIcon { NameKey = icon }, label },
        };
        var indicator = new Border
        {
            VerticalAlignment = VerticalAlignment.Bottom,
            Background = ThemeManager.Brush("RiffetFgBrush"),
            Height = Space.Xxs,
        };
        _tabs.Add((label, indicator));
        var item = new ListViewItem
        {
            Content = new Grid { Height = InterfaceStyles.Riffet.Header, Children = { row, indicator } },
            CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
        };
        AutomationProperties.SetName(item, title);
        ToolTipService.SetToolTip(item, title);
        Tabs.Items.Add(item);
    }

    private void UpdateHeader()
    {
        // Leave room for all four icons and the placement menu beside the caption buttons.
        var showTitle = Header.ActualWidth >= Space.Xxl * 5 + Space.Sm;
        for (var i = 0; i < _tabs.Count; i++)
        {
            var (label, indicator) = _tabs[i];
            var active = i == Tabs.SelectedIndex;
            label.Visibility = active && showTitle ? Visibility.Visible : Visibility.Collapsed;
            indicator.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
            ((ListViewItem)Tabs.Items[i]).Foreground = ThemeManager.Brush(active ? "RiffetFgBrush" : "RiffetFg3Brush");
        }
    }

    public void Bind(AppModel model)
    {
        if (_model is not null)
        {
            _model.Workbench.PropertyChanged -= WorkbenchChanged;
            _model.PropertyChanged -= ModelChanged;
        }
        ThemeManager.Current.Changed -= ApplyTheme;
        _model = model;
        model.PropertyChanged += ModelChanged;
        ThemeManager.Current.Changed += ApplyTheme;
        ApplyTheme();
        model.Workbench.PropertyChanged += WorkbenchChanged;
        Changes.Bind(model);
        Files.Bind(model);
        Browser.Bind(model);
        AttachOwner();
        UpdateLayoutState();
    }

    private void AttachOwner()
    {
        // WindowRouter assigns MainWindow after its constructor has bound the views.
        if (_owner is null && global::Riffet.App.Router?.MainWindow is { } owner)
        {
            _owner = owner;
            owner.Closed += OwnerClosed;
            if (owner.Content is FrameworkElement root)
            {
                var accelerator = new KeyboardAccelerator
                {
                    Key = VirtualKey.F,
                    Modifiers = VirtualKeyModifiers.Control | VirtualKeyModifiers.Menu,
                };
                accelerator.Invoked += (_, e) => { e.Handled = true; ToggleFullscreen(); };
                root.KeyboardAccelerators.Add(accelerator);
            }
        }
    }

    private void OwnerClosed(object sender, WindowEventArgs e)
    {
        if (_model is not null)
        {
            _model.Workbench.PropertyChanged -= WorkbenchChanged;
            _model.PropertyChanged -= ModelChanged;
        }
        ThemeManager.Current.Changed -= ApplyTheme;
        Changes.SetActive(false);
        Files.SetActive(false);
        Browser.SetActive(false);
        _owner = null;
        CloseDetachedWindow();
    }

    private void ApplyTheme() => InspectorContent.RequestedTheme =
        ThemeManager.Current.IsDark ? ElementTheme.Dark : ElementTheme.Light;

    private void ModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.Preferences)) UpdateLayoutState();
    }

    private void WorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.ActiveInspectorTab)
            or nameof(WorkbenchState.InspectorPlacement) or nameof(WorkbenchState.IsInspectorOpen))
            UpdateLayoutState();
    }

    private void UpdateLayoutState()
    {
        if (_model is not { } model) return;
        var state = model.Workbench;
        var open = state.IsInspectorOpen;
        var placement = state.InspectorPlacement;
        if (placement == InspectorPlacement.Fullscreen && _lastPlacement != placement)
            _beforeFullscreen = _lastPlacement;
        _lastPlacement = placement;
        var docked = open && placement == InspectorPlacement.Docked;
        var tab = state.ActiveInspectorTab;
        Tabs.SelectedIndex = (int)tab;

        Changes.Visibility = Show(InspectorTab.Changes);
        Files.Visibility = Show(InspectorTab.Files);
        Browser.Visibility = Show(InspectorTab.Browser);
        Plugins.Visibility = Show(InspectorTab.Plugins);
        Changes.SetActive(open && tab == InspectorTab.Changes);
        Files.SetActive(open && tab == InspectorTab.Files);
        Browser.SetActive(open && tab == InspectorTab.Browser);

        FullscreenButton.Text = placement == InspectorPlacement.Fullscreen ? "退出全屏" : "全屏";
        DockButton.IsEnabled = placement != InspectorPlacement.Docked;
        FloatButton.IsEnabled = placement != InspectorPlacement.Floating;
        UpdateHeader();

        if (!open || docked)
        {
            CloseDetachedWindow();
            if (!DockHost.Children.Contains(InspectorContent)) DockHost.Children.Add(InspectorContent);
            return;
        }

        if (_window is null)
        {
            DockHost.Children.Remove(InspectorContent);
            _window = new InspectorFloatWindow(InspectorContent, HeaderDragArea, model.Preferences.RightPanelWidth);
            _window.Closed += DetachedClosed;
            HeaderInset = _window.SetPlacement(placement);
            _window.Activate();
        }
        else
        {
            HeaderInset = _window.SetPlacement(placement);
        }

        Visibility Show(InspectorTab candidate) => tab == candidate ? Visibility.Visible : Visibility.Collapsed;
    }

    private void CloseDetachedWindow()
    {
        if (_window is not { } window) return;
        _window = null;
        window.Closed -= DetachedClosed;
        window.Detach(InspectorContent);
        window.Close();
    }

    private void DetachedClosed(object sender, WindowEventArgs e)
    {
        if (!ReferenceEquals(sender, _window) || _window is not { } window) return;
        window.Detach(InspectorContent);
        _window = null;
        if (_model is not null) _model.Workbench.IsInspectorOpen = false;
    }

    private void ExitDetached()
    {
        if (_model is not { } model) return;
        if (model.Workbench.InspectorPlacement == InspectorPlacement.Fullscreen)
            model.Workbench.InspectorPlacement = _beforeFullscreen;
        else model.Workbench.IsInspectorOpen = false;
    }

    private void SelectTab(object sender, SelectionChangedEventArgs e)
    {
        if (_model is { } model && Tabs.SelectedIndex >= 0
            && model.Workbench.ActiveInspectorTab != (InspectorTab)Tabs.SelectedIndex)
            model.Workbench.ActiveInspectorTab = (InspectorTab)Tabs.SelectedIndex;
    }

    private void Dock(object sender, RoutedEventArgs e) => Place(InspectorPlacement.Docked);
    private void Float(object sender, RoutedEventArgs e) => Place(InspectorPlacement.Floating);
    private void Fullscreen(object sender, RoutedEventArgs e) => ToggleFullscreen();
    private void ToggleFullscreen() => Place(_model?.Workbench.InspectorPlacement == InspectorPlacement.Fullscreen
        ? _beforeFullscreen : InspectorPlacement.Fullscreen);

    private void Place(InspectorPlacement placement)
    {
        if (_model is not { } model) return;
        model.Workbench.InspectorPlacement = placement;
        if (!model.Workbench.IsInspectorOpen) model.Workbench.IsInspectorOpen = true;
    }

    private void CloseInspector(object sender, RoutedEventArgs e)
    {
        if (_model is { } model) model.Workbench.IsInspectorOpen = false;
    }

    private async void OpenPlugins(object sender, RoutedEventArgs e)
    {
        if (_model is { } model) await model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Plugins));
    }
}
