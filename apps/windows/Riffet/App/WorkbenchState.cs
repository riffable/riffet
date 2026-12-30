using System.Collections.ObjectModel;
using System.Collections.Specialized;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Riffet.Core.Bridge;
using Riffet.Core.State;
using Riffet.Features.Transcript;
using Riffet.Features.Conversation;
using Riffet.Theme.Generated;

namespace Riffet.Shell;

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
    private readonly List<(string Id, int Index)> _closedTabs = [];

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

    private readonly SessionInspectorStore _inspector = new();

    private string? _selectedSessionId;
    public string? SelectedSessionId
    {
        get => _selectedSessionId;
        private set
        {
            if (_selectedSessionId == value) return;
            _selectedSessionId = value;
            IsWorking = LatestCore is { Working: true } core && core.SessionId == value;
            NotifyInspectorChange(_inspector.SwitchSession(value));
            OnPropertyChanged();
            OnPropertyChanged(nameof(SelectedSession));
        }
    }

    public SessionSummaryDto? SelectedSession =>
        string.IsNullOrEmpty(_selectedSessionId) ? null : Sessions.FirstOrDefault(s => s.Id == _selectedSessionId);

    public ProjectSummaryDto? SelectedProject => Projects.FirstOrDefault(project => !project.SystemProject && project.Id == SelectedSession?.ProjectId);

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

    public bool IsInspectorOpen
    {
        get => _inspector.IsOpen;
        set
        {
            if (_inspector.SetOpen(value)) OnPropertyChanged();
        }
    }

    private InspectorPlacement _inspectorPlacement = InspectorPlacement.Docked;
    public InspectorPlacement InspectorPlacement
    {
        get => _inspectorPlacement;
        set { _inspectorPlacement = value; OnPropertyChanged(); }
    }

    public InspectorTab ActiveInspectorTab
    {
        get => _inspector.ActiveTab;
        set
        {
            if (_inspector.SetActiveTab(value)) OnPropertyChanged();
        }
    }

    private void NotifyInspectorChange((bool OpenChanged, bool TabChanged) changed)
    {
        if (changed.TabChanged) OnPropertyChanged(nameof(ActiveInspectorTab));
        if (changed.OpenChanged) OnPropertyChanged(nameof(IsInspectorOpen));
    }

    private bool _isTerminalOpen;
    public bool IsTerminalOpen
    {
        get => _isTerminalOpen;
        set { _isTerminalOpen = value; OnPropertyChanged(); }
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

    // Explicit navigation may target the already selected session behind a narrow inspector.
    internal event Action? DetailRequested;
    internal Action<string>? OpenWindow { get; set; }
    private string? _detachedSessionId;
    private readonly string? _pinnedSessionId;
    public event Action<TerminalOutputEvent>? TerminalOutput;
    public event Action<SessionCoreEventDto>? SessionCoreUpdated;
    internal event Action<TimelineFrame>? TimelineUpdated;
    internal event Action<InteractionFrameDto>? InteractionsUpdated;
    internal event Action<SessionAlertDto>? SessionAlert;
    internal InteractionFrameDto? LatestInteractions { get; private set; }
    internal InteractionResponses Responses { get; } = new();
    public event PropertyChangedEventHandler? PropertyChanged;

    // Home hides the conversation without deselecting it in the shared store.
    private string? _hostSessionId;
    internal TimelineFrame? LatestTimeline { get; private set; }
    internal SessionCoreEventDto? LatestCore { get; private set; }
    internal ComposerStateDto? LatestComposer { get; private set; }

    private bool MatchesServer(string? url) => CurrentServer is { } server &&
        string.Equals(url?.TrimEnd('/'), server.BaseUrl.TrimEnd('/'), StringComparison.Ordinal);

    private bool OwnsConversation(string id) =>
        id != _detachedSessionId && (_pinnedSessionId is null || id == _pinnedSessionId);

    public WorkbenchState(WinHostClient host)
    {
        _host = host;
        OpenTabs.CollectionChanged += OnTabsChanged;
    }

    internal WorkbenchState(WorkbenchState main, string sessionId) : this(main._host)
    {
        _pinnedSessionId = sessionId;
        Sessions = main.Sessions;
        Projects = main.Projects;
        CurrentServer = main.CurrentServer;
        ConnectionState = main.ConnectionState;
        ShowSession(sessionId);
    }

    internal void RefreshWindowSelection() => OnPropertyChanged(nameof(SelectedSession));

    internal void DetachSession(string id)
    {
        _detachedSessionId = id;
        if (_hostSessionId == id)
        {
            _hostSessionId = null;
            LatestCore = null;
            LatestTimeline = null;
            LatestComposer = null;
            LatestInteractions = null;
        }
        CloseTab(id);
        _closedTabs.RemoveAll(tab => tab.Id == id);
    }

    internal void ReturnSession(string id, int index, bool restore)
    {
        _detachedSessionId = null;
        if (!restore) return;
        if (OpenTabs.Count >= WorkspaceBudget.MaxTabsPerPane) OpenTabs.RemoveAt(SelectedSessionId == OpenTabs[0] ? 1 : 0);
        OpenTabs.Insert(Math.Clamp(index, 0, OpenTabs.Count), id);
    }

    public void SetServer(SavedServerEntry? entry)
    {
        // A reconnect installs a fresh store without a selection. Keep this server's tabs.
        _hostSessionId = null;
        LatestTimeline = null;
        LatestInteractions = null;
        Responses.Clear();
        InboxCount = 0;
        LatestCore = null;
        LatestComposer = null;
        IsWorking = false;
        ConnectionState = "disconnected";
        SelectedSessionId = null;
        Sessions.Clear();
        Projects.Clear();
        if (entry != CurrentServer)
        {
            OpenTabs.Clear();
            NotifyInspectorChange(_inspector.Clear());
        }
        CurrentServer = entry;
        LastErrorBanner = null;
    }

    public void SelectSession(string sessionId)
    {
        if (CurrentServer is not { } server) return;
        if (sessionId == _detachedSessionId)
        {
            OpenWindow?.Invoke(sessionId);
            return;
        }
        var response = _host.SelectSession(server.BaseUrl, sessionId);
        if (!response.Ok)
        {
            LastErrorBanner = response.Error?.Message ?? "无法打开会话。";
            return;
        }
        ShowSession(sessionId);
        DetailRequested?.Invoke();
    }

    private void ShowSession(string sessionId)
    {
        if (!OpenTabs.Contains(sessionId))
        {
            var previous = _closedTabs.FindIndex(tab => tab.Id == sessionId);
            var index = previous < 0 ? OpenTabs.Count : Math.Min(_closedTabs[previous].Index, OpenTabs.Count);
            if (previous >= 0) _closedTabs.RemoveAt(previous);
            OpenTabs.Insert(index, sessionId);
            if (OpenTabs.Count > WorkspaceBudget.MaxTabsPerPane)
                OpenTabs.RemoveAt(index == 0 ? OpenTabs.Count - 1 : 0);
        }
        _hostSessionId = sessionId;
        SelectedSessionId = sessionId;
    }

    private void OnTabsChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        if (e.Action == NotifyCollectionChangedAction.Reset) _closedTabs.Clear();
        if (e.Action != NotifyCollectionChangedAction.Remove || e.OldItems?[0] is not string id) return;
        if (id != _detachedSessionId)
        {
            _closedTabs.Add((id, e.OldStartingIndex));
            if (_closedTabs.Count > WorkspaceBudget.ClosedTabsKept) _closedTabs.RemoveAt(0);
        }
        // Deletion from the sidebar also removes a tab. Never reselect the deleted conversation.
        if (id == SelectedSessionId) SelectedSessionId = null;
    }

    internal void CloseTab(string id)
    {
        var at = OpenTabs.IndexOf(id);
        if (at < 0) return;
        if (SelectedSessionId == id)
        {
            if (OpenTabs.Count == 1) OpenNewSessionHome();
            else SelectSession(OpenTabs[at + 1 < OpenTabs.Count ? at + 1 : at - 1]);
        }
        OpenTabs.Remove(id);
    }

    internal bool KeepsDraft(string id) => OpenTabs.Contains(id) || _closedTabs.Exists(tab => tab.Id == id);

    internal bool ReopenTab()
    {
        var index = _closedTabs.FindLastIndex(tab => Sessions.Any(s => s.Id == tab.Id && !s.Archived));
        if (index < 0) return false;
        SelectSession(_closedTabs[index].Id);
        return true;
    }

    public void OpenNewSessionHome()
    {
        SelectedSessionId = null;
        DetailRequested?.Invoke();
    }

    public void ToggleInspector(InspectorTab? tab = null) =>
        NotifyInspectorChange(_inspector.Toggle(tab));

    public void ApplyHostEvent(string eventType, string payloadJson)
    {
        switch (eventType)
        {
            case "connection":
                var conn = JsonSerializer.Deserialize<ConnectionEventDto>(payloadJson, BridgeJson.Options);
                if (conn is not null && MatchesServer(conn.BaseUrl))
                    ConnectionState = conn.State;
                break;

            case "lists":
                var lists = JsonSerializer.Deserialize<ListsEventDto>(payloadJson, BridgeJson.Options);
                if (lists is not null && MatchesServer(lists.BaseUrl))
                {
                    SyncCollection(Sessions, lists.Sessions);
                    SyncCollection(Projects, lists.Projects);
                    OnPropertyChanged(nameof(SelectedSession));
                }
                break;

            case "session_core":
                var core = JsonSerializer.Deserialize<SessionCoreEventDto>(payloadJson, BridgeJson.Options);
                if (core is null || !MatchesServer(core.BaseUrl) || !OwnsConversation(core.SessionId)) break;
                // The host keeps its selection on the new-session page. Remember updates
                // for a return to that tab, without navigating away from the page.
                if (string.IsNullOrEmpty(core.SessionId))
                {
                    if (SelectedSessionId is null) LatestCore = null;
                    break;
                }
                if (core.SessionId != SelectedSessionId)
                {
                    if (core.SessionId == _hostSessionId)
                    {
                        LatestCore = core;
                        break;
                    }
                    if (OpenTabs.Contains(core.SessionId) || _closedTabs.Exists(tab => tab.Id == core.SessionId)) break;
                    ShowSession(core.SessionId);
                }
                LatestCore = core;
                IsWorking = core.Working;
                SessionCoreUpdated?.Invoke(core);
                break;

            case "composer":
                var composer = JsonSerializer.Deserialize<ComposerStateDto>(payloadJson, BridgeJson.Options);
                if (composer is null || !MatchesServer(composer.BaseUrl) || !OwnsConversation(composer.SessionId)) break;
                if (_hostSessionId is not null && composer.SessionId != _hostSessionId) break;
                LatestComposer = composer;
                OnPropertyChanged(nameof(LatestComposer));
                break;

            case "timeline":
                TimelineFrame? frame;
                try { frame = JsonSerializer.Deserialize<TimelineFrame>(payloadJson, BridgeJson.Options); }
                catch (JsonException) { break; }
                if (frame is null || !MatchesServer(frame.BaseUrl) || !OwnsConversation(frame.SessionId)) break;
                if (_hostSessionId is not null && frame.SessionId != _hostSessionId) break;
                LatestTimeline = frame;
                TimelineUpdated?.Invoke(frame);
                break;

            case "interaction":
                var interactions = JsonSerializer.Deserialize<InteractionFrameDto>(payloadJson, BridgeJson.Options);
                if (interactions is null || !MatchesServer(interactions.BaseUrl) || !OwnsConversation(interactions.SessionId)) break;
                LatestInteractions = interactions;
                Responses.Retain(interactions.Requests);
                InteractionsUpdated?.Invoke(interactions);
                break;

            case "session_alert":
                var alert = JsonSerializer.Deserialize<SessionAlertDto>(payloadJson, BridgeJson.Options);
                if (alert is not null && MatchesServer(alert.BaseUrl)) SessionAlert?.Invoke(alert);
                break;

            case "inbox":
                var inbox = JsonSerializer.Deserialize<InboxEventDto>(payloadJson, BridgeJson.Options);
                if (inbox is not null && MatchesServer(inbox.BaseUrl)) InboxCount = inbox.Count;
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
