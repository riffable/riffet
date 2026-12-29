using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Riffet.Core.Bridge;
using Riffet.Shell;
using Riffet.Core.State;
using Riffet.Features.Files;
using Riffet.Theme;
using Riffet.Theme.Generated;

namespace Riffet.Features.Changes;

public sealed record DiffLine(string Text, int Kind)
{
    public Brush? Background => Kind switch
    {
        1 => ThemeManager.Brush("RiffetDiffAddBrush"),
        -1 => ThemeManager.Brush("RiffetDiffDelBrush"),
        _ => null,
    };
}

public sealed partial class ChangesPanel : UserControl
{
    private sealed record GitStatus(GitEntry[] Entries);
    private sealed record GitEntry(string Path, string Index, string Worktree, string? OriginalPath);
    private sealed record GitHistoryPage(GitHistoryCommit[] Commits, bool More);
    private sealed record GitHistoryDetail(GitHistoryFile[] Files);
    private sealed record GitHistoryFile(string Path, string? OriginalPath);
    private sealed record GitDiff(string Patch, bool Binary, bool Truncated);

    private AppModel? _model;
    private ProjectLocation? _project;
    private CancellationTokenSource? _read;
    private bool _active;
    private bool _writing;
    private GitHistoryFile[] _commitFiles = [];
    private int _historyOffset;
    private bool _moreHistory;
    private bool _showingHistory;
    private WinHostClient Host => _model!.Host;

    public ChangesPanel()
    {
        InitializeComponent();
        Workspace.Padding = new Thickness(Space.Md);
        RiffetFont.BarTitle().ApplyTo(DiffTitle);
        RiffetFont.Label().ApplyTo(Status);
        Diff.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius);
        Diff.Padding = new Thickness(Space.Sm);
        UpdateActions();
    }

    internal void Bind(AppModel model)
    {
        if (_model is not null) _model.Workbench.PropertyChanged -= WorkbenchChanged;
        _model = model;
        if (_active)
        {
            model.Workbench.PropertyChanged += WorkbenchChanged;
            _ = RefreshAsync();
        }
    }

    internal void SetActive(bool active)
    {
        if (_model is null || _active == active) return;
        _active = active;
        if (active)
        {
            _model.Workbench.PropertyChanged += WorkbenchChanged;
            _ = RefreshAsync();
        }
        else
        {
            _model.Workbench.PropertyChanged -= WorkbenchChanged;
            _read?.Cancel();
        }
    }

    private void WorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if ((e.PropertyName is nameof(WorkbenchState.SelectedSession) or nameof(WorkbenchState.CurrentServer) or nameof(WorkbenchState.ConnectionState))
            && ProjectLocation.From(_model) != _project)
            _ = RefreshAsync();
    }

    private Task RefreshAsync()
    {
        var project = ProjectLocation.From(_model);
        if (_project != project) Message.Text = "";
        _project = project;
        _historyOffset = 0;
        _moreHistory = false;
        ChangesList.ItemsSource = null;
        ClearHistorySelection();
        Diff.ItemsSource = null;
        UpdateActions();
        if (project is null)
        {
            _read?.Cancel();
            ShowStatus(_model?.Workbench.SelectedSession is null
                ? "打开会话以查看项目变更。" : "此服务器的变更可在 Web 中查看。");
            return Task.CompletedTask;
        }

        if (_showingHistory) return LoadHistoryAsync(project, 0);
        var host = Host;
        return ReadAsync(async token =>
        {
            var status = await Task.Run(() => host.GitStatus(project.BaseUrl, project.ProjectId, fresh: true).ReadData<GitStatus>(), token);
            token.ThrowIfCancellationRequested();
            ChangesList.ItemsSource = ToChanges(status).OrderBy(change => change.Group).ToArray();
            ShowStatus(ChangesList.Items.Count == 0 ? "工作区没有变更。" : null);
            UpdateActions();
        });
    }

    private static IEnumerable<GitChange> ToChanges(GitStatus status)
    {
        foreach (var entry in status.Entries)
        {
            if (entry.Index == "?")
            {
                yield return new GitChange(entry.Path, GitChangeGroup.Untracked, '?');
                continue;
            }
            if (!string.IsNullOrWhiteSpace(entry.Index))
                yield return new GitChange(entry.Path, GitChangeGroup.Staged, entry.Index[0], entry.OriginalPath);
            if (!string.IsNullOrWhiteSpace(entry.Worktree))
                yield return new GitChange(entry.Path, GitChangeGroup.Unstaged, entry.Worktree[0], entry.OriginalPath);
        }
    }

    private async Task ReadAsync(Func<CancellationToken, Task> action)
    {
        _read?.Cancel();
        using var request = new CancellationTokenSource();
        _read = request;
        ShowStatus(null);
        try { await action(request.Token); }
        catch (OperationCanceledException) when (request.IsCancellationRequested) { }
        catch (IOException ex)
        {
            if (!request.IsCancellationRequested) ShowStatus(ex.Message);
        }
        finally
        {
            if (ReferenceEquals(_read, request)) _read = null;
        }
    }

    private async void SelectChange(object sender, SelectionChangedEventArgs e)
    {
        UpdateActions();
        Diff.ItemsSource = null;
        if (_project is not { } project || ChangesList.SelectedItem is not GitChange change) return;
        var host = Host;
        await ShowGitText(async token =>
        {
            var diff = await Task.Run(() => host.GitDiff(project.BaseUrl, project.ProjectId, change.Path,
                change.Group == GitChangeGroup.Staged).ReadData<GitDiff>(), token);
            return DiffText(diff);
        });
    }

    private async void Refresh(object sender, RoutedEventArgs e) => await RefreshAsync();

    private async void ToggleHistory(object sender, RoutedEventArgs e)
    {
        _showingHistory = !_showingHistory;
        await RefreshAsync();
    }

    private async void Older(object sender, RoutedEventArgs e)
    {
        if (_project is { } project && _showingHistory && _moreHistory && _read is null)
            await LoadHistoryAsync(project, _historyOffset + HistoryList.Items.Count);
    }

    private Task LoadHistoryAsync(ProjectLocation project, int offset)
    {
        var host = Host;
        return ReadAsync(async token =>
        {
            var page = await Task.Run(() => host.GitLog(project.BaseUrl, project.ProjectId, offset)
                .ReadData<GitHistoryPage>(), token);
            token.ThrowIfCancellationRequested();
            ClearHistorySelection();
            _historyOffset = offset;
            _moreHistory = page.More && page.Commits.Length > 0;
            HistoryList.ItemsSource = page.Commits;
            Diff.ItemsSource = null;
            ShowStatus(page.Commits.Length == 0 ? "没有可显示的提交。" : null);
            UpdateActions();
        });
    }

    private void ClearHistorySelection()
    {
        HistoryList.ItemsSource = null;
        _commitFiles = [];
    }

    private async void SelectCommit(object sender, SelectionChangedEventArgs e)
    {
        _commitFiles = [];
        Diff.ItemsSource = null;
        UpdateActions();
        if (_project is not { } project || !_showingHistory
            || HistoryList.SelectedItem is not GitHistoryCommit commit) return;
        var host = Host;
        await ReadAsync(async token =>
        {
            var detail = await Task.Run(() => host.GitCommitDetail(project.BaseUrl, project.ProjectId, commit.Hash)
                .ReadData<GitHistoryDetail>(), token);
            token.ThrowIfCancellationRequested();
            _commitFiles = detail.Files;
            UpdateActions();
            if (detail.Files.Length == 0) ShowStatus("此提交没有文件变更。");
            else SelectCommitFile(detail.Files[0]);
        });
    }

    private void ChooseFile(object sender, RoutedEventArgs args)
    {
        var files = _commitFiles;
        if (files.Length < 2) return;
        var menu = new MenuFlyout();
        foreach (var file in files)
        {
            var item = new RadioMenuFlyoutItem { Text = file.Path, IsChecked = file.Path == FileName.Text };
            item.Click += (_, _) => { if (files == _commitFiles) SelectCommitFile(file); };
            menu.Items.Add(item);
        }
        menu.ShowAt(CommitFiles);
    }

    private async void SelectCommitFile(GitHistoryFile file)
    {
        Diff.ItemsSource = null;
        if (_project is not { } project || !_showingHistory || HistoryList.SelectedItem is not GitHistoryCommit commit) return;
        FileName.Text = file.Path;
        ToolTipService.SetToolTip(CommitFiles, file.Path);
        var host = Host;
        await ShowGitText(async token =>
        {
            var diff = await Task.Run(() => host.GitCommitDiff(project.BaseUrl, project.ProjectId, commit.Hash, file.Path, file.OriginalPath)
                .ReadData<GitDiff>(), token);
            return DiffText(diff);
        });
    }

    private static string DiffText(GitDiff diff)
    {
        if (diff.Binary) throw new IOException("无法显示二进制文件的差异。");
        return diff.Truncated ? diff.Patch + "\n差异已截断。" : diff.Patch;
    }

    private async void Stage(object sender, RoutedEventArgs e)
    {
        if (ChangesList.SelectedItem is not GitChange change || change.Group == GitChangeGroup.Staged) return;
        var host = Host;
        await WriteAsync(project => Task.Run(() => host.GitStage(project.BaseUrl, project.ProjectId, ChangePaths(change)).EnsureSuccess()));
    }

    private async void Unstage(object sender, RoutedEventArgs e)
    {
        if (ChangesList.SelectedItem is not GitChange { Group: GitChangeGroup.Staged } change) return;
        var host = Host;
        await WriteAsync(project => Task.Run(() => host.GitUnstage(project.BaseUrl, project.ProjectId, ChangePaths(change)).EnsureSuccess()));
    }

    private static string[] ChangePaths(GitChange change) =>
        change.OriginalPath is { } original ? [change.Path, original] : [change.Path];

    private async void Commit(object sender, RoutedEventArgs e)
    {
        var message = Message.Text.Trim();
        if (message.Length == 0 || _project is not { } target) return;
        var host = Host;
        await WriteAsync(async project =>
        {
            await Task.Run(() => host.GitCommit(project.BaseUrl, project.ProjectId, message).EnsureSuccess());
            if (_project == target && Message.Text.Trim() == message) Message.Text = "";
        });
    }

    private async Task WriteAsync(Func<ProjectLocation, Task> action)
    {
        if (_writing || _project is not { } project) return;
        _writing = true;
        UpdateActions();
        try
        {
            await action(project);
            if (_project == project && _active) await RefreshAsync();
        }
        catch (IOException ex)
        {
            if (_project == project && _active) ShowStatus(ex.Message);
        }
        finally
        {
            _writing = false;
            UpdateActions();
        }
    }

    private Task ShowGitText(Func<CancellationToken, Task<string>> getText) => ReadAsync(async token =>
    {
        var text = await getText(token);
        token.ThrowIfCancellationRequested();
        Diff.ItemsSource = text.Split('\n').Select(line => new DiffLine(line.TrimEnd('\r'),
            line.StartsWith('+') && !line.StartsWith("+++ ") ? 1
            : line.StartsWith('-') && !line.StartsWith("--- ") ? -1 : 0)).ToArray();
        if (string.IsNullOrWhiteSpace(text)) ShowStatus("没有可显示的内容。");
    });

    private async void OpenWeb(object sender, RoutedEventArgs e)
    {
        if (_model is { } model) await model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Home));
    }

    private void MessageChanged(object sender, TextChangedEventArgs e) => UpdateActions();

    private void UpdateActions()
    {
        if (CommitButton is null) return;
        var change = ChangesList.SelectedItem as GitChange;
        var hasProject = _project is not null;
        var history = _showingHistory;
        var commit = HistoryList.SelectedItem as GitHistoryCommit;
        var hasDiff = history ? commit is not null : change is not null;
        Actions.Visibility = hasProject ? Visibility.Visible : Visibility.Collapsed;
        CommitBar.Visibility = hasProject && !history ? Visibility.Visible : Visibility.Collapsed;
        ChangesList.Visibility = !history ? Visibility.Visible : Visibility.Collapsed;
        HistoryList.Visibility = history ? Visibility.Visible : Visibility.Collapsed;
        CommitFiles.Visibility = history && _commitFiles.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        CommitFiles.IsTabStop = CommitFiles.IsHitTestVisible = _commitFiles.Length > 1;
        FileArrow.Visibility = _commitFiles.Length > 1 ? Visibility.Visible : Visibility.Collapsed;
        OlderButton.Visibility = history && _moreHistory ? Visibility.Visible : Visibility.Collapsed;
        ViewTitle.Text = history ? "提交历史" : "工作区";
        HistoryButton.Content = history ? "变更" : "历史";
        HistoryButton.IsEnabled = !_writing;
        WebButton.Visibility = !hasProject && _model?.ActiveServer is not null ? Visibility.Visible : Visibility.Collapsed;
        RefreshButton.IsEnabled = StageButton.IsEnabled = UnstageButton.IsEnabled = !_writing;
        StageButton.Visibility = change is { Group: not GitChangeGroup.Staged } ? Visibility.Visible : Visibility.Collapsed;
        UnstageButton.Visibility = change is { Group: GitChangeGroup.Staged } ? Visibility.Visible : Visibility.Collapsed;
        Preview.Visibility = hasDiff ? Visibility.Visible : Visibility.Collapsed;
        Grid.SetRowSpan(ChangesList, hasDiff ? 1 : 2);
        Grid.SetRowSpan(HistoryList, hasDiff ? 1 : 2);
        DiffTitle.Text = (history ? commit?.Subject : change?.Path) ?? string.Empty;
        CommitButton.IsEnabled = !_writing && !string.IsNullOrWhiteSpace(Message.Text)
            && ChangesList.Items.OfType<GitChange>().Any(item => item.Group == GitChangeGroup.Staged);
    }

    private void ShowStatus(string? text)
    {
        Status.Text = text ?? "";
        Status.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
