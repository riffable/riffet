using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Core.Server;
using Riffet.Core.State;

namespace Riffet.Features.Home;

public sealed partial class ServerConnectionView : UserControl
{
    private AppModel? _model;
    private bool _remoteOnly;
    private bool _busy;

    public ServerConnectionView()
    {
        InitializeComponent();
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) =>
        {
            if (_model is not null) _model.PropertyChanged -= OnModelChanged;
            PairingCode.Password = string.Empty;
            ServerAddress.Text = string.Empty;
            ConnectionError.Visibility = Visibility.Collapsed;
        };
    }

    internal event Action? ConnectionRequested;

    internal void Bind(AppModel model, bool remoteOnly = false)
    {
        if (_model is not null) _model.PropertyChanged -= OnModelChanged;
        _model = model;
        _remoteOnly = remoteOnly;
        if (IsLoaded) Subscribe();
        RefreshLocalAction();
    }

    internal static async Task ShowPairingAsync(AppModel model, XamlRoot root)
    {
        var view = new ServerConnectionView();
        view.Bind(model, remoteOnly: true);
        var dialog = new ContentDialog
        {
            XamlRoot = root,
            Title = "连接服务器",
            CloseButtonText = "关闭",
            Content = view,
        };
        view.ConnectionRequested += dialog.Hide;
        await dialog.ShowAsync();
    }

    private void Subscribe()
    {
        if (_model is not null) _model.PropertyChanged += OnModelChanged;
        RefreshLocalAction();
    }

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.WslPresence)) RefreshLocalAction();
    }

    private void RefreshLocalAction()
    {
        var label = _remoteOnly ? null : _model?.WslPresence switch
        {
            WslServerPresence.InstalledStopped => "在 WSL 中启动服务",
            WslServerPresence.WslWithoutRiffet => "安装 WSL 本机服务",
            WslServerPresence.RunningAdopted => "连接 WSL 本机服务",
            _ => null,
        };
        LocalServerButton.Content = label;
        LocalServerButton.Visibility = label is null ? Visibility.Collapsed : Visibility.Visible;
    }

    private void OnAddressChanged(object sender, TextChangedEventArgs e)
    {
        var isJson = ServerAddress.Text.TrimStart().StartsWith('{');
        if (PairingCode is not null)
            PairingCode.Visibility = isJson ? Visibility.Collapsed : Visibility.Visible;
    }

    private async void OnPairClick(object sender, RoutedEventArgs e)
    {
        await ConnectAsync(async model =>
        {
            var (ok, error) = await model.PairRemoteServerAsync(ServerAddress.Text, PairingCode.Password);
            return ok ? null : error ?? "配对失败。";
        });
    }

    private async void OnLocalServerClick(object sender, RoutedEventArgs e) =>
        await ConnectAsync(ConnectLocalAsync);

    private static async Task<string?> ConnectLocalAsync(AppModel model)
    {
        var initialServer = model.ActiveServer;
        var host = model.WslHost;
        var probe = await host.ProbeAsync(model.Preferences.PreferredWslDistro);
        if (probe.Distro is not { } distro) return "找不到 WSL 2 发行版。";

        if (probe.Presence == WslServerPresence.WslWithoutRiffet)
        {
            var (ok, _) = await host.InstallInWslAsync(distro);
            if (!ok) return "安装失败，请在 WSL 中完成 Riffet 安装。";
            probe = await host.ProbeAsync(distro);
        }

        if (probe.Presence == WslServerPresence.InstalledStopped)
        {
            if (!await host.StartServerAsync(distro)) return "WSL 服务启动失败。";
            probe = await host.ProbeAsync(distro);
        }

        if (probe.Daemon is not { } daemon ||
            !await host.EnsureAutoPairedAsync(daemon, Environment.MachineName))
        {
            return "暂时无法连接 WSL 本机服务。";
        }

        var id = $"wsl:{daemon.Distro}";
        var server = new SavedServerEntry(id, $"本机 WSL ({daemon.Distro})", daemon.BaseUrl,
            IsWslLocal: true, WslDistro: daemon.Distro, AddedAt: DateTimeOffset.UtcNow);
        model.UpsertServer(server);
        if (model.ActiveServer == initialServer) model.ConnectToServer(server);
        return null;
    }

    private async Task ConnectAsync(Func<AppModel, Task<string?>> connect)
    {
        if (_model is not { } model || _busy) return;
        _busy = true;
        LocalServerButton.IsEnabled = ServerAddress.IsEnabled = PairingCode.IsEnabled = PairButton.IsEnabled = false;
        ConnectionError.Visibility = Visibility.Collapsed;
        ConnectionProgress.Visibility = Visibility.Visible;
        ConnectionProgress.IsActive = true;
        string? error;
        try
        {
            error = await connect(model);
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or IOException or HttpRequestException)
        {
            error = "无法连接服务器。";
        }
        finally
        {
            _busy = false;
            LocalServerButton.IsEnabled = ServerAddress.IsEnabled = PairingCode.IsEnabled = PairButton.IsEnabled = true;
            ConnectionProgress.IsActive = false;
            ConnectionProgress.Visibility = Visibility.Collapsed;
        }

        if (!ReferenceEquals(model, _model) || !IsLoaded) return;

        if (error is null)
        {
            ServerAddress.Text = string.Empty;
            PairingCode.Password = string.Empty;
            ConnectionRequested?.Invoke();
        }
        else
        {
            ConnectionError.Message = error;
            ConnectionError.Visibility = Visibility.Visible;
        }
    }
}
