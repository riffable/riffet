using System.Collections.Specialized;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Core.Bridge;
using Riffet.Core.State;
using Riffet.Features.Home;
using Riffet.Theme;
using Riffet.Theme.Generated;
using TypeSize = Riffet.Theme.Generated.FontSize;
using RiffetApplication = Riffet.App;

namespace Riffet.Features.Sidebar;

public sealed partial class SidebarView : UserControl
{
    private static readonly string[] TimeBuckets = ["进行中", "今天", "昨天", "近 7 天", "近 30 天", "更早"];
    private readonly HashSet<string> _collapsedProjects = new(StringComparer.Ordinal);
    private AppModel? _model;
    private bool _updatingFilter;
    private bool _refreshQueued;
    private bool _editingSession;
    private string? _serverId;

    private static Thickness SidebarPadding => new(Space.Sm, 0, Space.Sm, Space.Sm);

    public SidebarView()
    {
        InitializeComponent();
        ToolTipService.SetToolTip(NewSession, Shortcuts.All.First(shortcut => shortcut.Id == "newSession").DisplayHint);
        AddWebLink("任务看板", WebPageKind.Tasks);
        AddWebLink("模型协作", WebPageKind.Council);
        AddWebLink("插件", WebPageKind.Plugins);
        AddWebLink("扩展", WebPageKind.Extensions);
        AddWebLink("统计", WebPageKind.Stats);
        AddWebLink("收藏", WebPageKind.Marks);
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) => Unsubscribe();
    }

    public void Bind(AppModel model)
    {
        Unsubscribe();
        _model = model;
        _serverId = model.ActiveServer?.Id;
        _collapsedProjects.Clear();
        if (IsLoaded) Subscribe();
        RefreshFilter();
        RefreshServer();
        RebuildSessions();
    }

    private void Subscribe()
    {
        if (_model is null) return;
        _model.PropertyChanged += OnModelChanged;
        _model.Workbench.PropertyChanged += OnWorkbenchChanged;
        _model.Workbench.Sessions.CollectionChanged += OnListsChanged;
        _model.Workbench.Projects.CollectionChanged += OnListsChanged;
        RefreshFilter();
        RefreshServer();
        RebuildSessions();
    }

    private void Unsubscribe()
    {
        if (_model is null) return;
        _model.PropertyChanged -= OnModelChanged;
        _model.Workbench.PropertyChanged -= OnWorkbenchChanged;
        _model.Workbench.Sessions.CollectionChanged -= OnListsChanged;
        _model.Workbench.Projects.CollectionChanged -= OnListsChanged;
    }

    private void OnListsChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        if (_refreshQueued) return;

        // Workbench replaces both collections in the same dispatcher callback.
        _refreshQueued = DispatcherQueue.TryEnqueue(() =>
        {
            _refreshQueued = false;
            if (IsLoaded) RebuildSessions();
        });
    }

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.Preferences))
        {
            var grouped = _model?.Preferences.SessionSortMode == SessionListSortMode.ProjectGrouped;
            if (SortMode.IsChecked != grouped) RebuildSessions();
        }

        if (e.PropertyName == nameof(AppModel.ActiveServer))
        {
            var nextId = _model?.ActiveServer?.Id;
            if (_serverId != nextId)
            {
                _serverId = nextId;
                _collapsedProjects.Clear();
                SessionGroups.Children.Clear();
            }
            RefreshServer();
        }
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        switch (e.PropertyName)
        {
            case nameof(WorkbenchState.IsConnected):
                RefreshServer();
                break;
            case nameof(WorkbenchState.LastErrorBanner):
                var error = _model?.Workbench.LastErrorBanner;
                SessionActionError.Message = error ?? "";
                SessionActionError.IsOpen = error is not null;
                break;
            case nameof(WorkbenchState.SidebarSearchQuery):
                RefreshFilter();
                RebuildSessions();
                break;
        }
    }

    private void RefreshFilter()
    {
        if (_model is null || Filter.Text == _model.Workbench.SidebarSearchQuery) return;
        _updatingFilter = true;
        Filter.Text = _model.Workbench.SidebarSearchQuery;
        _updatingFilter = false;
    }

    private void RefreshServer()
    {
        var name = _model?.ActiveServer?.Name;
        ServerLabel.Text = name is null
            ? "连接服务器…"
            : _model!.Workbench.ConnectionState is "connected" or "live" or "idle" ? name : $"{name} · 离线";
        ToolTipService.SetToolTip(ServerButton, ServerLabel.Text);
        CreateMember.IsEnabled = name is not null;
        foreach (var child in WebLinks.Children.OfType<Button>()) child.IsEnabled = name is not null;
    }

    private void RebuildSessions()
    {
        if (_model is not { } model) return;
        SessionGroups.Children.Clear();
        var grouped = model.Preferences.SessionSortMode == SessionListSortMode.ProjectGrouped;
        SortMode.IsChecked = grouped;
        if (model.ActiveServer is null) return;

        var filter = model.Workbench.SidebarSearchQuery.Trim();
        var projectNames = model.Workbench.Projects.ToDictionary(project => project.Id, project => project.Name);
        var sessions = model.Workbench.Sessions
            .Where(session => !session.Archived &&
                (SessionTitle(session).Contains(filter, StringComparison.CurrentCultureIgnoreCase) ||
                 projectNames.GetValueOrDefault(session.ProjectId ?? string.Empty, string.Empty)
                     .Contains(filter, StringComparison.CurrentCultureIgnoreCase)))
            .Select(session => (Session: session, Updated: ParseTime(session.UpdatedAt)))
            .OrderByDescending(row => row.Session.Pinned)
            .ThenByDescending(row => row.Updated)
            .ToArray();

        if (grouped)
        {
            var groups = sessions.GroupBy(row => row.Session.ProjectId ?? string.Empty)
                .OrderBy(group => projectNames.GetValueOrDefault(group.Key, "无项目"), StringComparer.CurrentCulture);
            foreach (var group in groups)
            {
                var key = group.Key;
                var expander = new Expander
                {
                    Header = projectNames.GetValueOrDefault(key, "无项目"),
                    HorizontalAlignment = HorizontalAlignment.Stretch,
                    HorizontalContentAlignment = HorizontalAlignment.Stretch,
                    Content = SessionRows(model, group.Select(row => row.Session)),
                    IsExpanded = filter.Length > 0 || !_collapsedProjects.Contains(key),
                };
                if (filter.Length == 0)
                {
                    expander.Expanding += (_, _) => _collapsedProjects.Remove(key);
                    expander.Collapsed += (_, _) => _collapsedProjects.Add(key);
                }
                SessionGroups.Children.Add(expander);
            }
        }
        else
        {
            var today = DateTime.Today;
            foreach (var group in sessions.GroupBy(row => TimeBucket(row.Session, row.Updated, today)).OrderBy(g => g.Key))
            {
                SessionGroups.Children.Add(new TextBlock
                {
                    Text = TimeBuckets[group.Key],
                    FontSize = TypeSize.Xs,
                    Margin = new Thickness(Space.Sm, Space.Sm, 0, 0),
                });
                SessionGroups.Children.Add(SessionRows(model, group.Select(row => row.Session)));
            }
        }

        if (filter.Length > 0 && sessions.Length == 0)
        {
            SessionGroups.Children.Add(new TextBlock { Text = "没有匹配的会话", FontSize = TypeSize.Xs });
        }
    }

    private StackPanel SessionRows(AppModel model, IEnumerable<SessionSummaryDto> sessions)
    {
        var rows = new StackPanel();
        var server = model.ActiveServer;
        foreach (var session in sessions)
        {
            var (status, indicator) = session.Status switch
            {
                "waiting" => ("等待处理", "○"),
                "starting" or "running" or "cancelling" => ("进行中", "●"),
                _ => ((string?)null, (string?)null),
            };
            var title = SessionTitle(session);
            var row = MakeRow(title, indicator, session.Pinned ? "\uE718" : null);
            AutomationProperties.SetName(row, string.Join("，", new[] { title, status, session.Pinned ? "已置顶" : null }
                .OfType<string>()));
            ToolTipService.SetToolTip(row, AutomationProperties.GetName(row));
            row.Click += (_, _) =>
            {
                if (server == model.ActiveServer) model.Workbench.SelectSession(session.Id);
            };

            var menu = new MenuFlyout();
            AddAction(session.Pinned ? "取消置顶" : "置顶", _ =>
                model.Host.UpdateSession(session.Id, pinned: !session.Pinned));
            AddAction("归档", _ => model.Host.UpdateSession(session.Id, archived: true));
            AddAction("重命名", name => model.Host.UpdateSession(session.Id, title: name), rename: true);
            var openWeb = new MenuFlyoutItem { Text = "在 Web 中打开" };
            openWeb.Click += async (_, _) =>
            {
                if (server is not null && server == model.ActiveServer)
                {
                    await OpenSessionInWebAsync(model, server, session.Id);
                }
            };
            menu.Items.Add(openWeb);
            AddAction("删除", _ => model.Host.DeleteSession(session.Id), deleting: true);
            row.ContextFlyout = menu;
            rows.Children.Add(row);

            void AddAction(string label, Func<string?, HostResponse> command, bool rename = false, bool deleting = false)
            {
                var item = new MenuFlyoutItem { Text = label };
                menu.Opening += (_, _) => item.IsEnabled = model.Workbench.IsConnected && !_editingSession;
                item.Click += async (_, _) =>
                {
                    if (_editingSession || server != model.ActiveServer || !model.Workbench.IsConnected) return;
                    _editingSession = true;
                    var nameInput = rename ? new TextBox { Text = title } : null;
                    model.Workbench.LastErrorBanner = null;
                    try
                    {
                        if (deleting || nameInput is not null)
                        {
                            var dialog = new ContentDialog
                            {
                                XamlRoot = XamlRoot,
                                Title = deleting ? "删除会话" : "重命名会话",
                                Content = (object?)nameInput ?? $"删除「{title}」后无法撤销。",
                                PrimaryButtonText = deleting ? "删除" : "保存",
                                CloseButtonText = "取消",
                                DefaultButton = deleting ? ContentDialogButton.Close : ContentDialogButton.Primary,
                            };
                            if (nameInput is not null) dialog.Opened += (_, _) => nameInput.SelectAll();
                            if (await dialog.ShowAsync() != ContentDialogResult.Primary ||
                                server != model.ActiveServer || nameInput is not null && string.IsNullOrWhiteSpace(nameInput.Text)) return;
                        }
                        // Read WinUI controls before dispatching to the background thread.
                        var newTitle = nameInput?.Text.Trim();
                        var result = await Task.Run(() => command(newTitle));
                        if (server != model.ActiveServer) return;
                        result.EnsureSuccess();
                        if (deleting) model.Workbench.OpenTabs.Remove(session.Id);
                    }
                    catch (Exception ex)
                    {
                        if (server == model.ActiveServer) model.Workbench.LastErrorBanner = ex.Message;
                    }
                    finally { _editingSession = false; }
                };
                menu.Items.Add(item);
            }
        }
        return rows;
    }

    private static async Task OpenSessionInWebAsync(AppModel model, SavedServerEntry server, string sessionId)
    {
        // WebPageTarget currently has no conversation case. Reuse the Home handoff URL
        // for its scheme, authority and fragment, with the Web conversation path.
        string? pairingCode = null;
        if (model.Workbench.IsConnected)
        {
            try
            {
                var response = await Task.Run(model.Host.CreatePairingCode).WaitAsync(TimeSpan.FromSeconds(2));
                if (response is { Ok: true, Data: { ValueKind: JsonValueKind.Object } data } &&
                    data.TryGetProperty("code", out var code) && code.ValueKind == JsonValueKind.String)
                {
                    pairingCode = code.GetString();
                }
            }
            catch (Exception ex) when (ex is TimeoutException or JsonException or InvalidOperationException)
            {
                // The browser can still open the conversation without a pairing code.
            }
        }
        if (server != model.ActiveServer) return;

        try
        {
            var handoff = WebHandoffRoutes.BuildUrl(server.BaseUrl, new WebPageTarget(WebPageKind.Home), pairingCode);
            if (!WebHandoffRoutes.IsSafeExternalUrl(handoff.AbsoluteUri)) return;
            var target = new UriBuilder(handoff) { Path = $"/c/{Uri.EscapeDataString(sessionId)}" };
            Process.Start(new ProcessStartInfo(target.Uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        }
        catch (Exception ex) when (ex is Win32Exception or UriFormatException or ArgumentException)
        {
            model.Workbench.LastErrorBanner = "无法打开浏览器。";
        }
    }

    private Button MakeRow(string title, string? status = null, string? glyph = null)
    {
        var label = new TextBlock { Text = title, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        var content = new Grid { ColumnSpacing = Space.Xs };
        content.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        content.Children.Add(label);
        if (status is not null)
        {
            content.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var dot = new TextBlock
            {
                Text = status,
                FontSize = TypeSize.Xxs,
                Foreground = ThemeManager.Brush(status == "○" ? "RiffetWarningBrush" : "RiffetSuccessBrush"),
                VerticalAlignment = VerticalAlignment.Center,
            };
            Grid.SetColumn(dot, 1);
            content.Children.Add(dot);
        }
        if (glyph is not null)
        {
            var icon = new FontIcon { Glyph = glyph, FontSize = TypeSize.Xs };
            content.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            Grid.SetColumn(icon, content.ColumnDefinitions.Count - 1);
            content.Children.Add(icon);
        }
        return new Button
        {
            Content = content,
            Style = (Style)Resources["SidebarRowStyle"],
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            MinHeight = InterfaceStyles.Riffet.SidebarRow,
            Padding = new Thickness(Space.Sm, 0, Space.Sm, 0),
        };
    }

    private void AddWebLink(string title, WebPageKind kind)
    {
        var link = MakeRow(title, glyph: "\uE8A7");
        link.Click += async (_, _) =>
        {
            if (_model is { ActiveServer: not null } model)
                await model.WebHandoff.OpenAsync(new WebPageTarget(kind));
        };
        WebLinks.Children.Add(link);
    }

    private static string SessionTitle(SessionSummaryDto session) =>
        string.IsNullOrWhiteSpace(session.Title) ? "未命名会话" : session.Title;

    private static DateTimeOffset ParseTime(string value) =>
        DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var time)
            ? time
            : DateTimeOffset.MinValue;

    private static int TimeBucket(SessionSummaryDto session, DateTimeOffset updated, DateTime today)
    {
        if (session.Status is "starting" or "running" or "waiting" or "cancelling") return 0;
        var days = (today - updated.LocalDateTime.Date).Days;
        return days switch { <= 0 => 1, 1 => 2, < 7 => 3, < 30 => 4, _ => 5 };
    }

    private void OnNewSession(object sender, RoutedEventArgs e) => _model?.Workbench.OpenNewSessionHome();

    private async void OnCreateMember(object sender, RoutedEventArgs e)
    {
        if (_model is { ActiveServer: not null } model)
            await model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.CreateMember));
    }

    private void OnOpenSettings(object sender, RoutedEventArgs e) => RiffetApplication.Router.OpenSettings();

    private void OnFilterChanged(object sender, TextChangedEventArgs e)
    {
        if (!_updatingFilter && _model is { } model) model.Workbench.SidebarSearchQuery = Filter.Text;
    }

    private void OnSortModeClick(object sender, RoutedEventArgs e)
    {
        var mode = SortMode.IsChecked == true ? SessionListSortMode.ProjectGrouped : SessionListSortMode.TimeBucketed;
        _model?.UpdatePreferences(prefs => prefs with { SessionSortMode = mode });
        RebuildSessions();
    }

    private void OnServerMenuOpening(object? sender, object e)
    {
        ServerMenu.Items.Clear();
        if (_model is not { } model) return;
        foreach (var server in model.Servers)
        {
            var item = new RadioMenuFlyoutItem { Text = server.Name, GroupName = "servers", IsChecked = server.Id == model.ActiveServer?.Id };
            item.Click += (_, _) =>
            {
                if (server.Id == model.ActiveServer?.Id) return;
                model.ConnectToServer(server);
                model.Workbench.OpenNewSessionHome();
            };
            ServerMenu.Items.Add(item);
        }
        if (ServerMenu.Items.Count > 0) ServerMenu.Items.Add(new MenuFlyoutSeparator());
        var pair = new MenuFlyoutItem { Text = "连接服务器…" };
        pair.Click += async (_, _) => await ServerConnectionView.ShowPairingAsync(model, XamlRoot);
        ServerMenu.Items.Add(pair);
    }
}
