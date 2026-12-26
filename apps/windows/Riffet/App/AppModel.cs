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
            AppVersion: "0.16.0",
            IanaTimeZone: ianaZone));

        Tray.Start();
        Notifications.Initialize(this);
        ShellIntegration.EnsureProtocolRegistered();
        RegisterGlobalHotkeys();

        _ = BootstrapConnectionAsync();
    }

    private async Task BootstrapConnectionAsync()
    {
        var probe = await WslHost.ProbeAsync(Preferences.PreferredWslDistro);
        _uiQueue.TryEnqueue(() => WslPresence = probe.Presence);

        // 1. Prefer last explicitly selected server if present.
        var last = Servers.FirstOrDefault(s => s.Id == Preferences.LastServerId);
        if (last is not null)
        {
            _uiQueue.TryEnqueue(() => ConnectToServer(last));
            return;
        }

        // 2. Otherwise adopt a running WSL 2 local server with zero-QR auto-pairing.
        if (probe.Presence == WslServerPresence.RunningAdopted && probe.Daemon is not null)
        {
            var paired = await WslHost.EnsureAutoPairedAsync(probe.Daemon, Environment.MachineName);
            if (paired)
            {
                var wslEntry = new SavedServerEntry(
                    Id: $"wsl:{probe.Daemon.Distro}",
                    Name: $"本机 WSL ({probe.Daemon.Distro})",
                    BaseUrl: probe.Daemon.BaseUrl,
                    IsWslLocal: true,
                    WslDistro: probe.Daemon.Distro,
                    AddedAt: DateTimeOffset.UtcNow);
                _uiQueue.TryEnqueue(() =>
                {
                    UpsertServer(wslEntry);
                    ConnectToServer(wslEntry);
                });
                return;
            }
        }

        // 3. Fallback: detached workbench shell with SetupCard (docs/design/DECISIONS.md 2026-11-18).
        _uiQueue.TryEnqueue(() => Host.InstallDetached());
    }

    public void ConnectToServer(SavedServerEntry entry)
    {
        if (Workbench.CurrentServer == entry && Workbench.IsConnected) return;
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
        Host.ForgetToken(entry.BaseUrl);
        Servers.Remove(entry);
        _stateStore.SaveServers(Servers);
        if (ActiveServer?.Id == entry.Id)
        {
            ActiveServer = null;
            var next = Servers.FirstOrDefault();
            if (next is not null) ConnectToServer(next);
            else
            {
                Workbench.SetServer(null);
                Host.InstallDetached();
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

        _uiQueue.TryEnqueue(() =>
        {
            UpsertServer(entry);
            ConnectToServer(entry);
        });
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
            Workbench.ApplyHostEvent(eventType, payloadJson);
            if (eventType == "inbox")
            {
                Tray.UpdateBadgeCount(Workbench.InboxCount);
            }
        });
    }

    private void OnPropertyChanged([CallerMemberName] string? name = null) =>
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));

    public void Dispose()
    {
        Host.EventReceived -= OnHostEvent;
        Host.TerminalOutputReceived -= Workbench.OnTerminalOutput;
        Hotkeys.Dispose();
        Dictation.Dispose();
        Tray.Dispose();
        Host.Dispose();
    }
}
