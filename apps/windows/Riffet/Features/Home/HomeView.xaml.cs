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
using Riffet.Features.Composer;
using Riffet.Theme.Generated;

namespace Riffet.Features.Home;

public sealed partial class HomeView : UserControl
{
    private AppModel? _model;
    private string? _serverId;
    private string? _projectId;
    private string? _openingPath;
    private bool _sending;
    private sealed record Submission(string ServerUrl, string? ProjectId, string Prompt, Guid Id);
    private Submission? _submission;
    internal Func<ProjectSummaryDto, Task>? OpenShell { get; set; }
    private CancellationTokenSource? _wslProbe;
    private bool _localWslReady;
    private sealed record DirectoryListing(string Path, string? Parent, DirectoryEntry[]? Entries);
    private sealed record DirectoryEntry(string Name);
    private sealed record OpenedProject(string Id);

    public Thickness ColumnPadding => new(Space.Xl, Space.Xxl * 3, Space.Xl, Space.Xxl);
    public Thickness ComposerPadding => new(Space.Sm);
    public CornerRadius ComposerRadius => new(InterfaceStyles.Riffet.FloatingRadius);
    public double MarkSize => InterfaceStyles.Riffet.Header + Space.Sm;
    public double PromptLimit => Space.Xxl * 7;
    public double SetupWidth => InterfaceStyles.Riffet.RightPanel + Space.Xxl * 2;
    public double ServerWidth => InterfaceStyles.Riffet.SidebarWidth / 2;

    public HomeView()
    {
        InitializeComponent();
        _ = new ComposerInput(Prompt, Send);
        foreach (var button in new[] { ShellButton, DirectoryButton })
        {
            button.BorderBrush = ThemeManager.Brush("RiffetLineBrush");
            button.BorderThickness = new Thickness(1);
            button.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.CardRadius);
        }
        Loaded += (_, _) =>
        {
            ElevationHelper.Apply(ComposerCard);
            Subscribe();
        };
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
        _serverId = model.ActiveServer?.Id;
        if (IsLoaded) Subscribe();
        else RefreshLayout();
        RefreshProjects();
    }

    public void AttachDesktopContext(DesktopContextCapture? capture)
    {
        SetDesktopContext(capture);
        DispatcherQueue.TryEnqueue(() =>
        {
            if (Composer.Visibility == Visibility.Visible) Prompt.Focus(FocusState.Programmatic);
        });
    }

    public void ToggleDictation()
    {
        if (Composer.Visibility != Visibility.Visible) return;

        // VoiceDictationService records WAV audio. WinHost does not expose transcription.
        ShowNotice("此版本暂时无法使用语音听写。");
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
            var nextId = _model?.ActiveServer?.Id;
            if (_serverId != nextId)
            {
                _serverId = nextId;
                _submission = null;
                Prompt.Text = "";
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

    private void RefreshProjects()
    {
        if (_model is not { } model) return;
        if (model.Workbench.CurrentServer != model.ActiveServer)
        {
            _projectId = _openingPath = null;
            ProjectName.Text = "";
            ShellButton.IsEnabled = ProjectButton.IsEnabled = false;
            return;
        }
        var projects = model.Workbench.Projects;
        var selected = projects.FirstOrDefault(p => p.Id == _projectId && !p.Archived);
        // openDirectory may finish before the project appears in the lists feed.
        if (selected is not null) _openingPath = null;
        if (_openingPath is null)
        {
            selected ??= projects.FirstOrDefault(p => !p.Archived);
            _projectId = selected?.Id;
        }
        ProjectName.Text = selected?.Name ?? _openingPath ?? "无项目";
        ToolTipService.SetToolTip(ProjectButton, selected?.Path ?? ProjectName.Text);
        ProjectButton.IsEnabled = projects.Any(p => !p.Archived);
        ShellButton.IsEnabled = selected is not null && OpenShell is not null;
    }

    private void OnProjectMenuOpening(object? sender, object e)
    {
        ProjectMenu.Items.Clear();
        if (_model is not { ActiveServer: { } server } model) return;
        foreach (var project in model.Workbench.Projects.Where(p => !p.Archived))
        {
            var item = new RadioMenuFlyoutItem { Text = project.Name, IsChecked = project.Id == _projectId };
            ToolTipService.SetToolTip(item, project.Path);
            item.Click += (_, _) =>
            {
                if (model.ActiveServer != server) return;
                _openingPath = null;
                _projectId = project.Id;
                RefreshProjects();
            };
            ProjectMenu.Items.Add(item);
        }
    }

    private async void OnOpenTerminal(object sender, RoutedEventArgs e)
    {
        var project = _model?.Workbench.Projects.FirstOrDefault(p => p.Id == _projectId && !p.Archived);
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

    private void OnRemoveContext(object sender, RoutedEventArgs e) => AttachDesktopContext(null);

    private void OnDictationClick(object sender, RoutedEventArgs e) => ToggleDictation();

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

        bool IsCurrentServer() => _model == model && model.ActiveServer == server && model.Workbench.IsConnected;

        async Task BrowseAsync(string? path)
        {
            folders.IsEnabled = up.IsEnabled = dialog.IsPrimaryButtonEnabled = false;
            notice.Visibility = Visibility.Collapsed;
            try
            {
                if (!IsCurrentServer()) return;
                var result = await Task.Run(() => model.Host.BrowseDirectory(path).ReadData<DirectoryListing>());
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
            var project = await Task.Run(() => model.Host.OpenDirectory(directory).ReadData<OpenedProject>());
            if (!IsCurrentServer()) return;
            _projectId = project.Id;
            _openingPath = directory;
            RefreshProjects();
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

    private void OnPromptChanged(object sender, TextChangedEventArgs e)
    {
        if (SendButton is not null) SendButton.IsEnabled = !_sending && !string.IsNullOrWhiteSpace(Prompt.Text);
    }

    private void OnSendClick(object sender, RoutedEventArgs e) => Send();

    private async void Send()
    {
        if (Visibility != Visibility.Visible || Composer.Visibility != Visibility.Visible
            || _model is not { ActiveServer: { } server } model || !model.Workbench.IsConnected
            || string.IsNullOrWhiteSpace(Prompt.Text) || !SendButton.IsEnabled) return;
        var prompt = Prompt.Text;
        var projectId = _projectId;
        // If the receipt was lost, retry the same submission instead of starting another turn.
        if (_submission is not { } submission || submission.ServerUrl != server.BaseUrl ||
            submission.ProjectId != projectId || submission.Prompt != prompt)
            _submission = submission = new(server.BaseUrl, projectId, prompt, Guid.NewGuid());
        _sending = true;
        SendButton.IsEnabled = false;
        ComposerNotice.Visibility = Visibility.Collapsed;
        try
        {
            var response = await Task.Run(() => model.Host.CreateSession(server.BaseUrl, projectId, prompt, submission.Id));
            if (_model != model || model.ActiveServer != server || _submission != submission) return;
            var created = response.ReadData<CreatedSessionDto>();
            if (!created.PromptAccepted || string.IsNullOrEmpty(created.SessionId))
            {
                ShowNotice("服务器尚未确认首条消息。");
                return;
            }
            _submission = null;
            if (Prompt.Text == prompt && _projectId == projectId)
            {
                Prompt.Text = "";
                SetDesktopContext(null);
                if (model.Workbench.SelectedSessionId is null && Visibility == Visibility.Visible)
                    model.Workbench.SelectSession(created.SessionId);
            }
        }
        catch (Exception ex)
        {
            if (_model == model && model.ActiveServer == server && _submission == submission) ShowNotice(ex.Message);
        }
        finally
        {
            _sending = false;
            SendButton.IsEnabled = !string.IsNullOrWhiteSpace(Prompt.Text);
        }
    }

    private void ShowNotice(string message)
    {
        ComposerNotice.Message = message;
        ComposerNotice.Visibility = Visibility.Visible;
    }
}
