using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Core.Server;
using Riffet.Features.QuickPrompt;
using Riffet.Theme.Generated;

namespace Riffet.Features.Home;

public sealed partial class HomeView : UserControl
{
    private AppModel? _model;
    private string? _serverId;
    private string? _openedProjectId;
    private CancellationTokenSource? _wslProbe;
    private bool _localWslReady;
    private sealed record DirectoryListing(string Path, string? Parent, DirectoryEntry[] Entries);
    private sealed record DirectoryEntry(string Name);
    private sealed record OpenedProject(string Id);

    private static Thickness ColumnPadding => new(Space.Xxl);
    private static Thickness CardPadding => new(Space.Xl);
    private static CornerRadius CardRadius => new(InterfaceStyles.Riffet.CardRadius);
    private static double PromptHeight => Space.Xxl * 3;

    public HomeView()
    {
        InitializeComponent();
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
        DictationButton.IsChecked = false;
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
                _openedProjectId = null;
                Projects.SelectedIndex = -1;
                Projects.ItemsSource = null;
            }
            ComposerNotice.IsOpen = false;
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
            case nameof(WorkbenchState.SelectedSession):
                // WorkbenchState raises this after replacing both observable lists.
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
        var connected = model.ActiveServer is { } server && (!server.IsWslLocal || _localWslReady) &&
            model.Workbench.IsConnected;
        Composer.Visibility = connected ? Visibility.Visible : Visibility.Collapsed;
        SetupCard.Visibility = connected ? Visibility.Collapsed : Visibility.Visible;
    }

    private void RefreshProjects()
    {
        if (_model is not { } model) return;
        var selected = _openedProjectId ?? Projects.SelectedValue as string;
        Projects.ItemsSource = model.ActiveServer is null
            ? null
            : model.Workbench.Projects.Where(project => !project.Archived).ToArray();
        Projects.SelectedValue = selected;
        if (Projects.SelectedIndex >= 0) _openedProjectId = null;
        if (Projects.SelectedIndex == -1 && Projects.Items.Count > 0) Projects.SelectedIndex = 0;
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
        ComposerNotice.IsOpen = false;
        var pathLabel = new TextBlock { TextWrapping = TextWrapping.Wrap };
        var folders = new ComboBox { PlaceholderText = "选择子目录", HorizontalAlignment = HorizontalAlignment.Stretch };
        var up = new Button { Content = "上一级", IsEnabled = false };
        var notice = new InfoBar { Severity = InfoBarSeverity.Error };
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
            notice.IsOpen = false;
            try
            {
                if (!IsCurrentServer()) return;
                var result = await Task.Run(() => model.Host.BrowseDirectory(path).ReadData<DirectoryListing>());
                if (closed || !IsCurrentServer()) return;
                current = result;
                pathLabel.Text = result.Path;
                folders.ItemsSource = result.Entries.Select(entry => entry.Name).ToArray();
            }
            catch (Exception ex)
            {
                if (!closed && IsCurrentServer())
                {
                    notice.Message = ex.Message;
                    notice.IsOpen = true;
                }
            }
            finally
            {
                if (!closed && IsCurrentServer())
                {
                    folders.SelectedIndex = -1;
                    folders.IsEnabled = dialog.IsPrimaryButtonEnabled = current is not null;
                    up.IsEnabled = current?.Parent is not null;
                }
            }
        }

        dialog.Opened += async (_, _) => await BrowseAsync(null);
        up.Click += async (_, _) => await BrowseAsync(current?.Parent);
        folders.SelectionChanged += async (_, _) =>
        {
            if (folders.IsEnabled && current is { } parent && folders.SelectedItem is string name)
                await BrowseAsync(parent.Path.TrimEnd('/') + "/" + name);
        };
        try
        {
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || current is null || !IsCurrentServer()) return;
            var directory = current.Path;
            var project = await Task.Run(() => model.Host.OpenDirectory(directory).ReadData<OpenedProject>());
            if (!IsCurrentServer()) return;
            _openedProjectId = project.Id;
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

    private async void OnSendClick(object sender, RoutedEventArgs e)
    {
        if (_model is not { ActiveServer: { } server } model || !model.Workbench.IsConnected
            || string.IsNullOrWhiteSpace(Prompt.Text) || !SendButton.IsEnabled) return;
        var prompt = Prompt.Text;
        var projectId = Projects.SelectedValue as string;
        SendButton.IsEnabled = false;
        ComposerNotice.IsOpen = false;
        try
        {
            var response = await Task.Run(() => model.Host.CreateSession(projectId, prompt));
            if (_model != model || model.ActiveServer != server) return;
            response.EnsureSuccess();
            if (Prompt.Text == prompt)
            {
                Prompt.Text = "";
                SetDesktopContext(null);
            }
        }
        catch (Exception ex)
        {
            if (_model == model && model.ActiveServer == server) ShowNotice(ex.Message);
        }
        finally
        {
            SendButton.IsEnabled = true;
        }
    }

    private void ShowNotice(string message)
    {
        ComposerNotice.Message = message;
        ComposerNotice.IsOpen = true;
    }
}
