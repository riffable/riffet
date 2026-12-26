using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.UI.Dispatching;
using Riffet.Core.Bridge;
using Riffet.Core.Server;
using Riffet.Core.State;
using Riffet.Server;
using Riffet.Services;
using Riffet.Theme;

namespace Riffet.Shell;

/// <summary>
/// Process-scoped application model matching <c>apps/macos/Riffet/App/AppModel.swift</c>.
/// Owns the single <see cref="WinHostClient"/>, multi-server registry, WSL 2 server host,
/// local preferences, and OS services (tray, notifications, hotkeys, device control).
/// </summary>
public sealed class AppModel : INotifyPropertyChanged, IDisposable
{
    private readonly DispatcherQueue _uiQueue;
    private readonly LocalStateStore _stateStore;
    private readonly WindowsCredentialSecretStore _secrets;
    private readonly WinDeviceActions _deviceActions;

    public WinHostClient Host { get; }
    public WorkbenchState Workbench { get; }
    internal ConversationWindow? SessionWindow { get; set; }
    internal WorkbenchState WorkbenchFor(string sessionId) =>
        SessionWindow is { } window && window.Target.SessionId == sessionId ? window.State : Workbench;
    internal bool IsVisibleInWindow(string sessionId) =>
        SessionWindow is { IsActive: true } window && window.Target.SessionId == sessionId;
    public WslServerHost WslHost { get; }
    public WebHandoffService WebHandoff { get; }
    public TrayService Tray { get; }
    public ToastNotificationService Notifications { get; }
    public WindowsHelloService Hello { get; }
    public GlobalHotkeyService Hotkeys { get; }
    public VoiceDictationService Dictation { get; }
    public ProtocolAndShellService ShellIntegration { get; }
    public UpdateService Updates { get; }

    public ObservableCollection<SavedServerEntry> Servers { get; } = new();

    private LocalPreferences _preferences;
    public LocalPreferences Preferences
    {
        get => _preferences;
        private set
        {
            _preferences = value;
            OnPropertyChanged();
        }
    }

    private SavedServerEntry? _activeServer;
    public SavedServerEntry? ActiveServer
    {
        get => _activeServer;
        private set
        {
            SessionWindow?.Discard();
            _activeServer = value;
            OnPropertyChanged();
            OnPropertyChanged(nameof(ActiveServerBaseUrl));
        }
    }

    public string ActiveServerBaseUrl => ActiveServer?.BaseUrl ?? string.Empty;

    private WslServerPresence _wslPresence = WslServerPresence.NoWsl;
    public WslServerPresence WslPresence
    {
        get => _wslPresence;
        private set
        {
            _wslPresence = value;
            OnPropertyChanged();
        }
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    public AppModel(DispatcherQueue uiQueue)
    {
        _uiQueue = uiQueue;
        _stateStore = new LocalStateStore();
        _preferences = _stateStore.LoadPreferences();
        _secrets = new WindowsCredentialSecretStore();

        Hello = new WindowsHelloService();
        Notifications = new ToastNotificationService();
        _deviceActions = new WinDeviceActions(Notifications, Hello);
        Host = new WinHostClient(_secrets, _deviceActions);
        Workbench = new WorkbenchState(Host);
        WslHost = new WslServerHost(_secrets);
        WebHandoff = new WebHandoffService(Host, () => ActiveServerBaseUrl);
        Tray = new TrayService(this);
        Hotkeys = new GlobalHotkeyService();
        Dictation = new VoiceDictationService();
        ShellIntegration = new ProtocolAndShellService();
        Updates = new UpdateService();

        Host.EventReceived += OnHostEvent;
        Host.TerminalOutputReceived += Workbench.OnTerminalOutput;
    }

    public void Start(string[] args)
    {
        ThemeManager.Current.Apply(_preferences.ThemeId, _preferences.ThemeMode);

        foreach (var entry in _stateStore.LoadServers())
        {
            Servers.Add(entry);
        }

        var ianaZone = TimeZoneInfo.TryConvertWindowsIdToIanaId(TimeZoneInfo.Local.Id, out var iana) ? iana : "UTC";
        Host.Start(new WinHostConfig(
            DataDir: _stateStore.RootDir,
            DeviceName: Environment.MachineName,
            AppVersion: Updates.CurrentVersion,
            IanaTimeZone: ianaZone));

        Tray.Start();
        Notifications.Initialize(this);
        ShellIntegration.EnsureProtocolRegistered();
        RegisterGlobalHotkeys();

        _ = BootstrapConnectionAsync();
    }

    private int _wslProbeVersion;
    private int _connectionVersion;

    // A slow distro probe or pairing must not overwrite a newer server selection.
    internal Func<bool> BeginWslConnection()
    {
        var version = ++_connectionVersion;
        var preferred = Preferences.PreferredWslDistro;
        return () => version == _connectionVersion && preferred == Preferences.PreferredWslDistro;
    }

    internal async Task<WslProbeResult> ProbeWslAsync()
    {
        var version = ++_wslProbeVersion;
        var preferred = Preferences.PreferredWslDistro;
        var probe = await WslHost.ProbeAsync(preferred);
        if (version == _wslProbeVersion && preferred == Preferences.PreferredWslDistro)
            WslPresence = probe.Presence;
        return probe;
    }

    private Task BootstrapConnectionAsync()
    {
        var last = Servers.FirstOrDefault(s => s.Id == Preferences.LastServerId);
        if (last is not { IsWslLocal: false }) return ConnectLocalAsync(last, userInitiated: false);
        ConnectToServer(last);
        return ProbeWslAsync();
    }

    private async Task ConnectLocalAsync(SavedServerEntry? saved, bool userInitiated)
    {
        var current = BeginWslConnection();
        var probe = userInitiated && saved?.WslDistro is { } distro && distro != Preferences.PreferredWslDistro
            ? await WslHost.ProbeAsync(distro)
            : await ProbeWslAsync();
        if (!current()) return;
        var error = probe.Presence == WslServerPresence.RunningAdopted && probe.Daemon is { } daemon &&
            (saved is null || string.Equals(saved.WslDistro, daemon.Distro, StringComparison.OrdinalIgnoreCase))
            ? await ConnectWslAsync(daemon, current, userInitiated)
            : "暂时无法连接 WSL 本机服务。";
        if (!current() || error is null) return;
        if (ActiveServer is null) Host.InstallDetached();
        if (userInitiated) Workbench.LastErrorBanner = error;
    }

    // The native credential store and caches are keyed by base URL. A different
    // distribution must never receive an existing entry's credential or replace it.
    private string? LocalAddressConflict(string baseUrl, string? distro)
    {
        var other = Servers.FirstOrDefault(s => s.BaseUrl.Equals(baseUrl, StringComparison.OrdinalIgnoreCase) &&
            (s.IsWslLocal != (distro is not null) || !string.Equals(s.WslDistro, distro, StringComparison.OrdinalIgnoreCase)));
        return other is null ? null : $"此地址已用于「{other.Name}」，请换一个端口。";
    }

    internal async Task<string?> ConnectWslAsync(WslDaemonInfo daemon, Func<bool> current, bool userInitiated = true)
    {
        if (LocalAddressConflict(daemon.BaseUrl, daemon.Distro) is { } conflict) return conflict;
        var existing = Servers.FirstOrDefault(s => s.IsWslLocal &&
            string.Equals(s.WslDistro, daemon.Distro, StringComparison.OrdinalIgnoreCase));
        bool CanPair() => current() && SessionWindow?.CanLeaveServer() != false;
        var paired = await WslHost.EnsureAutoPairedAsync(daemon, Environment.MachineName, existing, CanPair, userInitiated);
        if (!current()) return null;
        if (paired == LocalPairingResult.Failed) return "本机服务配对失败。";
        var entry = existing is not null ? existing with { BaseUrl = daemon.BaseUrl } :
            new SavedServerEntry($"wsl:{daemon.Distro}", $"本机 WSL ({daemon.Distro})", daemon.BaseUrl,
                IsWslLocal: true, WslDistro: daemon.Distro, AddedAt: DateTimeOffset.UtcNow);
        if (existing != entry) UpsertServer(entry);
        ActivateServer(entry, forceReconnect: paired == LocalPairingResult.Issued);
        if (existing is not null && !Servers.Any(s => s.BaseUrl.Equals(existing.BaseUrl, StringComparison.OrdinalIgnoreCase)))
            Host.ForgetToken(existing.BaseUrl);
        return null;
    }

    public void ConnectToServer(SavedServerEntry entry)
    {
        if (SessionWindow?.CanLeaveServer() == false) return;
        if (entry.IsWslLocal) _ = ConnectLocalAsync(entry, userInitiated: true);
        else ActivateServer(entry);
    }

    private void ActivateServer(SavedServerEntry entry, bool forceReconnect = false)
    {
        ++_connectionVersion;
        if (!forceReconnect && Workbench.CurrentServer == entry && Workbench.IsConnected) return;
        _deviceActions.RevokePending();
        ActiveServer = entry;
        UpdatePreferences(p => p with { LastServerId = entry.Id });
        Workbench.SetServer(entry);
        Host.Connect(entry.BaseUrl);
    }

    public void UpsertServer(SavedServerEntry entry)
    {
        var existing = Servers.FirstOrDefault(s =>
            s.Id == entry.Id || s.BaseUrl.Equals(entry.BaseUrl, StringComparison.OrdinalIgnoreCase));
        if (existing is not null)
        {
            var idx = Servers.IndexOf(existing);
            Servers[idx] = entry;
        }
        else
        {
            Servers.Add(entry);
        }
        _stateStore.SaveServers(Servers);
    }

    public void ForgetServer(SavedServerEntry entry)
    {
        if (ActiveServer?.Id == entry.Id && SessionWindow?.CanLeaveServer() == false) return;
        ++_connectionVersion;
        Host.ForgetToken(entry.BaseUrl);
        Servers.Remove(entry);
        _stateStore.SaveServers(Servers);
        if (ActiveServer?.Id == entry.Id)
        {
            _deviceActions.RevokePending();
            ActiveServer = null;
            var next = Servers.FirstOrDefault();
            if (next is { IsWslLocal: false }) ActivateServer(next);
            else
            {
                Workbench.SetServer(null);
                Host.InstallDetached();
                if (next is not null) _ = ConnectLocalAsync(next, userInitiated: false);
            }
        }
    }

    public async Task<(bool Ok, string? Error)> PairRemoteServerAsync(string addressOrJson, string? manualCode)
    {
        var parsed = LocalStateStore.TryParsePairingInput(addressOrJson, manualCode);
        if (parsed is null || string.IsNullOrWhiteSpace(parsed.Code))
        {
            return (false, "请输入有效的服务器地址和一次性配对码，或直接粘贴配对二维码内容。");
        }

        if (LocalAddressConflict(parsed.BaseUrl, null) is { } conflict) return (false, conflict);
        if (SessionWindow?.CanLeaveServer() == false) return (false, "请先处理独立窗口中的会话。");
        var version = ++_connectionVersion;
        var response = await Task.Run(() => Host.Pair(parsed.BaseUrl, parsed.Code, Environment.MachineName));
        if (!response.Ok)
        {
            return (false, response.Error?.Message ?? "配对失败，请确认配对码未过期且地址可达。");
        }

        var name = string.IsNullOrWhiteSpace(parsed.Name)
            ? new Uri(parsed.BaseUrl).Host
            : parsed.Name!;
        var entry = new SavedServerEntry(
            Id: Guid.NewGuid().ToString("N"),
            Name: name,
            BaseUrl: parsed.BaseUrl,
            CertificateFingerprint: parsed.Fingerprint,
            AddedAt: DateTimeOffset.UtcNow);

        if (version != _connectionVersion) return (false, "服务器连接已变化，请重试。");
        if (SessionWindow?.CanLeaveServer() == false) return (false, "请先处理独立窗口中的会话。");
        if (response.Data is not { ValueKind: JsonValueKind.Object } data ||
            !data.TryGetProperty("token", out var value) || value.ValueKind != JsonValueKind.String ||
            string.IsNullOrWhiteSpace(value.GetString())) return (false, "配对失败，未收到设备令牌。");
        try
        {
            LocalPairingService.SavePairing(_secrets, parsed.BaseUrl, value.GetString()!);
        }
        catch (InvalidOperationException)
        {
            return (false, "无法保存设备凭据。");
        }
        UpsertServer(entry);
        ActivateServer(entry);
        return (true, null);
    }

    public void UpdatePreferences(Func<LocalPreferences, LocalPreferences> updater)
    {
        var next = updater(_preferences);
        Preferences = next;
        _stateStore.SavePreferences(next);
        ThemeManager.Current.Apply(next.ThemeId, next.ThemeMode);
    }

    private void RegisterGlobalHotkeys()
    {
        Hotkeys.QuickPromptTriggered += () =>
        {
            _uiQueue.TryEnqueue(() => App.Router.ShowQuickPrompt());
        };
        Hotkeys.DictationTriggered += () =>
        {
            _uiQueue.TryEnqueue(() => App.Router.ToggleGlobalDictation());
        };
        Hotkeys.RegisterDefaults(Preferences.GlobalQuickPromptHotkey, Preferences.GlobalDictationHotkey);
    }

    private void OnHostEvent(string eventType, string payloadJson)
    {
        _uiQueue.TryEnqueue(() =>
        {
            if (eventType.StartsWith("window:", StringComparison.Ordinal))
            {
                SessionWindow?.Receive(eventType, payloadJson);
                return;
            }
            Workbench.ApplyHostEvent(eventType, payloadJson);
            if (eventType == "lists") SessionWindow?.RefreshTitle();
            if (eventType == "inbox")
            {
                Tray.UpdateBadgeCount(Workbench.InboxCount);
            }
        });
    }

    private void OnPropertyChanged([CallerMemberName] string? name = null) =>
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));

    internal void RevokePendingDeviceActions() => _deviceActions.RevokePending();

    public void Dispose()
    {
        SessionWindow?.Discard();
        _deviceActions.RevokePending();
        ++_connectionVersion;
        ++_wslProbeVersion;
        Host.EventReceived -= OnHostEvent;
        Host.TerminalOutputReceived -= Workbench.OnTerminalOutput;
        Hotkeys.Dispose();
        Dictation.Dispose();
        Tray.Dispose();
        Host.Dispose();
    }
}
