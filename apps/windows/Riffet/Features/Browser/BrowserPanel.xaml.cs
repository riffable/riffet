using System.ComponentModel;
using WinDispatcherQueue = Microsoft.UI.Dispatching.DispatcherQueue;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media.Imaging;
using Riffet.Core.Bridge;
using Riffet.Core.State;
using Riffet.Shell;
using Riffet.Features.Composer;
using Riffet.Theme.Generated;
using Windows.System;

namespace Riffet.Features.Browser;

public sealed partial class BrowserPanel : UserControl
{
    private static long _nextViewer;
    private readonly WinDispatcherQueue _ui = WinDispatcherQueue.GetForCurrentThread();
    private AppModel? _model;
    private (string Server, string Session)? _target;
    private long _viewer;
    private BrowserUpdateDto? _state;
    private sealed record Frame(long Viewer, byte[] Bytes);
    private Frame? _pendingFrame;
    private int _decoding;
    private bool _active;
    private MenuFlyout? _menu;

    public Thickness PanelPadding => new(Space.Sm);

    public BrowserPanel()
    {
        InitializeComponent();
        _ = new ComposerInput(PageText, () =>
        {
            if (PageText.Text.Length > 0) CommitText();
            else KeyPress("Enter");
        });
    }

    internal void Bind(AppModel model)
    {
        if (_model == model) return;
        var active = _active;
        SetActive(false);
        _model = model;
        SetActive(active);
    }

    internal void SetActive(bool active)
    {
        if (_model is not { } model || _active == active) return;
        _active = active;
        if (active)
        {
            model.Workbench.PropertyChanged += WorkbenchChanged;
            model.Host.BrowserChanged += Changed;
            model.Host.BrowserFrame += ReceiveFrame;
        }
        else
        {
            model.Workbench.PropertyChanged -= WorkbenchChanged;
            model.Host.BrowserChanged -= Changed;
            model.Host.BrowserFrame -= ReceiveFrame;
        }
        RefreshTarget();
    }

    private void WorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.CurrentServer) or nameof(WorkbenchState.SelectedSessionId))
            RefreshTarget();
    }

    private void Reconnect(object sender, RoutedEventArgs e) => RefreshTarget(reopen: true);

    private void RefreshTarget(bool reopen = false)
    {
        if (_model is not { } model) return;
        var wb = model.Workbench;
        (string Server, string Session)? target = _active && wb.CurrentServer is { } server &&
            wb.SelectedSessionId is { Length: > 0 } session ? (server.BaseUrl, session) : null;
        if (target == _target && target != null && !reopen) return;
        ReleaseButton();
        if (_target is { } previous)
            model.Host.BrowserCommand("browserClose", _viewer, previous.Server, previous.Session);
        _viewer = Interlocked.Increment(ref _nextViewer);
        _target = target;
        _menu?.Hide();
        _state = null;
        Interlocked.Exchange(ref _pendingFrame, null);
        Screenshot.Source = null;
        PageText.Text = Address.Text = "";
        Render();
        if (target is not { } next) return;
        var response = model.Host.BrowserCommand("browserOpen", _viewer, next.Server, next.Session);
        if (!response.Ok) Disconnected();
    }

    private void Changed(long viewer, BrowserUpdateDto state) => _ui.TryEnqueue(() =>
    {
        if (viewer != _viewer || _target is null) return;
        if (state.Closed) { Disconnected(); return; }
        if (!string.IsNullOrEmpty(state.Error)) { Notice(state.Error); return; }
        var tab = state.Tabs?.FirstOrDefault(t => t.Active);
        if (tab?.Id != _state?.Tabs?.FirstOrDefault(t => t.Active)?.Id)
        {
            Screenshot.Source = null;
            PageText.Text = "";
        }
        if (Address.FocusState == FocusState.Unfocused) Address.Text = tab?.Url ?? "";
        _state = state;
        Render();
    });

    private void Disconnected()
    {
        _state = null;
        Screenshot.Source = null;
        Render();
        Retry.Visibility = Visibility.Visible;
        WebButton.Visibility = Visibility.Visible;
        Notice("浏览器连接已断开。");
    }

    private void Notice(string? text)
    {
        Status.Text = text ?? "";
        Status.Visibility = string.IsNullOrWhiteSpace(text) ? Visibility.Collapsed : Visibility.Visible;
    }

    private void Render()
    {
        var online = _state?.Installed == true;
        var tab = online && _state?.Tabs?.Any(t => t.Active) == true;
        Toolbar.IsHitTestVisible = Address.IsEnabled = TabsButton.IsEnabled = online;
        BackButton.IsEnabled = ForwardButton.IsEnabled = ReloadButton.IsEnabled = tab;
        WebButton.Visibility = _state is { Installed: false } ? Visibility.Visible : Visibility.Collapsed;
        Retry.Visibility = Visibility.Collapsed;
        InputBar.Visibility = tab ? Visibility.Visible : Visibility.Collapsed;
        Actions.Visibility = Visibility.Collapsed;
        if (_state?.Pending is { } request)
        {
            var confirm = request.Kind == "confirm";
            Notice(string.Join("\n", new[] { request.Reason, request.Url, request.Target, request.Text }
                .Where(s => !string.IsNullOrWhiteSpace(s))));
            Confirm.Content = confirm ? "允许" : "交还给 Agent";
            Decline.Visibility = confirm ? Visibility.Visible : Visibility.Collapsed;
            Actions.Visibility = Visibility.Visible;
        }
        else Notice(_target is null ? "打开会话以查看远程浏览器。" : _state is null ? "连接中…"
            : !online ? "服务器未安装浏览器。" : null);
    }

    private bool Send(object input)
    {
        if (_model is not { } model || _target is not { } target || _state?.Installed != true) return false;
        var response = model.Host.BrowserCommand("browserInput", _viewer, target.Server, target.Session, input);
        if (!response.Ok) Notice(response.Error?.Message ?? "浏览器连接已断开。");
        return response.Ok;
    }

    private void Respond(object sender, RoutedEventArgs e)
    {
        if (_state?.Pending is not { } request) return;
        if (request.Kind == "handoff") Send(new { command = "done" });
        else if (request.Kind == "confirm") Send(new { command = "answer", request.Id, allow = ReferenceEquals(sender, Confirm) });
    }

    private void ShowTabs(object sender, RoutedEventArgs e)
    {
        var viewer = _viewer;
        var menu = _menu = new MenuFlyout();
        void Add(string label, object input)
        {
            var item = new MenuFlyoutItem { Text = label };
            item.Click += (_, _) => { if (viewer == _viewer) Send(input); };
            menu.Items.Add(item);
        }
        Add("新建标签", new { command = "newTab" });
        if (_state?.Tabs is { Length: > 0 } tabs)
        {
            if (tabs.FirstOrDefault(t => t.Active) is { } active)
                Add("关闭当前标签", new { command = "close", tab = active.Id });
            menu.Items.Add(new MenuFlyoutSeparator());
            foreach (var tab in tabs)
            {
                var item = new RadioMenuFlyoutItem { Text = string.IsNullOrEmpty(tab.Title) ? tab.Url : tab.Title, IsChecked = tab.Active };
                item.Click += (_, _) => { if (viewer == _viewer) Send(new { command = "select", tab = tab.Id }); };
                menu.Items.Add(item);
            }
        }
        menu.ShowAt(TabsButton);
    }

    private void Back(object sender, RoutedEventArgs e) => Send(new { command = "back" });
    private void Forward(object sender, RoutedEventArgs e) => Send(new { command = "forward" });
    private void Reload(object sender, RoutedEventArgs e) => Send(new { command = "reload" });

    private void SubmitAddress(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter || e.OriginalKey == (VirtualKey)0xE5) return;
        e.Handled = true;
        var text = Address.Text.Trim();
        if (text.Length == 0) return;
        var candidate = text.Contains("://", StringComparison.Ordinal) ? text : $"https://{text}";
        if (!WebHandoffRoutes.IsSafeExternalUrl(candidate) || !Uri.TryCreate(candidate, UriKind.Absolute, out var uri))
        {
            Notice("请输入 HTTP 或 HTTPS 地址。");
            return;
        }
        Send(new { command = "navigate", url = uri.AbsoluteUri });
    }

    private async void OpenWeb(object sender, RoutedEventArgs e)
    {
        if (_model is { } model && !await model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Plugins, Id: "riffet.browser")))
            Notice("无法打开服务器网页。");
    }

    // Coalesce before crossing to the UI queue, including while WinUI is decoding a JPEG.
    private void ReceiveFrame(long viewer, byte[] bytes)
    {
        if (viewer != Interlocked.Read(ref _viewer)) return;
        Interlocked.Exchange(ref _pendingFrame, new Frame(viewer, bytes));
        if (Interlocked.Exchange(ref _decoding, 1) == 0 && !_ui.TryEnqueue(Decode))
            Interlocked.Exchange(ref _decoding, 0);
    }

    private async void Decode()
    {
        try
        {
            while (Interlocked.Exchange(ref _pendingFrame, null) is { } frame)
            {
                if (frame.Viewer != _viewer) continue;
                var state = _state;
                using var stream = new MemoryStream(frame.Bytes, writable: false).AsRandomAccessStream();
                var image = new BitmapImage();
                try { await image.SetSourceAsync(stream); }
                catch (Exception ex) when (ex is ArgumentException or System.Runtime.InteropServices.COMException) { continue; }
                if (_viewer == frame.Viewer && state == _state && _state?.Installed == true) Screenshot.Source = image;
            }
        }
        finally
        {
            Interlocked.Exchange(ref _decoding, 0);
            if (_pendingFrame != null && Interlocked.Exchange(ref _decoding, 1) == 0) _ui.TryEnqueue(Decode);
        }
    }
}
