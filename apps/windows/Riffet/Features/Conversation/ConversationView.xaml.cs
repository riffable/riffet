using System.ComponentModel;
using System.Text.Json;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Core.Bridge;
using Riffet.Core.State;
using Riffet.Features.Composer;
using Riffet.Features.Transcript;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.Storage;
using Windows.Storage.Pickers;
using Windows.System;
using WinRT.Interop;
using Microsoft.UI.Xaml.Automation;

namespace Riffet.Features.Conversation;

public readonly record struct ConversationTarget(string ServerUrl, string SessionId);

public sealed record ConversationActions(
    Func<string, Task<HostResponse>>? Rename = null,
    Func<bool, Task<HostResponse>>? Pin = null,
    Func<bool, Task<HostResponse>>? Archive = null,
    Func<string, InteractionDecision, Task<HostResponse>>? Respond = null);

public sealed partial class ConversationView : UserControl
{
    private readonly Dictionary<(string Id, string Revision), bool> _interactionResponses = new();
    private AppModel? _model;
    private ConversationTarget? _target;
    private ConversationActions _actions = new();
    private SessionCoreEventDto? _core;
    private int? _activeRuns;
    private TimelineFrame? _timeline;
    private int _revision;
    private bool _subscribed;
    private bool _headerBusy;

    public ConversationView()
    {
        InitializeComponent();
        Header.Padding = new Thickness(Space.Lg, 0, Space.Md, 0);
        Header.MinHeight = InterfaceStyles.Riffet.Header;
        RiffetFont.BarTitle().ApplyTo(SessionTitle);
        WorkingIndicator.Width = WorkingIndicator.Height = Space.Lg;
        RiffetFont.Caption().ApplyTo(RunStatus);
        ReadingColumn.SizeChanged += (_, e) =>
        {
            var gutter = e.NewSize.Width >= 640 ? Space.Xxl + Space.Lg : Space.Xl;
            Transcript.Margin = ActionError.Margin = new Thickness(gutter, 0, gutter, 0);
            Overview.Margin = new Thickness(gutter, 0, gutter, Space.Md);
            Composer.Margin = new Thickness(gutter - Space.Md, 0, gutter - Space.Md, Space.Xl);
        };
        Composer.MessageSent += Transcript.FollowLatest;
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) => Unsubscribe();
    }

    public FrameworkElement TitleBarDragArea => DragArea;

    public double HeaderInset
    {
        set => Header.Margin = new Thickness(Header.Margin.Left, 0, value, 0);
    }

    public double HeaderLeftInset
    {
        set => Header.Margin = new Thickness(value, 0, Header.Margin.Right, 0);
    }

    public void Bind(AppModel model)
    {
        if (ReferenceEquals(_model, model)) return;
        Unsubscribe();
        _target = null;
        _core = null;
        _activeRuns = null;
        _model = model;
        Composer.Bind(model);
        if (IsLoaded) Subscribe();
        SyncTarget(force: true);
    }

    public void ToggleDictation() => Composer.ToggleDictation();

    public void ApplyActions(ConversationTarget target, ConversationActions actions)
    {
        if (_target != target) return;
        _actions = actions;
        RefreshHeader();
    }

    public void ApplyComposer(ConversationTarget target, ComposerSession session)
    {
        if (_target != target || _model is not { } model) return;
        Composer.ApplySession(session with
        {
            SetModel = session.SetModel ?? (change => change is { Parameter: ModelParameter.Model, Value: { } value }
                ? Task.Run(() => model.Host.SetModel(target.SessionId, value))
                : Task.FromResult(new HostResponse(false, Error: new("UNAVAILABLE", "此设置暂不可用。")))),
            SetApproval = session.SetApproval ?? (value => Task.Run(() => model.Host.SetApproval(target.SessionId, value))),
        });
    }

    public void ApplyTranscript(ConversationTarget target, IReadOnlyList<TranscriptRow> rows, int? activeRunCount = null)
    {
        if (_target != target) return;
        Transcript.ApplyRows(_interactionResponses.Count == 0 ? rows : rows.Select(RetainResponse).ToArray());
        if (activeRunCount is { } count)
        {
            _activeRuns = Math.Max(0, count);
            RefreshOverview();
        }
        RefreshHeader();
    }

    public void UpdateTranscriptRow(ConversationTarget target, TranscriptRow row)
    {
        if (_target != target) return;
        Transcript.UpsertRow(RetainResponse(row));
        RefreshHeader();
    }

    private void Subscribe()
    {
        if (_subscribed || _model is null) return;
        _subscribed = true;
        _model.PropertyChanged += OnPreferencesChanged;
        _model.Workbench.PropertyChanged += OnWorkbenchChanged;
        _model.Workbench.SessionCoreUpdated += OnSessionCoreUpdated;
        _model.Workbench.TimelineUpdated += OnTimelineUpdated;
        SyncTarget(replayTimeline: true);
    }

    private void Unsubscribe()
    {
        if (!_subscribed || _model is null) return;
        _subscribed = false;
        _model.PropertyChanged -= OnPreferencesChanged;
        _model.Workbench.PropertyChanged -= OnWorkbenchChanged;
        _model.Workbench.SessionCoreUpdated -= OnSessionCoreUpdated;
        _model.Workbench.TimelineUpdated -= OnTimelineUpdated;
    }

    private void OnPreferencesChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.Preferences)) RefreshWidth();
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        switch (e.PropertyName)
        {
            case nameof(WorkbenchState.SelectedSessionId):
            case nameof(WorkbenchState.CurrentServer):
                SyncTarget();
                break;
            case nameof(WorkbenchState.SelectedSession):
                RefreshHeader();
                RefreshOverview();
                break;
            case nameof(WorkbenchState.IsInspectorOpen):
            case nameof(WorkbenchState.IsTerminalOpen):
                RefreshPanelButtons();
                break;
            case nameof(WorkbenchState.IsConnected):
                RefreshHeader();
                break;
        }
    }

    private void OnSessionCoreUpdated(SessionCoreEventDto core)
    {
        if (_target is not { } target || target.SessionId != core.SessionId) return;
        _core = core;
        RefreshOverview();
    }

    private void OnTimelineUpdated(string payload)
    {
        if (_target is not { } target) return;
        TimelineFrame? frame;
        try { frame = JsonSerializer.Deserialize<TimelineFrame>(payload, BridgeJson.Options); }
        catch (JsonException) { return; }
        if (frame?.SessionId != target.SessionId) return;

        _timeline = frame;
        if (frame.Loaded) ApplyTranscript(target, frame.Rows.Select(row => row.ToRow()).ToArray());
        RefreshOverview();
    }

    private void SyncTarget(bool force = false, bool replayTimeline = false)
    {
        if (_model is not { } model) return;
        var wb = model.Workbench;
        ConversationTarget? next = wb.CurrentServer is { } server && wb.SelectedSessionId is { Length: > 0 } sessionId
            ? new(server.BaseUrl, sessionId) : null;
        if (force || _target != next)
        {
            _target = next;
            _revision++;
            _core = null;
            _timeline = null;
            _activeRuns = null;
            _actions = next is { } target ? new(
                Rename: title => Task.Run(() => model.Host.UpdateSession(target.SessionId, title: title)),
                Pin: pinned => Task.Run(() => model.Host.UpdateSession(target.SessionId, pinned: pinned)),
                Archive: archived => Task.Run(() => model.Host.UpdateSession(target.SessionId, archived: archived))) : new();
            _headerBusy = false;
            _interactionResponses.Clear();
            ActionError.Visibility = Visibility.Collapsed;
            Transcript.Reset(next is null ? null : RespondAsync);
            Composer.ChangeTarget(next);
            replayTimeline = true;
        }
        if (replayTimeline && wb.LatestTimeline is { } payload) OnTimelineUpdated(payload);
        RefreshWidth();
        RefreshPanelButtons();
        RefreshHeader();
        RefreshOverview();
    }

    private void RefreshWidth()
    {
        var width = _model?.Preferences.ReadingColumnWidth ?? new LocalPreferences().ReadingColumnWidth;
        ReadingColumn.MaxWidth = Math.Clamp(width, 640, 1600);
    }

    private void RefreshPanelButtons()
    {
        if (_model is not { } model) return;
        Highlight(InspectorButton, model.Workbench.IsInspectorOpen);
        Highlight(TerminalButton, model.Workbench.IsTerminalOpen);

        static void Highlight(Button button, bool open)
        {
            if (open) button.Background = ThemeManager.Brush("RiffetBgActiveBrush");
            else button.ClearValue(Control.BackgroundProperty);
        }
    }

    private void RefreshHeader()
    {
        var wb = _model?.Workbench;
        var session = _target is not null ? wb?.SelectedSession : null;
        SessionTitle.Text = session?.Title ?? "";
        var summary = string.Join(" · ", new[] { session?.Title, session?.Backend, StatusLabel(session?.Status) }
            .OfType<string>().Where(value => value.Length > 0));
        AutomationProperties.SetName(SessionTitle, summary);
        ToolTipService.SetToolTip(SessionTitle, summary);
        WebButton.IsEnabled = _target is not null && !_headerBusy;
        var canEdit = session is not null && !_headerBusy && wb?.IsConnected == true;
        RenameItem.IsEnabled = canEdit && _actions.Rename is not null;
        PinItem.IsEnabled = canEdit && _actions.Pin is not null;
        PinItem.Text = session?.Pinned == true ? "取消置顶" : "置顶";
        ArchiveItem.IsEnabled = canEdit && _actions.Archive is not null;
        ArchiveItem.Text = session?.Archived == true ? "取消归档" : "归档";
        ExportItem.IsEnabled = !_headerBusy && Transcript.HasRows;
    }

    private static string StatusLabel(string? status) => status switch
    {
        "starting" => "启动中",
        "running" => "运行中",
        "waiting" => "等待中",
        "idle" => "空闲",
        "cancelling" => "停止中",
        "interrupted" => "已停止",
        "failed" => "失败",
        "archived" => "已归档",
        _ => status ?? string.Empty,
    };

    private void RefreshOverview()
    {
        var status = _target is not null ? _model?.Workbench.SelectedSession?.Status : null;
        var working = _timeline?.ShowsWorking ?? _core?.Working ?? (status is "starting" or "running" or "cancelling");
        WorkingIndicator.IsActive = working;
        WorkingIndicator.Visibility = working ? Visibility.Visible : Visibility.Collapsed;
        RunStatus.Text = working && _timeline is { Step.Length: > 0 } timeline ? timeline.Step
            : _activeRuns is > 0 ? $"正在运行 {_activeRuns} 个回合" : working ? "处理中"
            : status is "failed" or "waiting" or "interrupted" ? StatusLabel(status) : "";
        Overview.Visibility = RunStatus.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
    }

    private void OnInspector(object sender, RoutedEventArgs e) => _model?.Workbench.ToggleInspector();
    private void OnChanges(object sender, RoutedEventArgs e) => _model?.Workbench.ToggleInspector(InspectorTab.Changes);
    private void OnFiles(object sender, RoutedEventArgs e) => _model?.Workbench.ToggleInspector(InspectorTab.Files);

    private void OnTerminal(object sender, RoutedEventArgs e)
    {
        if (_model is { } model) model.Workbench.IsTerminalOpen = !model.Workbench.IsTerminalOpen;
    }

    private async void OnRename(object sender, RoutedEventArgs e)
    {
        if (_model?.Workbench.SelectedSession is not { } session || _actions.Rename is not { } rename) return;
        await RunHeaderActionAsync(async revision =>
        {
            var input = new TextBox
            {
                Text = session.Title,
                Style = (Style)Application.Current.Resources["RiffetFieldStyle"],
            };
            AutomationProperties.SetName(input, "会话标题");
            var dialog = new ContentDialog
            {
                XamlRoot = XamlRoot,
                Title = "重命名会话",
                PrimaryButtonText = "保存",
                CloseButtonText = "取消",
                DefaultButton = ContentDialogButton.Primary,
                Content = input,
            };
            dialog.Opened += (_, _) => input.SelectAll();
            var result = await dialog.ShowAsync();
            var title = input.Text.Trim();
            if (result != ContentDialogResult.Primary || title.Length == 0 || revision != _revision) return;
            (await rename(title)).EnsureSuccess();
        });
    }

    private async void OnPin(object sender, RoutedEventArgs e)
    {
        if (_model?.Workbench.SelectedSession is not { } session || _actions.Pin is not { } pin) return;
        await RunHeaderActionAsync(async _ => (await pin(!session.Pinned)).EnsureSuccess());
    }

    private async void OnArchive(object sender, RoutedEventArgs e)
    {
        if (_model?.Workbench.SelectedSession is not { } session || _actions.Archive is not { } archive) return;
        await RunHeaderActionAsync(async _ => (await archive(!session.Archived)).EnsureSuccess());
    }

    private async void OnExport(object sender, RoutedEventArgs e)
    {
        if (XamlRoot?.ContentIslandEnvironment is not { } environment || !Transcript.HasRows) return;
        await RunHeaderActionAsync(async revision =>
        {
            var markdown = Transcript.ExportMarkdown();
            var picker = new FileSavePicker();
            InitializeWithWindow.Initialize(picker, Win32Interop.GetWindowFromWindowId(environment.AppWindowId));
            picker.FileTypeChoices.Add("Markdown", [".md"]);
            picker.SuggestedFileName = "conversation";
            var file = await picker.PickSaveFileAsync();
            if (file is not null && revision == _revision) await FileIO.WriteTextAsync(file, markdown);
        });
    }

    private async void OnOpenWeb(object sender, RoutedEventArgs e)
    {
        if (_model is not { } model || _target is not { } target) return;
        await RunHeaderActionAsync(revision => OpenWebAsync(model, target.ServerUrl,
            "/c/" + Uri.EscapeDataString(target.SessionId), () => revision == _revision && IsLoaded));
    }

    // WebPageTarget currently has no conversation or inbox case.
    internal static async Task OpenWebAsync(AppModel model, string serverUrl, string path, Func<bool> isCurrent)
    {
        if (!WebHandoffRoutes.IsSafeExternalUrl(serverUrl))
            throw new InvalidOperationException("服务器地址无效");
        var baseUri = WebHandoffRoutes.BuildUrl(serverUrl, new(WebPageKind.Home));
        var uri = new UriBuilder(baseUri) { Path = baseUri.AbsolutePath.TrimEnd('/') + path };
        string? code = null;
        var server = model.Workbench.CurrentServer;
        if (server?.BaseUrl == serverUrl && model.Workbench.IsConnected)
        {
            using var canceled = new CancellationTokenSource();
            void OnServerChanged(object? sender, PropertyChangedEventArgs e)
            {
                if (e.PropertyName == nameof(WorkbenchState.CurrentServer)) canceled.Cancel();
            }
            model.Workbench.PropertyChanged += OnServerChanged;
            try
            {
                var result = await Task.Run(model.Host.CreatePairingCode, canceled.Token)
                    .WaitAsync(TimeSpan.FromSeconds(2), canceled.Token);
                if (result is { Ok: true, Data: { ValueKind: JsonValueKind.Object } data }
                    && data.TryGetProperty("code", out var value) && value.ValueKind == JsonValueKind.String)
                {
                    code = value.GetString();
                }
            }
            catch (TimeoutException) { }
            catch (OperationCanceledException) when (canceled.IsCancellationRequested) { return; }
            finally { model.Workbench.PropertyChanged -= OnServerChanged; }
            if (canceled.IsCancellationRequested) return;
        }

        if (!isCurrent()) return;
        if (!string.IsNullOrWhiteSpace(code)) uri.Fragment = "handoff=" + Uri.EscapeDataString(code);
        if (!await Launcher.LaunchUriAsync(uri.Uri)) throw new InvalidOperationException("无法打开网页");
    }

    private async Task RunHeaderActionAsync(Func<int, Task> action)
    {
        if (_headerBusy) return;
        _headerBusy = true;
        var revision = _revision;
        ActionError.Visibility = Visibility.Collapsed;
        RefreshHeader();
        try { await action(revision); }
        catch (Exception error)
        {
            if (revision == _revision)
            {
                ActionError.Visibility = Visibility.Visible;
                ActionError.Message = error.Message;
            }
        }
        finally
        {
            if (revision == _revision)
            {
                _headerBusy = false;
                RefreshHeader();
            }
        }
    }

    private TranscriptRow RetainResponse(TranscriptRow row) =>
        row is ApprovalCardRow { IsPending: true } card
        && _interactionResponses.TryGetValue((card.Id, card.Revision), out var submitted) && submitted
            ? card with { IsPending = false }
            : row;

    private async Task<HostResponse> RespondAsync(ApprovalCardRow row, InteractionDecision decision)
    {
        var key = (row.Id, row.Revision);
        if (_model is not { } model || _target is not { } target || !IsLoaded || !model.Workbench.IsConnected
            || !Transcript.IsPending(row) || !_interactionResponses.TryAdd(key, false))
        {
            return new(false, Error: new("INTERACTION_UNAVAILABLE", "此请求当前无法处理"));
        }

        var revision = _revision;
        var respond = _actions.Respond;
        var submitted = false;
        try
        {
            if (decision.Action == InteractionAction.Approve && model.Preferences.RequireHelloForApprovals
                && !await model.Hello.VerifyAsync("批准会话请求"))
            {
                return new(false, Error: new("HELLO_REQUIRED", "需要通过 Windows Hello 验证"));
            }
            if (revision != _revision || !IsLoaded || !Transcript.IsPending(row) || _actions.Respond != respond)
                return new(false, Error: new("INTERACTION_CHANGED", "此请求已更新"));

            var action = decision.Action switch
            {
                InteractionAction.Approve => "approve",
                InteractionAction.Reject => "deny",
                _ => "answer",
            };
            var result = respond is null
                ? await Task.Run(() => model.Host.RespondInteraction(target.SessionId, row.InteractionId ?? row.Id,
                    action, row.Revision, decision.OptionId is { } option ? [option] : null, decision.AnswerText))
                : await respond(row.Id, decision);
            submitted = result.Ok;
            if (submitted && revision == _revision)
            {
                _interactionResponses[key] = true;
                Transcript.MarkResponded(row);
            }
            return result;
        }
        finally
        {
            if (!submitted && revision == _revision) _interactionResponses.Remove(key);
        }
    }
}
