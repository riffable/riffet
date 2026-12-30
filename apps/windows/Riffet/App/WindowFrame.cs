using System.Runtime.InteropServices;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Riffet.Theme;
using Riffet.Theme.Generated;
using WinRT.Interop;

namespace Riffet.Shell;

/// <summary>One caption per desktop window. Windows owns drag, snap and resize hit testing.</summary>
internal sealed class WindowFrame
{
    private readonly Window _window;
    private readonly Grid _root;
    private readonly StackPanel _buttons;
    private readonly Button _maximize;
    private readonly RiffetIcon _stateIcon = new();
    private readonly WindowCorners? _corners;
    private bool? _maximized;

    internal double Inset { get; }

    internal WindowFrame(Window window, Grid root, FrameworkElement dragArea, double inset = 0)
    {
        _window = window;
        _root = root;
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000))
            _corners = new WindowCorners(WindowNative.GetWindowHandle(window));
        window.ExtendsContentIntoTitleBar = true;
        window.SetTitleBar(dragArea);
        window.AppWindow.TitleBar.PreferredHeightOption = TitleBarHeightOption.Collapsed;

        var minimize = CaptionButton("Minimize", new RiffetIcon { NameKey = "Minus" });
        SetLabel(minimize, "最小化");
        minimize.Click += (_, _) => (window.AppWindow.Presenter as OverlappedPresenter)?.Minimize();
        _maximize = CaptionButton("Maximize", _stateIcon);
        _maximize.Click += (_, _) =>
        {
            if (window.AppWindow.Presenter is not OverlappedPresenter presenter) return;
            if (presenter.State == OverlappedPresenterState.Maximized) presenter.Restore();
            else presenter.Maximize();
        };
        var close = CaptionButton("Close", new RiffetIcon { NameKey = "X" });
        SetLabel(close, "关闭窗口");
        // Request a normal system close so AppWindow.Closing can hide to tray or veto a busy move.
        close.Click += (_, _) => PostMessageW(WindowNative.GetWindowHandle(window), WmClose, 0, 0);

        _buttons = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            HorizontalAlignment = HorizontalAlignment.Right,
            VerticalAlignment = VerticalAlignment.Top,
            Height = InterfaceStyles.Riffet.Header,
            Margin = new Thickness(0, inset, inset + Space.Sm, 0),
            Spacing = Space.Xxs,
            Children =
            {
                new Border
                {
                    Width = 1, Height = Space.Lg, VerticalAlignment = VerticalAlignment.Center,
                    Background = ThemeManager.Brush("RiffetLineStrongBrush"),
                    Margin = new Thickness(0, 0, Space.Xs, 0),
                },
                minimize, _maximize, close,
            },
        };
        Grid.SetColumnSpan(_buttons, Math.Max(1, root.ColumnDefinitions.Count));
        _buttons.Measure(new Windows.Foundation.Size(double.PositiveInfinity, double.PositiveInfinity));
        Inset = _buttons.DesiredSize.Width - inset;
        root.Children.Add(_buttons);
        window.Activated += OnActivated;
        window.AppWindow.Changed += OnChanged;
        window.Closed += OnClosed;
        UpdatePresenter();
    }

    private static Button CaptionButton(string id, RiffetIcon icon)
    {
        var button = new Button
        {
            Style = (Style)Application.Current.Resources["RiffetIconButtonStyle"],
            VerticalAlignment = VerticalAlignment.Center,
            Width = Space.Xxl,
            Content = icon,
        };
        AutomationProperties.SetAutomationId(button, id);
        return button;
    }

    private static void SetLabel(Button button, string label)
    {
        AutomationProperties.SetName(button, label);
        ToolTipService.SetToolTip(button, label);
    }

    private void OnActivated(object sender, WindowActivatedEventArgs args)
    {
        UpdatePresenter();
        var active = args.WindowActivationState != WindowActivationState.Deactivated;
        _root.BorderBrush = ThemeManager.Brush(active ? "RiffetLineStrongBrush" : "RiffetLineSoftBrush");
        foreach (var child in _buttons.Children)
            if (child is Button { Content: RiffetIcon icon })
                icon.Foreground = ThemeManager.Brush(active ? "RiffetFg2Brush" : "RiffetFg4Brush");
    }

    private void OnChanged(AppWindow sender, AppWindowChangedEventArgs args)
    {
        if (args.DidPresenterChange || args.DidSizeChange) UpdatePresenter();
    }

    private void UpdatePresenter()
    {
        if (_window.AppWindow.Presenter is not OverlappedPresenter presenter)
        {
            _corners?.Clear();
            _root.CornerRadius = default;
            _buttons.Visibility = Visibility.Collapsed;
            _root.BorderThickness = default;
            _maximized = null;
            return;
        }
        if (presenter.State == OverlappedPresenterState.Minimized) return;
        var maximized = presenter.State == OverlappedPresenterState.Maximized;
        if (maximized) _corners?.Clear();
        else if (_window.AppWindow.IsVisible) _corners?.Update();
        if (_maximized == maximized) return;
        _maximized = maximized;
        _buttons.Visibility = Visibility.Visible;
        // Windows 11 DWM already draws a 1px hardware border around overlapped windows; only draw
        // an inner border on Windows 10 (where `_corners` clips the window frame).
        _root.BorderThickness = new Thickness(maximized || _corners is null ? 0 : 1);
        _root.CornerRadius = new CornerRadius(maximized ? 0 :
            _corners is not null ? InterfaceStyles.Riffet.CardRadius : InterfaceStyles.Riffet.ControlRadius);
        _stateIcon.NameKey = maximized ? "Copy" : "Square";
        SetLabel(_maximize, maximized ? "还原" : "最大化");
    }

    private void OnClosed(object sender, WindowEventArgs args)
    {
        _window.Activated -= OnActivated;
        _window.AppWindow.Changed -= OnChanged;
        _window.Closed -= OnClosed;
    }

    private const uint WmClose = 0x0010;
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool PostMessageW(nint window, uint message, nint wParam, nint lParam);
}
