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
    private sealed record GitDiff(string Patch, bool Binary, bool Truncated);

    private AppModel? _model;
    private ProjectLocation? _project;
    private CancellationTokenSource? _read;
    private bool _active;
    private bool _writing;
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
        ChangesList.ItemsSource = null;
        Diff.ItemsSource = null;
        UpdateActions();
        if (project is null)
        {
            _read?.Cancel();
            ShowStatus(_model?.Workbench.SelectedSession is null
                ? "打开会话以查看项目变更。" : "此服务器的变更可在 Web 中查看。");
            return Task.CompletedTask;
        }

        var host = Host;
        return ReadAsync(async token =>
        {
            var status = await Task.Run(() => host.GitStatus(project.ProjectId, fresh: true).ReadData<GitStatus>(), token);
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
        if (_project is not { } project || ChangesList.SelectedItem is not GitChange change)
        {
            _read?.Cancel();
            return;
        }
        var host = Host;
        await ShowGitText(async token =>
        {
            var diff = await Task.Run(() => host.GitDiff(project.ProjectId, change.Path,
                change.Group == GitChangeGroup.Staged).ReadData<GitDiff>(), token);
            if (diff.Binary) throw new IOException("无法显示二进制文件的差异。");
            return diff.Truncated ? diff.Patch + "\n差异已截断。" : diff.Patch;
        });
    }

    private async void Refresh(object sender, RoutedEventArgs e) => await RefreshAsync();

    private async void Stage(object sender, RoutedEventArgs e)
    {
        if (ChangesList.SelectedItem is not GitChange change || change.Group == GitChangeGroup.Staged) return;
        var host = Host;
        await WriteAsync(project => Task.Run(() => host.GitStage(project.ProjectId, ChangePaths(change)).EnsureSuccess()));
    }

    private async void Unstage(object sender, RoutedEventArgs e)
    {
        if (ChangesList.SelectedItem is not GitChange { Group: GitChangeGroup.Staged } change) return;
        var host = Host;
        await WriteAsync(project => Task.Run(() => host.GitUnstage(project.ProjectId, ChangePaths(change)).EnsureSuccess()));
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
            await Task.Run(() => host.GitCommit(project.ProjectId, message).EnsureSuccess());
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
        Actions.Visibility = CommitBar.Visibility = hasProject ? Visibility.Visible : Visibility.Collapsed;
        WebButton.Visibility = !hasProject && _model?.ActiveServer is not null ? Visibility.Visible : Visibility.Collapsed;
        RefreshButton.IsEnabled = StageButton.IsEnabled = UnstageButton.IsEnabled = !_writing;
        StageButton.Visibility = change is { Group: not GitChangeGroup.Staged } ? Visibility.Visible : Visibility.Collapsed;
        UnstageButton.Visibility = change is { Group: GitChangeGroup.Staged } ? Visibility.Visible : Visibility.Collapsed;
        Preview.Visibility = change is null ? Visibility.Collapsed : Visibility.Visible;
        Grid.SetRowSpan(ChangesList, change is null ? 2 : 1);
        DiffTitle.Text = change?.Path ?? string.Empty;
        CommitButton.IsEnabled = !_writing && !string.IsNullOrWhiteSpace(Message.Text)
            && ChangesList.Items.OfType<GitChange>().Any(item => item.Group == GitChangeGroup.Staged);
    }

    private void ShowStatus(string? text)
    {
        Status.Text = text ?? "";
        Status.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
