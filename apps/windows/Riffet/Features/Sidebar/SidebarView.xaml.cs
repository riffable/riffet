using System.Collections.Specialized;
using System.ComponentModel;
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Riffet.Features.Conversation;
using Windows.System;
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
    private readonly Button _newSession;
    private readonly Button _more;
    private readonly Button _inbox;
    private readonly TextBlock _inboxCount = Metadata("");
    private AppModel? _model;
    private bool _updatingFilter;
    private bool _refreshQueued;
    private bool _editingSession;
    private string? _serverId;

    public Thickness HeadingPadding => new(Space.Sm, Space.Sm, 0, 0);
    public Thickness SidebarPadding => new(Space.Sm, InterfaceStyles.Riffet.Header + Space.Sm, Space.Sm, Space.Sm);

    public SidebarView()
    {
        InitializeComponent();
        var shortcut = Shortcuts.All.First(shortcut => shortcut.Id == "newSession").DisplayHint;
        ServerButton.Flyout = CreateServerPicker(Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode.Top);
        _newSession = MakeRow("新会话", new RiffetIcon { NameKey = "SquarePen" }, Metadata(shortcut));
        _newSession.Click += OnNewSession;
        _inbox = MakeRow("收件箱", new RiffetIcon { NameKey = "Inbox" }, _inboxCount);
        _inbox.Click += ShowInbox;
        _more = MakeRow("更多", new RiffetIcon { NameKey = "Ellipsis" });
        _more.Flyout = new MenuFlyout();
        Navigation.Children.Add(_newSession);
        Navigation.Children.Add(_inbox);
        Navigation.Children.Add(_more);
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
            RebuildSessions();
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
            case nameof(WorkbenchState.SelectedSessionId):
                RefreshSelection();
                break;
            case nameof(WorkbenchState.InboxCount):
            case nameof(WorkbenchState.IsConnected):
                RefreshServer();
                break;
            case nameof(WorkbenchState.LastErrorBanner):
                var error = _model?.Workbench.LastErrorBanner;
                SessionActionError.Message = error ?? "";
                SessionActionError.Visibility = error is null ? Visibility.Collapsed : Visibility.Visible;
                break;
            case nameof(WorkbenchState.SidebarSearchQuery):
                RefreshFilter();
                RebuildSessions();
                break;
        }
    }

    private void RefreshFilter()
    {
        if (_model is null) return;
        if (Filter.Text != _model.Workbench.SidebarSearchQuery)
        {
            _updatingFilter = true;
            Filter.Text = _model.Workbench.SidebarSearchQuery;
            _updatingFilter = false;
        }
        FilterLabel.Text = Filter.Text.Trim();
        FilterChip.Visibility = Filter.Visibility == Visibility.Collapsed && FilterLabel.Text.Length > 0
            ? Visibility.Visible : Visibility.Collapsed;
    }

    private void RefreshServer()
    {
        var name = _model?.ActiveServer?.Name;
        var connected = _model?.Workbench.ConnectionState is "connected" or "live" or "idle";
        ServerLabel.Text = name is null ? "连接服务器…" : connected ? name : $"{name} · 离线";
        ToolTipService.SetToolTip(ServerButton, ServerLabel.Text);
        ConnectionDot.Fill = ThemeManager.Brush(connected ? "RiffetSuccessBrush" : "RiffetFg4Brush");
        var count = _model?.Workbench.InboxCount ?? 0;
        _inboxCount.Text = connected && count > 0 ? count.ToString() : "";
        _inbox.Visibility = _more.Visibility = TeamHeader.Visibility = ListHeader.Visibility =
            name is null ? Visibility.Collapsed : Visibility.Visible;
        if (name is null) Filter.Visibility = FilterChip.Visibility = Visibility.Collapsed;
        else RefreshFilter();
    }

    private void RebuildSessions()
    {
        if (_model is not { } model) return;
        SessionGroups.Children.Clear();
        var grouped = model.Preferences.SessionSortMode == SessionListSortMode.ProjectGrouped;
        ListTitle.Text = grouped ? "项目" : "会话";
        var mode = grouped ? "按时间排列" : "按项目分组";
        ToolTipService.SetToolTip(SortMode, mode);
        AutomationProperties.SetName(SortMode, mode);
        Highlight(_newSession, model.Workbench.SelectedSessionId is null);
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
                var name = projectNames.GetValueOrDefault(key, "无项目");
                var folder = new RiffetIcon();
                var header = MakeRow(name, folder);
                var rows = SessionRows(model, group);
                void Expand(bool open)
                {
                    folder.NameKey = open ? "FolderOpen" : "Folder";
                    rows.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
                    AutomationProperties.SetName(header, $"{name}，{(open ? "已展开" : "已折叠")}");
                }
                Expand(filter.Length > 0 || !_collapsedProjects.Contains(key));
                header.Click += (_, _) =>
                {
                    var open = rows.Visibility != Visibility.Visible;
                    Expand(open);
                    if (filter.Length > 0) return;
                    if (open) _collapsedProjects.Remove(key);
                    else _collapsedProjects.Add(key);
                };
                SessionGroups.Children.Add(header);
                SessionGroups.Children.Add(rows);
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
                    Margin = HeadingPadding,
                    Foreground = ThemeManager.Brush("RiffetFg3Brush"),
                });
                SessionGroups.Children.Add(SessionRows(model, group));
            }
        }

        if (filter.Length > 0 && sessions.Length == 0)
        {
            SessionGroups.Children.Add(new TextBlock { Text = "没有匹配的会话", FontSize = TypeSize.Xs });
        }
    }

    private StackPanel SessionRows(AppModel model, IEnumerable<(SessionSummaryDto Session, DateTimeOffset Updated)> sessions)
    {
        var rows = new StackPanel();
        if (model.ActiveServer is not { } server) return rows;
        foreach (var (session, updated) in sessions)
        {
            var (status, indicator) = session.Status switch
            {
                "waiting" => ("等待处理", "○"),
                "starting" or "running" or "cancelling" => ("进行中", "●"),
                _ => ((string?)null, (string?)null),
            };
            var title = SessionTitle(session);
            var mark = indicator is null ? null : Metadata(indicator);
            if (mark is not null)
                mark.Foreground = ThemeManager.Brush(session.Status == "waiting" ? "RiffetWarningBrush" : "RiffetFg3Brush");
            var row = MakeRow(title, mark, session.Pinned ? new RiffetIcon { NameKey = "Pin" }
                : Metadata(RelativeTime(updated)));
            row.Tag = session.Id;
            Highlight(row, session.Id == model.Workbench.SelectedSessionId);
            AutomationProperties.SetName(row, string.Join("，", new[] { title, status, session.Pinned ? "已置顶" : null }
                .OfType<string>()));
            ToolTipService.SetToolTip(row, AutomationProperties.GetName(row));
            row.Click += (_, _) =>
            {
                if (server == model.ActiveServer) model.Workbench.SelectSession(session.Id);
            };

            var menu = new MenuFlyout();
            AddAction(session.Pinned ? "取消置顶" : "置顶", _ =>
                model.Host.UpdateSession(server.BaseUrl, session.Id, pinned: !session.Pinned));
            AddAction("归档", _ => model.Host.UpdateSession(server.BaseUrl, session.Id, archived: true));
            AddAction("重命名", name => model.Host.UpdateSession(server.BaseUrl, session.Id, title: name), rename: true);
            var window = new MenuFlyoutItem { Text = "在新窗口中打开" };
            window.Click += (_, _) =>
            {
                if (server == model.ActiveServer) model.Workbench.OpenWindow?.Invoke(session.Id);
            };
            menu.Items.Add(window);
            var openWeb = new MenuFlyoutItem { Text = "在 Web 中打开" };
            openWeb.Click += (_, _) =>
            {
                if (server == model.ActiveServer) OpenWeb("/c/" + Uri.EscapeDataString(session.Id));
            };
            menu.Items.Add(openWeb);
            AddAction("删除", _ => model.Host.DeleteSession(server.BaseUrl, session.Id), deleting: true);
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
                    var nameInput = rename ? new TextBox { Text = title, Style = (Style)Application.Current.Resources["RiffetFieldStyle"] } : null;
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

    private void ShowInbox(object sender, RoutedEventArgs e)
    {
        if (_model is not { ActiveServer: { } server } model) return;
        var workbench = model.Workbench;
        if (workbench.LatestInteractions is not { Requests.Count: > 0 } frame)
        {
            OpenWeb("/inbox");
            return;
        }
        var menu = new MenuFlyout();
        foreach (var group in frame.Requests.GroupBy(request => request.SessionId))
        {
            var session = workbench.Sessions.FirstOrDefault(item => item.Id == group.Key);
            if (session is null) continue;
            var row = new MenuFlyoutItem { Text = SessionTitle(session) };
            row.Click += (_, _) =>
            {
                if (model.ActiveServer == server) workbench.SelectSession(session.Id);
            };
            menu.Items.Add(row);
        }
        if (menu.Items.Count == 0) { OpenWeb("/inbox"); return; }
        menu.Items.Add(new MenuFlyoutSeparator());
        var all = new MenuFlyoutItem { Text = "在 Web 中打开收件箱" };
        all.Click += (_, _) => { if (model.ActiveServer == server) OpenWeb("/inbox"); };
        menu.Items.Add(all);
        menu.ShowAt(_inbox);
    }

    private async void OpenWeb(string path)
    {
        if (_model is not { ActiveServer: { } server } model) return;
        try
        {
            await ConversationView.OpenWebAsync(model, server.BaseUrl, path,
                () => IsLoaded && model == _model && server == model.ActiveServer);
        }
        catch (Exception ex)
        {
            if (model == _model && server == model.ActiveServer) model.Workbench.LastErrorBanner = ex.Message;
        }
    }

    private static TextBlock Metadata(string text) => new()
    {
        Text = text, FontSize = TypeSize.Xs, Foreground = ThemeManager.Brush("RiffetFg3Brush"),
        VerticalAlignment = VerticalAlignment.Center,
    };

    private static string RelativeTime(DateTimeOffset updated)
    {
        if (updated == DateTimeOffset.MinValue) return "";
        var elapsed = DateTimeOffset.Now - updated;
        if (elapsed.TotalMinutes < 1) return "刚刚";
        if (elapsed.TotalHours < 1) return $"{(int)elapsed.TotalMinutes} 分钟";
        var days = (DateTime.Today - updated.LocalDateTime.Date).Days;
        return days switch { 0 => $"{(int)elapsed.TotalHours} 小时", 1 => "昨天", _ => updated.ToLocalTime().ToString("M/d") };
    }

    private static Button MakeRow(string title, FrameworkElement? icon, FrameworkElement? trailing = null)
    {
        var label = new TextBlock { Text = title, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        var content = new Grid { ColumnSpacing = Space.Sm };
        content.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Space.Lg) });
        content.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        content.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        if (icon is not null) content.Children.Add(icon);
        Grid.SetColumn(label, 1);
        content.Children.Add(label);
        if (trailing is not null)
        {
            Grid.SetColumn(trailing, 2);
            content.Children.Add(trailing);
        }
        var row = new Button
        {
            Content = content,
            Style = (Style)Application.Current.Resources["RiffetButtonBaseStyle"],
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            MinHeight = InterfaceStyles.Riffet.SidebarRow,
            Foreground = ThemeManager.Brush("RiffetFg2Brush"),
            FontWeight = Microsoft.UI.Text.FontWeights.Normal,
            Padding = new Thickness(Space.Sm, 0, Space.Sm, 0),
        };
        AutomationProperties.SetName(row, title);
        return row;
    }

    private void RefreshSelection()
    {
        var selected = _model?.Workbench.SelectedSessionId;
        Highlight(_newSession, selected is null);
        foreach (var rows in SessionGroups.Children.OfType<StackPanel>())
            foreach (var row in rows.Children.OfType<Button>())
                Highlight(row, Equals(row.Tag, selected));
    }

    private static void Highlight(Button row, bool selected)
    {
        row.Foreground = ThemeManager.Brush(selected ? "RiffetFgBrush" : "RiffetFg2Brush");
        if (selected) row.Background = ThemeManager.Brush("RiffetBgActiveBrush");
        else row.ClearValue(BackgroundProperty);
    }

    private void AddWebLink(string title, WebPageKind kind)
    {
        var item = new MenuFlyoutItem { Text = title, Icon = new FontIcon { Glyph = IconGlyphs.ExternalLink } };
        item.Click += async (_, _) =>
        {
            if (_model is { ActiveServer: not null } model)
                await model.WebHandoff.OpenAsync(new WebPageTarget(kind));
        };
        ((MenuFlyout)_more.Flyout).Items.Add(item);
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

    private void OnToggleFilter(object sender, RoutedEventArgs e)
    {
        if (Filter.Visibility == Visibility.Visible)
        {
            Filter.Visibility = Visibility.Collapsed;
            ShowFilter.Focus(FocusState.Programmatic);
        }
        else
        {
            Filter.Visibility = Visibility.Visible;
            Filter.Focus(FocusState.Programmatic);
            Filter.SelectAll();
        }
        RefreshFilter();
    }

    private void OnClearFilter(object sender, RoutedEventArgs e)
    {
        Filter.Text = "";
        ShowFilter.Focus(FocusState.Programmatic);
    }

    private void OnFilterKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Escape || e.Handled) return;
        e.Handled = true;
        OnToggleFilter(sender, e);
    }

    private void OnSortModeClick(object sender, RoutedEventArgs e)
    {
        _model?.UpdatePreferences(prefs => prefs with
        {
            SessionSortMode = prefs.SessionSortMode == SessionListSortMode.ProjectGrouped
                ? SessionListSortMode.TimeBucketed : SessionListSortMode.ProjectGrouped,
        });
    }

    internal MenuFlyout CreateServerPicker(Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode placement)
    {
        var menu = new MenuFlyout { Placement = placement };
        menu.Opening += (_, _) => PopulateServers(menu);
        return menu;
    }

    private void PopulateServers(MenuFlyout menu)
    {
        menu.Items.Clear();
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
            menu.Items.Add(item);
        }
        if (menu.Items.Count > 0) menu.Items.Add(new MenuFlyoutSeparator());
        var pair = new MenuFlyoutItem { Text = "连接服务器…" };
        pair.Click += async (_, _) => await ServerConnectionView.ShowPairingAsync(model, XamlRoot);
        menu.Items.Add(pair);
    }
}
