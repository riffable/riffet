using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Riffet.Core.Bridge;
using Riffet.Features.Conversation;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;

namespace Riffet.Services;

internal sealed class TrayPanel : Window
{
    private readonly AppModel _model;
    private readonly StackPanel _body = new() { Spacing = Space.Sm, Padding = new Thickness(Space.Sm) };
    private readonly TextBlock _name = new() { TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock _status = new();
    private readonly TextBlock _empty = new() { Margin = new Thickness(Space.Sm) };
    private readonly Button _inbox = new();
    private readonly TextBlock _inboxLabel = new() { VerticalAlignment = VerticalAlignment.Center };
    private readonly ListView _sessions = new()
    {
        SelectionMode = ListViewSelectionMode.None, IsItemClickEnabled = true,
        DisplayMemberPath = nameof(SessionSummaryDto.Title),
    };
    private PointInt32 _anchor;
    private bool _closed;

    internal TrayPanel(AppModel model)
    {
        _model = model;
        AppWindow.SetPresenter(OverlappedPresenter.CreateForContextMenu());
        AppWindow.IsShownInSwitchers = false;
        Title = "Riffet";
        Content = _body;
        var resources = Application.Current.Resources;
        var bar = new Grid { ColumnSpacing = Space.Sm, Margin = new Thickness(Space.Sm, Space.Xs, 0, 0) };
        bar.ColumnDefinitions.Add(new() { Width = new GridLength(1, GridUnitType.Star) });
        bar.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        RiffetFont.BarTitle().ApplyTo(_name);
        RiffetFont.Caption().ApplyTo(_status);
        RiffetFont.Label().ApplyTo(_empty);
        bar.Children.Add(new StackPanel { Children = { _name, _status } });
        var open = new Button { Style = (Style)resources["RiffetChipButtonStyle"], Content = "打开工作台" };
        open.Click += (_, _) => { Close(); global::Riffet.App.Router.ShowMainWindow(); };
        Grid.SetColumn(open, 1);
        bar.Children.Add(open);
        _body.Children.Add(bar);
        _inbox.Style = (Style)resources["RiffetChipButtonStyle"];
        _inbox.Content = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = Space.Xs,
            Children = { _inboxLabel, new RiffetIcon { NameKey = "ExternalLink" } },
        };
        AutomationProperties.SetName(_inbox, "在 Web 中打开收件箱");
        ToolTipService.SetToolTip(_inbox, "在 Web 中打开收件箱");
        _inbox.Click += OpenInbox;
        _body.Children.Add(_inbox);
        _sessions.ItemContainerStyle = (Style)resources["RiffetListItemStyle"];
        AutomationProperties.SetName(_sessions, "待处理会话");
        _sessions.ItemClick += (_, args) =>
        {
            if (_closed || args.ClickedItem is not SessionSummaryDto session) return;
            Close();
            global::Riffet.App.Router.ShowMainWindow();
            model.Workbench.SelectSession(session.Id);
        };
        _body.Children.Add(_sessions);
        _body.Children.Add(_empty);
        var escape = new KeyboardAccelerator { Key = VirtualKey.Escape };
        escape.Invoked += (_, e) => { e.Handled = true; Close(); };
        _body.KeyboardAccelerators.Add(escape);
        ApplyTheme();
        ThemeManager.Current.Changed += ApplyTheme;
        model.Workbench.PropertyChanged += StateChanged;
        model.Workbench.InteractionsUpdated += InteractionsChanged;
        AppWindow.Closing += (_, _) => _closed = true;
        Activated += (_, e) =>
        {
            if (!_closed && e.WindowActivationState == WindowActivationState.Deactivated)
                DispatcherQueue.TryEnqueue(() => { if (!_closed) Close(); });
        };
        Closed += (_, _) =>
        {
            _closed = true;
            ThemeManager.Current.Changed -= ApplyTheme;
            model.Workbench.PropertyChanged -= StateChanged;
            model.Workbench.InteractionsUpdated -= InteractionsChanged;
        };
    }

    internal void ShowAt(int x, int y)
    {
        _anchor = new PointInt32(x, y);
        // Move the hidden HWND to the tray monitor before reading its DPI.
        var area = DisplayArea.GetFromPoint(_anchor, DisplayAreaFallback.Nearest).WorkArea;
        AppWindow.MoveAndResize(new RectInt32(area.X, area.Y, 1, 1));
        Refresh();
        Activate();
    }

    private void StateChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(WorkbenchState.CurrentServer)) Close();
        else if (e.PropertyName is nameof(WorkbenchState.IsConnected) or nameof(WorkbenchState.InboxCount)
            or nameof(WorkbenchState.SelectedSession)) Refresh();
    }

    private void InteractionsChanged(InteractionFrameDto frame) => Refresh();

    private void Refresh()
    {
        if (_closed) return;
        var state = _model.Workbench;
        _name.Text = state.CurrentServer?.Name ?? "Riffet";
        _status.Text = state.ConnectionState == "connecting" ? "正在连接" : state.IsConnected ? "已连接" : "未连接";
        _inboxLabel.Text = state.InboxCount == 0 ? "收件箱" : $"收件箱 · {state.InboxCount}";
        _inbox.IsEnabled = state.CurrentServer is not null;
        var requests = state.LatestInteractions?.Requests.Select(item => item.SessionId).ToHashSet();
        var pending = state.Sessions.Where(item => !item.Archived &&
            (item.Status == "waiting" || requests?.Contains(item.Id) == true)).ToArray();
        if (_sessions.ItemsSource is not SessionSummaryDto[] old || !old.SequenceEqual(pending))
            _sessions.ItemsSource = pending;
        _empty.Text = state.CurrentServer is null ? "在工作台连接服务器。" : "暂无待处理会话";
        _empty.Visibility = pending.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        _sessions.Visibility = pending.Length == 0 ? Visibility.Collapsed : Visibility.Visible;

        var scale = GetDpiForWindow(WindowNative.GetWindowHandle(this)) / 96d;
        var area = DisplayArea.GetFromPoint(_anchor, DisplayAreaFallback.Nearest).WorkArea;
        var width = Math.Min(area.Width, (int)Math.Round(InterfaceStyles.Riffet.RightPanel * scale));
        var maxHeight = Math.Min(area.Height / scale, InterfaceStyles.Riffet.RightPanel);
        _sessions.Height = Math.Min(pending.Length * InterfaceStyles.Riffet.SidebarRow, maxHeight);
        _body.Measure(new Windows.Foundation.Size(width / scale, double.PositiveInfinity));
        var height = Math.Min(area.Height, (int)Math.Ceiling(_body.DesiredSize.Height * scale));
        var gap = (int)Math.Round(Space.Sm * scale);
        var left = _anchor.X < area.X + area.Width / 2 ? _anchor.X : _anchor.X - width;
        var top = _anchor.Y < area.Y + area.Height / 2 ? _anchor.Y + gap : _anchor.Y - height - gap;
        AppWindow.MoveAndResize(new RectInt32(
            Math.Clamp(left, area.X, area.X + area.Width - width),
            Math.Clamp(top, area.Y, area.Y + area.Height - height), width, height));
    }

    private async void OpenInbox(object sender, RoutedEventArgs args)
    {
        if (_model.ActiveServer is not { } server) return;
        Close();
        try { await ConversationView.OpenWebAsync(_model, server.BaseUrl, "/inbox", () => _model.ActiveServer == server); }
        catch (Exception) { if (_model.ActiveServer == server) global::Riffet.App.Router.ShowMainWindow(); }
    }

    private void ApplyTheme()
    {
        _body.RequestedTheme = ThemeManager.Current.IsDark ? ElementTheme.Dark : ElementTheme.Light;
        _body.Background = ThemeManager.Brush("RiffetPopoverBrush");
        _name.Foreground = ThemeManager.Brush("RiffetFgBrush");
        _status.Foreground = _empty.Foreground = ThemeManager.Brush("RiffetFg3Brush");
    }

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(nint window);
}
