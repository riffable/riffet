using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Controls;
using Riffet.Core.Bridge;
using Riffet.Core.Server;
using Riffet.Features.QuickPrompt;
using Riffet.Theme.Generated;

namespace Riffet.Features.Home;

public sealed partial class HomeView : UserControl
{
    private AppModel? _model;
    private (string? Id, string? Url) _server;
    private string? _projectId;
    private bool _projectless;
    private string? _openingPath;
    internal Func<ProjectSummaryDto, Task>? OpenShell { get; set; }
    private CancellationTokenSource? _wslProbe;
    private bool _localWslReady;
    private sealed record DirectoryListing(string Path, string? Parent, DirectoryEntry[]? Entries);
    private sealed record DirectoryEntry(string Name);
    private sealed record OpenedProject(string Id);

    public Thickness ColumnPadding => new(Space.Xl, Space.Xxl * 3, Space.Xl, Space.Xxl);
    public double MarkSize => InterfaceStyles.Riffet.Header + Space.Sm;
    public double SetupWidth => InterfaceStyles.Riffet.RightPanel + Space.Xxl * 2;
    public double ServerWidth => InterfaceStyles.Riffet.SidebarWidth / 2;

    public HomeView()
    {
        InitializeComponent();
        HomeInput.MessageSent += () => SetDesktopContext(null);
        foreach (var button in new[] { ShellButton, DirectoryButton })
        {
            button.BorderBrush = ThemeManager.Brush("RiffetLineBrush");
            button.BorderThickness = new Thickness(1);
            button.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.CardRadius);
        }
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) =>
        {
            Unsubscribe();
            SetDesktopContext(null);
        };
    }

    public void Bind(AppModel model)
    {
        Unsubscribe();
        _model = model;
        ServerConnection.Bind(model);
        HomeInput.Bind(model);
        _server = (model.ActiveServer?.Id, model.ActiveServer?.BaseUrl);
        if (IsLoaded) Subscribe();
        else RefreshLayout();
        RefreshProjects();
    }

    public void AttachDesktopContext(DesktopContextCapture? capture)
    {
        SetDesktopContext(capture);
        DispatcherQueue.TryEnqueue(() =>
        {
            if (Composer.Visibility == Visibility.Visible) HomeInput.FocusPrompt();
        });
    }

    public void ToggleDictation()
    {
        if (Composer.Visibility != Visibility.Visible) return;

        HomeInput.ToggleDictation();
    }

    private void Subscribe()
    {
        if (_model is null) return;
        _model.PropertyChanged += OnModelChanged;
        _model.Workbench.PropertyChanged += OnWorkbenchChanged;
        RefreshProjects();
        _ = RefreshWslAsync();
    }

    private void Unsubscribe()
    {
        _wslProbe?.Cancel();
        _wslProbe = null;
        if (_model is null) return;
        _model.PropertyChanged -= OnModelChanged;
        _model.Workbench.PropertyChanged -= OnWorkbenchChanged;
    }

    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.ActiveServer))
        {
            var next = (_model?.ActiveServer?.Id, _model?.ActiveServer?.BaseUrl);
            if (_server != next)
            {
                _server = next;
                _projectless = false;
                HomeInput.SetHomeProject(null, null);
                SetDesktopContext(null);
                _projectId = _openingPath = null;
                RefreshProjects();
            }
            ComposerNotice.Visibility = Visibility.Collapsed;
            _ = RefreshWslAsync();
        }
        else if (e.PropertyName == nameof(AppModel.Preferences))
        {
            RefreshLayout();
        }
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        switch (e.PropertyName)
        {
            case nameof(WorkbenchState.CurrentServer):
            case nameof(WorkbenchState.SelectedSession):
                // SelectedSession is raised after both observable lists have been replaced.
                RefreshProjects();
                break;
            case nameof(WorkbenchState.IsConnected):
                RefreshLayout();
                break;
        }
    }

    private async Task RefreshWslAsync()
    {
        _wslProbe?.Cancel();
        _wslProbe = null;
        _localWslReady = false;
        RefreshLayout();
        if (_model is not { ActiveServer: { IsWslLocal: true } server } model) return;

        using var probe = new CancellationTokenSource();
        _wslProbe = probe;
        try
        {
            var result = await model.WslHost.ProbeAsync(server.WslDistro, probe.Token);
            if (_wslProbe == probe && result.Daemon?.BaseUrl == server.BaseUrl &&
                result.Presence == WslServerPresence.RunningAdopted)
            {
                _localWslReady = true;
                RefreshLayout();
            }
        }
        catch (OperationCanceledException) when (probe.IsCancellationRequested) { }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            // Keep the setup card available if WSL is temporarily inaccessible.
        }
        finally
        {
            if (_wslProbe == probe) _wslProbe = null;
        }
    }

    private void RefreshLayout()
    {
        if (_model is not { } model) return;
        ReadingColumn.MaxWidth = model.Preferences.ReadingColumnWidth;
        var connected = model.ActiveServer is { } server && server == model.Workbench.CurrentServer &&
            (!server.IsWslLocal || _localWslReady) &&
            model.Workbench.IsConnected;
        Heading.Text = connected ? "要做点什么？" : "连接服务器";
        ServerName.Text = model.ActiveServer?.Name ?? "";
        ToolTipService.SetToolTip(ServerName, ServerName.Text);
        Composer.Visibility = connected ? Visibility.Visible : Visibility.Collapsed;
        SetupCard.Visibility = connected ? Visibility.Collapsed : Visibility.Visible;
    }

    private void RefreshProjects(bool userSelected = false)
    {
        if (_model is not { } model) return;
        if (model.Workbench.CurrentServer != model.ActiveServer)
        {
            _projectId = _openingPath = null;
            ProjectName.Text = "";
            ShellButton.IsEnabled = ProjectButton.IsEnabled = false;
            return;
        }
        var projects = model.Workbench.Projects.Where(IsTaskProject).ToArray();
        var selected = projects.FirstOrDefault(p => p.Id == _projectId);
        // openDirectory may finish before the project appears in the lists feed.
        if (selected is not null) _openingPath = null;
        // A catalog refresh can remove a peer's project or deliver the first list after the
        // user has already started a projectless draft. Keep the exact target in both cases.
        var hasDraft = HomeInput.HasUnsentDraft || HomeInput.HasHomeSelection || ContextChip.Visibility == Visibility.Visible;
        if (selected is null && _openingPath is null && !_projectless && !hasDraft && !userSelected)
        {
            selected = projects.FirstOrDefault();
            _projectId = selected?.Id;
        }
        var available = selected is not null || _projectId is null;
        ProjectName.Text = selected?.Name ?? _openingPath ?? (available ? "无项目" : ProjectName.Text);
        ToolTipService.SetToolTip(ProjectButton, selected?.Path ?? ProjectName.Text);
        ProjectButton.IsEnabled = projects.Length > 0 || !available;
        ShellButton.IsEnabled = selected is not null && OpenShell is not null;
        HomeInput.SetHomeProject(model.ActiveServer?.BaseUrl, _projectId, available, userSelected);
    }

    private static bool IsTaskProject(ProjectSummaryDto project) => !project.Archived && !project.SystemProject;

    private void OnProjectMenuOpening(object? sender, object e)
    {
        ProjectMenu.Items.Clear();
        if (_model is not { ActiveServer: { } server } model) return;
        void AddProject(ProjectSummaryDto? project)
        {
            var item = new RadioMenuFlyoutItem { Text = project?.Name ?? "无项目", IsChecked = project?.Id == _projectId };
            if (project is not null) ToolTipService.SetToolTip(item, project.Path);
            item.Click += (_, _) =>
            {
                if (model.ActiveServer != server || model.Workbench.CurrentServer != server) return;
                if (project is not null && !model.Workbench.Projects.Any(p => IsTaskProject(p) && p.Id == project.Id)) return;
                if (_projectId != project?.Id) SetDesktopContext(null);
                _openingPath = null;
                _projectless = project is null;
                _projectId = project?.Id;
                RefreshProjects(userSelected: true);
            };
            ProjectMenu.Items.Add(item);
        }
        AddProject(null);
        foreach (var project in model.Workbench.Projects.Where(IsTaskProject)) AddProject(project);
    }

    private async void OnOpenTerminal(object sender, RoutedEventArgs e)
    {
        var project = _model?.Workbench.Projects.FirstOrDefault(p => p.Id == _projectId && IsTaskProject(p));
        if (project is not null && OpenShell is { } open) await open(project);
    }

    private void SetDesktopContext(DesktopContextCapture? capture)
    {
        ContextChip.Visibility = capture is null ? Visibility.Collapsed : Visibility.Visible;
        ContextTitle.Text = capture switch
        {
            null => string.Empty,
            { WindowTitle.Length: 0 } app => app.ProcessName,
            var app => $"{app.ProcessName} · {app.WindowTitle}",
        };
        ToolTipService.SetToolTip(ContextChip, ContextTitle.Text);
    }

    // The captured title stays local until the user inserts it into the editable prompt.
    private void InsertContext(object sender, RoutedEventArgs e)
    {
        HomeInput.InsertWindowTitle(ContextTitle.Text);
        SetDesktopContext(null);
    }

    private void OnRemoveContext(object sender, RoutedEventArgs e) => AttachDesktopContext(null);

    private async void OnOpenDirectory(object sender, RoutedEventArgs e)
    {
        if (_model is not { ActiveServer: { } server } model || !model.Workbench.IsConnected
            || !DirectoryButton.IsEnabled) return;
        DirectoryButton.IsEnabled = false;
        ComposerNotice.Visibility = Visibility.Collapsed;
        var pathLabel = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
        RiffetFont.Code().ApplyTo(pathLabel);
        var resources = Application.Current.Resources;
        var folders = new ListView
        {
            MaxHeight = InterfaceStyles.Riffet.RightPanel,
            ItemContainerStyle = (Style)resources["RiffetListItemStyle"],
            SelectionMode = ListViewSelectionMode.None,
            IsItemClickEnabled = true,
            IsEnabled = false,
            FontSize = InterfaceStyles.Riffet.SidebarTextSize,
            Foreground = ThemeManager.Brush("RiffetFgBrush"),
        };
        AutomationProperties.SetName(folders, "子目录");
        var up = new Button
        {
            Content = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Spacing = Space.Sm,
                Children = { new RiffetIcon { NameKey = "ArrowUp" }, new TextBlock { Text = "上一级" } },
            },
            Style = (Style)resources["RiffetChipButtonStyle"],
            IsEnabled = false,
        };
        AutomationProperties.SetName(up, "上一级");
        var notice = new NoticeBar { Tone = NoticeTone.Danger, IsDismissible = true, Visibility = Visibility.Collapsed };
        var body = new StackPanel { Spacing = Space.Sm, Children = { pathLabel, up, folders, notice } };
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot,
            Title = "打开目录",
            Content = body,
            PrimaryButtonText = "打开",
            CloseButtonText = "取消",
            IsPrimaryButtonEnabled = false,
        };
        DirectoryListing? current = null;
        var closed = false;
        dialog.Closed += (_, _) => closed = true;

        bool IsCurrentServer() => _model == model && ReferenceEquals(model.ActiveServer, server) &&
            model.Workbench.CurrentServer == server && model.Workbench.IsConnected;

        async Task BrowseAsync(string? path)
        {
            folders.IsEnabled = up.IsEnabled = dialog.IsPrimaryButtonEnabled = false;
            notice.Visibility = Visibility.Collapsed;
            try
            {
                if (!IsCurrentServer()) return;
                var result = await Task.Run(() => model.Host.BrowseDirectory(server.BaseUrl, path).ReadData<DirectoryListing>());
                if (closed || !IsCurrentServer()) return;
                current = result;
                pathLabel.Text = result.Path;
                folders.ItemsSource = result.Entries?.Select(entry => entry.Name).ToArray() ?? [];
            }
            catch (Exception ex)
            {
                if (!closed && IsCurrentServer())
                {
                    notice.Message = ex.Message;
                    notice.Visibility = Visibility.Visible;
                }
            }
            finally
            {
                if (!closed && IsCurrentServer())
                {
                    dialog.IsPrimaryButtonEnabled = current is not null;
                    folders.IsEnabled = current?.Entries is { Length: > 0 };
                    up.IsEnabled = current?.Parent is not null;
                    if (folders.IsEnabled) folders.Focus(FocusState.Programmatic);
                    else if (up.IsEnabled) up.Focus(FocusState.Programmatic);
                }
            }
        }

        dialog.Opened += async (_, _) => await BrowseAsync(null);
        up.Click += async (_, _) => await BrowseAsync(current?.Parent);
        // Moving the keyboard focus must not descend into every highlighted folder.
        folders.ItemClick += async (_, args) =>
        {
            if (folders.IsEnabled && current is { } parent && args.ClickedItem is string name)
                await BrowseAsync(parent.Path.TrimEnd('/') + "/" + name);
        };
        try
        {
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || current is null || !IsCurrentServer()) return;
            var directory = current.Path;
            var previousProject = _projectId;
            var project = await Task.Run(() => model.Host.OpenDirectory(server.BaseUrl, directory).ReadData<OpenedProject>());
            if (!IsCurrentServer() || _projectId != previousProject || model.Workbench.SelectedSessionId is not null) return;
            if (_projectId != project.Id) SetDesktopContext(null);
            _projectless = false;
            _projectId = project.Id;
            _openingPath = directory;
            RefreshProjects(userSelected: true);
        }
        catch (Exception ex)
        {
            if (IsCurrentServer()) ShowNotice(ex.Message);
        }
        finally
        {
            DirectoryButton.IsEnabled = true;
        }
    }

    private void ShowNotice(string message)
    {
        ComposerNotice.Message = message;
        ComposerNotice.Visibility = Visibility.Visible;
    }
}
