using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media.Imaging;
using Riffet.Shell;
using Riffet.Theme.Generated;
using Riffet.Core.State;
using Windows.System;

namespace Riffet.Features.Browser;

public enum BrowserNavigation { Back, Forward, Reload, Navigate }

public sealed partial class BrowserPanel : UserControl
{
    // BROWSER_PLUGIN_BUDGET.viewerBufferBytes.
    private const int FrameLimit = 2 * 1024 * 1024;

    private AppModel? _model;
    private (string ServerId, string SessionId)? _target;
    private Func<BrowserNavigation, Uri?, Task>? _navigate;
    private byte[]? _pendingFrame;
    private bool _readingFrame;
    private bool _active;
    private bool _busy;

    public Thickness PanelPadding => new(Space.Sm);

    public BrowserPanel() => InitializeComponent();

    internal void Bind(AppModel model)
    {
        if (_model is not null) Subscribe(_model, false);
        _model = model;
        if (_active) Subscribe(model, true);
        RefreshTarget();
    }

    internal void SetActive(bool active)
    {
        if (_model is null || _active == active) return;
        _active = active;
        Subscribe(_model, active);
        RefreshTarget();
    }

    private void Subscribe(AppModel model, bool subscribe)
    {
        if (subscribe)
        {
            model.Workbench.PropertyChanged += WorkbenchChanged;
            model.PropertyChanged += ModelChanged;
        }
        else
        {
            model.Workbench.PropertyChanged -= WorkbenchChanged;
            model.PropertyChanged -= ModelChanged;
        }
    }

    private void ModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.ActiveServer)) RefreshTarget();
    }

    private void WorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.CurrentServer) or nameof(WorkbenchState.SelectedSessionId))
            RefreshTarget();
    }

    private void RefreshTarget()
    {
        var model = _model;
        (string, string)? target = _active && model?.ActiveServer is { } server
            && model.Workbench.CurrentServer?.Id == server.Id
            && model.Workbench.SelectedSessionId is { Length: > 0 } session
            ? (server.Id, session) : null;
        if (_target != target)
        {
            _target = target;
            _navigate = null;
            _pendingFrame = null;
            Screenshot.Source = null;
            Address.Text = "";
        }
        UpdateControls();
    }

    /// <summary>Installs the navigation callback for the currently selected browser viewer.</summary>
    public void SetViewer(string serverId, string sessionId, Func<BrowserNavigation, Uri?, Task>? navigate)
    {
        if (_target != (serverId, sessionId)) return;
        if (_navigate != navigate)
        {
            _navigate = navigate;
            _pendingFrame = null;
            Screenshot.Source = null;
            Address.Text = "";
        }
        UpdateControls();
    }

    public void SetAddress(string serverId, string sessionId, string url)
    {
        if (_target == (serverId, sessionId) && Address.FocusState == FocusState.Unfocused) Address.Text = url;
    }

    /// <summary>Receives an encoded image frame on the UI thread. The newest waiting frame wins.</summary>
    public async Task PresentFrameAsync(string serverId, string sessionId, byte[] encodedImage)
    {
        if (_target != (serverId, sessionId) || _navigate is null || encodedImage.Length is 0 or > FrameLimit) return;
        _pendingFrame = encodedImage;
        if (_readingFrame) return;

        _readingFrame = true;
        try
        {
            while (_pendingFrame is { } frame && _target is { } target && _navigate is { } viewer)
            {
                _pendingFrame = null;
                using var stream = new MemoryStream(frame, writable: false).AsRandomAccessStream();
                var image = new BitmapImage();
                try { await image.SetSourceAsync(stream); }
                catch (Exception ex) when (ex is ArgumentException or System.Runtime.InteropServices.COMException)
                {
                    continue;
                }
                if (_target == target && _navigate == viewer) Screenshot.Source = image;
            }
        }
        finally { _readingFrame = false; }
    }

    private async void Back(object sender, RoutedEventArgs e) => await NavigateAsync(BrowserNavigation.Back);
    private async void Forward(object sender, RoutedEventArgs e) => await NavigateAsync(BrowserNavigation.Forward);
    private async void Reload(object sender, RoutedEventArgs e) => await NavigateAsync(BrowserNavigation.Reload);

    private async void SubmitAddress(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter) return;
        var text = Address.Text.Trim();
        if (text.Length == 0) return;
        var candidate = text.Contains("://", StringComparison.Ordinal) ? text : $"https://{text}";
        if (!WebHandoffRoutes.IsSafeExternalUrl(candidate) || !Uri.TryCreate(candidate, UriKind.Absolute, out var uri))
        {
            Status.Text = "请输入 HTTP 或 HTTPS 地址。";
            Status.Visibility = Visibility.Visible;
            return;
        }
        e.Handled = true;
        await NavigateAsync(BrowserNavigation.Navigate, uri);
    }

    private async Task NavigateAsync(BrowserNavigation action, Uri? address = null)
    {
        if (_busy || _navigate is not { } navigate) return;
        _busy = true;
        UpdateControls();
        string? error = null;
        try { await navigate(action, address); }
        catch (Exception ex) { if (_navigate == navigate) error = ex.Message; }
        finally { _busy = false; UpdateControls(); }
        if (error is not null)
        {
            Status.Text = error;
            Status.Visibility = Visibility.Visible;
        }
    }

    private async void OpenWeb(object sender, RoutedEventArgs e)
    {
        if (_model is { } model && !await model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Plugins, Id: "riffet.browser")))
            Status.Text = "无法打开服务器网页。";
    }

    private void UpdateControls()
    {
        var connected = _navigate is not null;
        var available = connected && !_busy;
        Toolbar.IsHitTestVisible = available;
        Address.IsEnabled = BackButton.IsEnabled = ForwardButton.IsEnabled = ReloadButton.IsEnabled = available;
        WebButton.Visibility = !connected && _model?.ActiveServer is not null ? Visibility.Visible : Visibility.Collapsed;
        Status.Visibility = connected ? Visibility.Collapsed : Visibility.Visible;
        Status.Text = _target is null ? "打开会话以查看远程浏览器。" : "此客户端尚未接入远程浏览器画面。";
    }
}
