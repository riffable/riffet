using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Riffet.Core.Bridge;
using Riffet.Core.State;

namespace Riffet.Shell;

public enum InspectorTab
{
    Changes,
    Files,
    Browser,
    Plugins,
}

public enum ServerScopeKind
{
    LocalRelated,
    AllServers,
    SingleServer,
}

/// <summary>
/// Observable workbench view state synchronized from <see cref="WinHostClient"/> events.
/// Strictly UI-facing projection; protocol rules stay in Kotlin (<c>:client</c>).
/// </summary>
public sealed class WorkbenchState : INotifyPropertyChanged
{
    private readonly WinHostClient _host;

    public ObservableCollection<SessionSummaryDto> Sessions { get; } = new();
    public ObservableCollection<ProjectSummaryDto> Projects { get; } = new();
    public ObservableCollection<string> OpenTabs { get; } = new();

    private string _connectionState = "disconnected";
    public string ConnectionState
    {
        get => _connectionState;
        private set { _connectionState = value; OnPropertyChanged(); OnPropertyChanged(nameof(IsConnected)); }
    }

    public bool IsConnected => CurrentServer is not null && _connectionState is "connected" or "live" or "idle" or "connecting";

    private SavedServerEntry? _currentServer;
    public SavedServerEntry? CurrentServer
    {
        get => _currentServer;
        private set { _currentServer = value; OnPropertyChanged(); OnPropertyChanged(nameof(IsConnected)); }
    }

    private string? _selectedSessionId;
    public string? SelectedSessionId
    {
        get => _selectedSessionId;
        private set
        {
            if (_selectedSessionId == value) return;
            _selectedSessionId = value;
            OnPropertyChanged();
            OnPropertyChanged(nameof(SelectedSession));
        }
    }

    public SessionSummaryDto? SelectedSession =>
        string.IsNullOrEmpty(_selectedSessionId) ? null : Sessions.FirstOrDefault(s => s.Id == _selectedSessionId);

    public ProjectSummaryDto? SelectedProject => Projects.FirstOrDefault(project => project.Id == SelectedSession?.ProjectId);

    private bool _isWorking;
    public bool IsWorking
    {
        get => _isWorking;
        private set { _isWorking = value; OnPropertyChanged(); }
    }

    private int _inboxCount;
    public int InboxCount
    {
        get => _inboxCount;
        private set { _inboxCount = value; OnPropertyChanged(); }
    }

    private bool _isSidebarOpen = true;
    public bool IsSidebarOpen
    {
        get => _isSidebarOpen;
        set { _isSidebarOpen = value; OnPropertyChanged(); }
    }

    private bool _isInspectorOpen;
    public bool IsInspectorOpen
    {
        get => _isInspectorOpen;
        set { _isInspectorOpen = value; OnPropertyChanged(); }
    }

    private InspectorPlacement _inspectorPlacement = InspectorPlacement.Docked;
    public InspectorPlacement InspectorPlacement
    {
        get => _inspectorPlacement;
        set { _inspectorPlacement = value; OnPropertyChanged(); }
    }

    private InspectorTab _activeInspectorTab = InspectorTab.Changes;
    public InspectorTab ActiveInspectorTab
    {
        get => _activeInspectorTab;
        set { _activeInspectorTab = value; OnPropertyChanged(); }
    }

    private bool _isTerminalOpen;
    public bool IsTerminalOpen
    {
        get => _isTerminalOpen;
        set { _isTerminalOpen = value; OnPropertyChanged(); }
    }

    private ServerScopeKind _serverScope = ServerScopeKind.LocalRelated;
    public ServerScopeKind ServerScope
    {
        get => _serverScope;
        set { _serverScope = value; OnPropertyChanged(); }
    }

    private string _sidebarSearchQuery = string.Empty;
    public string SidebarSearchQuery
    {
        get => _sidebarSearchQuery;
        set { _sidebarSearchQuery = value; OnPropertyChanged(); }
    }

    private string? _lastErrorBanner;
    public string? LastErrorBanner
    {
        get => _lastErrorBanner;
        set { _lastErrorBanner = value; OnPropertyChanged(); }
    }

    public event Action<TerminalOutputEvent>? TerminalOutput;
    public event Action<SessionCoreEventDto>? SessionCoreUpdated;
    public event Action<string>? TimelineUpdated;
    public event PropertyChangedEventHandler? PropertyChanged;

    internal string? LatestTimeline { get; private set; }
    private string? _hostSessionId;

    public WorkbenchState(WinHostClient host)
    {
        _host = host;
    }

    public void SetServer(SavedServerEntry? entry)
    {
        if (entry != CurrentServer)
        {
            LatestTimeline = null;
            _hostSessionId = null;
            IsWorking = false;
            ConnectionState = "disconnected";
            Sessions.Clear();
            Projects.Clear();
            OpenTabs.Clear();
            SelectedSessionId = null;
        }
        CurrentServer = entry;
        LastErrorBanner = null;
    }

    public void SelectSession(string sessionId)
    {
        var response = _host.SelectSession(sessionId);
        if (!response.Ok)
        {
            LastErrorBanner = response.Error?.Message ?? "无法打开会话。";
            return;
        }
        ShowSession(sessionId);
    }

    private void ShowSession(string sessionId)
    {
        SelectedSessionId = sessionId;
        if (!OpenTabs.Contains(sessionId)) OpenTabs.Add(sessionId);
    }

    public void OpenNewSessionHome()
    {
        SelectedSessionId = null;
    }

    public void SendMessage(string text, bool interrupt = false)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        _host.SendMessage(text, interrupt);
    }

    public void ToggleInspector(InspectorTab? tab = null)
    {
        if (tab is not null && ActiveInspectorTab != tab.Value)
        {
            ActiveInspectorTab = tab.Value;
            IsInspectorOpen = true;
            return;
        }
        IsInspectorOpen = !IsInspectorOpen;
    }

    public void ApplyHostEvent(string eventType, string payloadJson)
    {
        switch (eventType)
        {
            case "connection":
                var conn = JsonSerializer.Deserialize<ConnectionEventDto>(payloadJson, BridgeJson.Options);
                if (conn is not null && CurrentServer is { } server &&
                    string.Equals(conn.BaseUrl.TrimEnd('/'), server.BaseUrl.TrimEnd('/'), StringComparison.OrdinalIgnoreCase))
                    ConnectionState = conn.State;
                break;

            case "lists":
                var lists = JsonSerializer.Deserialize<ListsEventDto>(payloadJson, BridgeJson.Options);
                if (lists is not null)
                {
                    SyncCollection(Sessions, lists.Sessions);
                    SyncCollection(Projects, lists.Projects);
                    OnPropertyChanged(nameof(SelectedSession));
                }
                break;

            case "session_core":
                var core = JsonSerializer.Deserialize<SessionCoreEventDto>(payloadJson, BridgeJson.Options);
                if (core is not null)
                {
                    var sessionId = string.IsNullOrEmpty(core.SessionId) ? null : core.SessionId;
                    if (_hostSessionId != sessionId)
                    {
                        if (sessionId is not null) ShowSession(sessionId);
                        else if (SelectedSessionId == _hostSessionId) SelectedSessionId = null;
                        _hostSessionId = sessionId;
                    }
                    IsWorking = core.Working;
                    SessionCoreUpdated?.Invoke(core);
                }
                break;

            case "timeline":
                LatestTimeline = payloadJson;
                TimelineUpdated?.Invoke(payloadJson);
                break;

            case "inbox":
                var inbox = JsonSerializer.Deserialize<InboxEventDto>(payloadJson, BridgeJson.Options);
                if (inbox is not null) InboxCount = inbox.Count;
                break;

            case "error":
                var err = JsonSerializer.Deserialize<HostError>(payloadJson, BridgeJson.Options);
                if (err is not null) LastErrorBanner = err.Message;
                break;
        }
    }

    internal void OnTerminalOutput(TerminalOutputEvent ev) => TerminalOutput?.Invoke(ev);

    private static void SyncCollection<T>(ObservableCollection<T> target, IReadOnlyList<T> next)
    {
        target.Clear();
        for (var i = 0; i < next.Count; i++) target.Add(next[i]);
    }

    private void OnPropertyChanged([CallerMemberName] string? name = null) =>
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
}
