using System.Collections.Specialized;
using System.ComponentModel;
using System.Text.Json;
using NAudio.Wave;
using System.Globalization;
using System.Diagnostics;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Riffet.Shell;
using Riffet.Core.Bridge;
using Riffet.Features.Conversation;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
using Windows.Storage.Pickers;
using Windows.Storage.Streams;
using Windows.System;
using static Riffet.Features.Composer.ComposerInput;
using WinRT.Interop;
using TypeSize = Riffet.Theme.Generated.FontSize;

namespace Riffet.Features.Composer;

public sealed partial class ComposerView : UserControl
{
    private const VirtualKey PeriodKey = (VirtualKey)0xBE;

    // Matches DICTATION_BUDGET.maxDurationMs in packages/contracts/src/budgets.ts.
    private static readonly TimeSpan RecordingLimit = TimeSpan.FromMinutes(5);

    // Acknowledgements belong to the draft that was sent, even if its tab was
    // closed and another tab was subsequently opened for the same session.
    private sealed record Submission(string Text, ComposerAttachment[] Files, string[]? Groups,
        CreationOptionsDto? Options, Guid Id);

    private sealed class Draft
    {
        internal string Text = "";
        internal string? Error;
        internal bool Sending;
        internal bool Configuring;
        internal Submission? Pending;
        internal string[]? Groups;
        internal CreationOptionsDto? Options;
        internal CreationCatalogDto? Catalog;
        internal bool LoadingCatalog;
        internal bool IncludesDesktopOrVoiceInput;
        internal List<ComposerAttachment> Attachments { get; } = [];
    }

    private readonly Dictionary<ConversationTarget, Draft> _drafts = [];
    private Draft _draft = new();
    private List<ComposerAttachment> Attachments => _draft.Attachments;
    private ComposerStateDto? Choices => _homeServer is not null ? _draft.Catalog?.Composer
        : _workbench?.LatestComposer is { } state && _target?.SessionId == state.SessionId ? state : null;
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer _recordingTimer;
    private readonly Stopwatch _recordingDuration = new();
    private AppModel? _model;
    private WorkbenchState _workbench = null!;
    private ConversationTarget? _target;
    private string? _homeServer;
    private string? _homeProject;
    private bool _homeProjectAvailable = true;
    private string? ServerUrl => _target?.ServerUrl ?? _homeServer;
    private bool _ownsRecording;
    private MenuFlyout? _openPicker;
    private bool _listening;
    private readonly ComposerInput _input;
    private bool _pickingFiles;
    private bool _voiceBusy;
    private int _revision;

    public ComposerView()
    {
        InitializeComponent();
        ElevationHelper.Apply(Card);
        Card.Padding = new Thickness(Space.Sm);
        Card.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.FloatingRadius);
        Body.Spacing = AttachmentChips.Spacing = Space.Xs;
        RecordingBar.ColumnSpacing = Space.Sm;
        // The editor starts 16 DIP from the edge; toolbar buttons keep their own hit padding.
        Prompt.Margin = new Thickness(Space.Sm, Space.Xs + Space.Xxs, Space.Sm, 0);
        Status.Margin = new Thickness(Space.Sm, 0, Space.Sm, 0);
        AttachmentBar.Margin = new Thickness(Space.Xs, Space.Xs, Space.Xs, 0);
        Prompt.FontFamily = RiffetFont.UiFamily;
        Prompt.FontSize = TypeSize.Base;
        Prompt.GotFocus += (_, _) => Card.BorderBrush = ThemeManager.Brush("RiffetAccentBrush");
        Prompt.LostFocus += (_, _) => Card.BorderBrush = ThemeManager.Brush("RiffetLineStrongBrush");
        ModelButton.Height = AttachButton.Height;
        ModelButton.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.FloatingRadius);
        ModelIcon.Margin = new Thickness(0, 0, Space.Xs, 0);
        ModelArrow.Margin = new Thickness(Space.Xs, 0, 0, 0);
        RiffetFont.Label().ApplyTo(ModelName);
        RecordingDuration.FontSize = TypeSize.Xs;
        RiffetFont.Caption().ApplyTo(Status);
        _input = new ComposerInput(Prompt, OnEnter, RefreshButtons);

        _recordingTimer = DispatcherQueue.CreateTimer();
        _recordingTimer.Interval = TimeSpan.FromSeconds(1);
        _recordingTimer.Tick += (_, _) =>
        {
            RefreshRecording();
            if (_recordingDuration.Elapsed >= RecordingLimit) ToggleDictation();
        };
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) =>
        {
            Unsubscribe();
            _revision++;
            _openPicker?.Hide();
            _ = CancelRecordingAsync();
        };
    }

    public void Bind(AppModel model, WorkbenchState? workbench = null)
    {
        if (ReferenceEquals(_model, model)) return;
        Unsubscribe();
        ChangeTarget(null);
        _drafts.Clear();
        _model = model;
        _workbench = workbench ?? model.Workbench;
        RefreshChoices();
        if (IsLoaded) Subscribe();
        RefreshButtons();
    }

    internal bool HasUnsentDraft => !string.IsNullOrEmpty(Prompt.Text) || Attachments.Count > 0 ||
        _input.IsComposing || _ownsRecording || _voiceBusy || _pickingFiles || _draft.Sending || _draft.Configuring;

    internal bool HasHomeSelection => _draft.Options is not null || _draft.Groups is { Length: > 0 };

    internal bool CanMoveDraft(ConversationTarget target) =>
        (_target != target || (!_ownsRecording && !_voiceBusy && !_pickingFiles && !_input.IsComposing)) &&
        (!_drafts.TryGetValue(target, out var draft) || (!draft.Sending && !draft.Configuring));

    internal void MoveDraftTo(ConversationTarget target, ComposerView destination)
    {
        if (_target == target) ChangeTarget(null);
        if (!_drafts.Remove(target, out var draft)) return;
        var active = destination._target == target;
        if (active) destination.ChangeTarget(null);
        destination._drafts[target] = draft;
        if (active) destination.ChangeTarget(target);
    }

    internal void ChangeTarget(ConversationTarget? target)
    {
        if (_target == target) return;
        _draft.Text = Prompt.Text;
        _target = target;
        if (target is not { } key) _draft = new();
        else if (_drafts.TryGetValue(key, out var saved)) _draft = saved;
        else _drafts[key] = _draft = new();
        _revision++;
        _openPicker?.Hide();
        _ = CancelRecordingAsync();
        RefreshChoices();
        Prompt.Text = _draft.Text;
        Prompt.Select(Prompt.Text.Length, 0);
        RefreshStatus();
        RenderAttachments();
        RefreshButtons();
    }

    internal void FocusPrompt() => Prompt.Focus(FocusState.Programmatic);

    internal void InsertWindowTitle(string title)
    {
        if (string.IsNullOrWhiteSpace(title) || _homeServer is null || _input.IsComposing) return;
        var index = Prompt.SelectionStart;
        var line = title.ReplaceLineEndings(" ") + Environment.NewLine;
        Prompt.Select(index, 0);
        Prompt.SelectedText = line;
        _draft.IncludesDesktopOrVoiceInput = true;
        Prompt.Select(Math.Min(index + line.Length, Prompt.Text.Length), 0);
        FocusPrompt();
    }

    internal void SetHomeProject(string? server, string? project, bool available = true, bool userSelected = false)
    {
        var same = _homeServer == server && _homeProject == project;
        if (same && _homeProjectAvailable == available) return;
        _revision++;
        _openPicker?.Hide();
        _ = CancelRecordingAsync();
        _homeProjectAvailable = available;
        if (!same)
        {
            // Several linked projects can share the entry URL. Only an explicit project pick may
            // carry typed text. Uploads, grants and command identities always stay with their target.
            var keepText = userSelected && server is not null && server == _homeServer && !_draft.Sending &&
                !_draft.IncludesDesktopOrVoiceInput && !_input.IsComposing;
            _homeServer = server;
            _homeProject = project;
            _draft = new Draft { Text = keepText ? Prompt.Text : "" };
            Prompt.PlaceholderText = "描述你要做的事";
            Prompt.MinHeight = 76;
            Prompt.MaxHeight = 320;
            ModelButton.HorizontalAlignment = HorizontalAlignment.Left;
            ModelIcon.Visibility = Visibility.Visible;
            Prompt.Text = _draft.Text;
            RenderAttachments();
            RefreshChoices();
        }
        RefreshStatus();
        RefreshButtons();
        _ = LoadHomeCatalogAsync();
    }

    public event Action? MessageSent;

    private void Subscribe()
    {
        if (_listening || _model is null) return;
        _listening = true;
        _model.PropertyChanged += OnPreferencesChanged;
        Prompt.FontSize = RiffetFont.Body(_model.Preferences.FontScale).Size;
        _workbench.PropertyChanged += OnWorkbenchChanged;
        _workbench.OpenTabs.CollectionChanged += OnTabsChanged;
        PruneDrafts();
        RefreshChoices();
        RefreshButtons();
        _model.Dictation.RecordingChanged += OnDictationStateChanged;
        _ = LoadHomeCatalogAsync();
    }

    private void Unsubscribe()
    {
        if (!_listening || _model is null) return;
        _listening = false;
        _model.PropertyChanged -= OnPreferencesChanged;
        _workbench.PropertyChanged -= OnWorkbenchChanged;
        _workbench.OpenTabs.CollectionChanged -= OnTabsChanged;
        _model.Dictation.RecordingChanged -= OnDictationStateChanged;
    }

    private void OnPreferencesChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.Preferences) && _model is { } model)
            Prompt.FontSize = RiffetFont.Body(model.Preferences.FontScale).Size;
    }

    private void OnTabsChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        if (e.Action is NotifyCollectionChangedAction.Remove or NotifyCollectionChangedAction.Reset)
            PruneDrafts();
    }

    private void PruneDrafts()
    {
        if (_model is not { } model) return;
        foreach (var key in _drafts.Keys)
            if (key.ServerUrl != _workbench.CurrentServer?.BaseUrl || !_workbench.KeepsDraft(key.SessionId))
                _drafts.Remove(key);
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (_homeServer is not null && e.PropertyName == nameof(WorkbenchState.SelectedSessionId))
        {
            _revision++;
            _openPicker?.Hide();
            _ = CancelRecordingAsync();
        }
        if (_target is not null && e.PropertyName == nameof(WorkbenchState.LatestComposer))
        {
            _openPicker?.Hide();
            RefreshChoices();
            RefreshButtons();
        }
        if (e.PropertyName is nameof(WorkbenchState.IsWorking) or nameof(WorkbenchState.IsConnected)
            or nameof(WorkbenchState.SelectedSessionId) or nameof(WorkbenchState.CurrentServer))
        {
            RefreshButtons();
            if (e.PropertyName != nameof(WorkbenchState.IsWorking)) _ = LoadHomeCatalogAsync();
        }
    }

    private bool IsWorking => _target is not null && _workbench?.IsWorking == true;
    private bool HasTarget => _homeProjectAvailable && _model is { } model && ServerUrl is { } url
        && _workbench.CurrentServer?.BaseUrl == url && model.ActiveServer?.BaseUrl == url
        && _workbench.SelectedSessionId == _target?.SessionId;
    private bool CanUseHost => HasTarget && _workbench?.IsConnected == true;
    private bool CanSend => CanUseHost && !IsWorking && !_draft.Sending && !_draft.Configuring
        && !_pickingFiles && !_ownsRecording && !_input.IsComposing
        && !string.IsNullOrWhiteSpace(Prompt.Text);
    private bool CanStop => CanUseHost && IsWorking && !_draft.Sending && Choices?.CanStop == true;

    private void RefreshChoices()
    {
        var choices = Choices;
        ModelButton.Visibility = _homeServer is not null || choices is { Models.Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        var label = choices?.Models.FirstOrDefault(model => model.Id == choices.ModelId)?.Label;
        if (_homeServer is not null && _draft.Catalog is { } catalog)
        {
            var agent = catalog.Agents.FirstOrDefault(item => item.Id == catalog.AgentId)?.Label;
            var provider = catalog.Profiles.Count > 1 ? catalog.Profiles.FirstOrDefault(item => item.Id == catalog.ProfileId)?.Label : null;
            label = string.Join(" · ", new[] { agent, provider, catalog.Summary }.Where(item => !string.IsNullOrWhiteSpace(item)));
        }
        ModelName.Text = label ?? (_homeServer is not null ? "Agent 与模型" : "模型");
        ToolTipService.SetToolTip(ModelButton, ModelName.Text);
        ApprovalButton.Visibility = choices is { ApprovalModes.Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        var approval = choices?.ApprovalModes.FirstOrDefault(mode => mode.Id == choices.Approval);
        var approvalLabel = approval?.Label ?? "审批方式";
        // Same permission tiers as Mac's PermissionControls. Only unrestricted access is amber.
        var unrestricted = approval?.Id is "unrestricted" or "bypassPermissions" or "danger-full-access"
            or "always-proceed" or "high" or "never";
        ApprovalIcon.NameKey = approval?.Id is "read-only" or "plan" ? "Eye" : "ShieldCheck";
        ApprovalIcon.Foreground = ThemeManager.Brush(unrestricted ? "RiffetWarningBrush" : "RiffetFg2Brush");
        ToolTipService.SetToolTip(ApprovalButton, approvalLabel);
        AutomationProperties.SetName(ApprovalButton, approvalLabel);
        AutomationProperties.SetName(ModelButton, ModelName.Text);
        const string addLabel = "附件与工具";
        AutomationProperties.SetName(AttachButton, addLabel);
        ToolTipService.SetToolTip(AttachButton, addLabel);
    }

    private void RefreshButtons()
    {
        SendButton.IsEnabled = IsWorking ? CanStop : CanSend;
        SendButton.Background = ThemeManager.Brush(SendButton.IsEnabled ? "RiffetPrimaryBrush" : "RiffetLineStrongBrush");
        SendIcon.Foreground = ThemeManager.Brush(SendButton.IsEnabled ? "RiffetPrimaryFgBrush" : "RiffetFg2Brush");
        SendIcon.NameKey = IsWorking ? "Square" : "ArrowUp";
        AutomationProperties.SetName(SendButton, IsWorking ? "停止" : "发送");
        ToolTipService.SetToolTip(SendButton, IsWorking ? "停止 (Ctrl+.)" : "发送 (Enter)");
        AttachButton.IsEnabled = CanUseHost && !_draft.Sending && !_pickingFiles && !_draft.Configuring;
        AttachmentChips.IsHitTestVisible = !_draft.Sending;
        DictationButton.IsEnabled = CanUseHost && !_voiceBusy && !_draft.Sending && !_pickingFiles
            && _model?.Dictation.IsRecording != true;
        ModelButton.IsEnabled = ApprovalButton.IsEnabled = CanUseHost && !_draft.Configuring && !_draft.Sending && !_draft.LoadingCatalog;
    }

    private async void OnEnter()
    {
        if (_ownsRecording) await ToggleDictationAsync();
        else if (CanSend) await SubmitAsync(stop: false);
    }

    private async void OnComposerPreviewKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (_input.IsComposing || e.Handled || e.OriginalKey == ImeProcessKey) return;
        if (e.Key == PeriodKey && KeyDownNow(VirtualKey.Control) && !KeyDownNow(VirtualKey.Shift)
            && !KeyDownNow(VirtualKey.Menu) && CanStop)
        {
            e.Handled = true;
            if (!e.KeyStatus.WasKeyDown) await SubmitAsync(stop: true);
        }
        else if (e.Key == VirtualKey.Escape && _ownsRecording)
        {
            e.Handled = true;
            await CancelRecordingAsync();
        }
    }

    private void OnPromptChanged(object sender, TextChangedEventArgs e)
    {
        if (Prompt.Text.Length == 0) _draft.IncludesDesktopOrVoiceInput = false;
        RefreshButtons();
    }

    private async void OnSendOrStop(object sender, RoutedEventArgs e)
    {
        if (IsWorking ? CanStop : CanSend) await SubmitAsync(IsWorking);
    }

    private async Task SubmitAsync(bool stop)
    {
        if (_model is not { } model || ServerUrl is not { } url || !CanUseHost) return;
        var revision = _revision;
        var session = _target?.SessionId;
        var project = _homeProject;
        var draft = _draft;
        var text = draft.Text = Prompt.Text;
        var attachments = draft.Attachments.ToArray();
        draft.Sending = true;
        draft.Error = null;
        RefreshStatus();
        RefreshButtons();
        try
        {
            var records = new List<JsonElement>();
            if (!stop)
            {
                foreach (var file in attachments)
                {
                    records.Add(await file.UploadAsync(model.Host, url, session, project));
                    if (revision != _revision || !IsLoaded || !CanUseHost) return;
                }
            }
            HostResponse result;
            if (session is not null)
            {
                result = await Task.Run(() => stop ? model.Host.StopSession(url, session)
                    : model.Host.SendMessage(url, session, text, records));
            }
            else
            {
                // Retries reuse the initial command id and attachment records of this draft.
                if (draft.Pending is not { } submission || submission.Text != text ||
                    !submission.Files.SequenceEqual(attachments) || submission.Groups != draft.Groups || submission.Options != draft.Options)
                    draft.Pending = submission = new(text, attachments, draft.Groups, draft.Options, Guid.NewGuid());
                result = await Task.Run(() => model.Host.CreateSession(url, project, text, submission.Id,
                    records, submission.Groups, submission.Options));
            }
            if (!result.Ok)
            {
                draft.Error = result.Error?.Message ?? (stop ? "停止失败" : "发送失败");
                return;
            }
            if (stop) return;
            var created = session is null ? result.ReadData<CreatedSessionDto>() : null;
            if (created is not null && (!created.PromptAccepted || string.IsNullOrEmpty(created.SessionId)))
                throw new IOException("服务器尚未确认首条消息。");
            draft.Pending = null;
            if (_draft == draft) draft.Text = Prompt.Text;
            if (draft.Text == text) draft.Text = "";
            foreach (var attachment in attachments) draft.Attachments.Remove(attachment);
            if (_draft == draft)
            {
                if (Prompt.Text != draft.Text) Prompt.Text = draft.Text;
                RenderAttachments();
                MessageSent?.Invoke();
                if (created is not null && draft.Text.Length == 0 && revision == _revision && IsLoaded && CanUseHost)
                    model.Workbench.SelectSession(created.SessionId);
            }
        }
        catch (Exception error)
        {
            draft.Error = error.Message;
        }
        finally
        {
            draft.Sending = false;
            if (_draft == draft)
            {
                RefreshStatus();
                RefreshButtons();
            }
        }
    }

    private void OnAdd(object sender, RoutedEventArgs e)
    {
        if (!CanUseHost) return;
        var menu = new MenuFlyout();
        var attach = new MenuFlyoutItem { Text = "添加图片或文件" };
        attach.Click += OnAttach;
        var tools = new MenuFlyoutItem { Text = "工具" };
        tools.Click += OnTools;
        menu.Items.Add(attach);
        menu.Items.Add(tools);
        ShowPicker(menu, AttachButton);
    }

    private async void OnTools(object sender, RoutedEventArgs e)
    {
        if (_model is not { } model || ServerUrl is not { } url || !CanUseHost) return;
        var revision = _revision;
        var id = _target?.SessionId;
        var project = _homeProject;
        var draft = _draft;
        draft.Configuring = true;
        RefreshButtons();
        ComposerToolsDto state;
        try
        {
            state = await Task.Run(() => model.Host.ComposerTools(url, id, project, draft.Options).ReadData<ComposerToolsDto>());
        }
        catch (Exception error)
        {
            if (revision == _revision) ShowError(error.Message);
            return;
        }
        finally
        {
            draft.Configuring = false;
            RefreshButtons();
        }
        if (revision != _revision || !CanUseHost || !IsLoaded) return;
        var selected = id is null ? draft.Groups ?? [] : state.Groups;
        ShowPicker(ToolsPicker.Build(state, selected, (group, enabled) =>
        {
            if (revision != _revision || !CanUseHost) return;
            if (id is null)
            {
                draft.Groups = enabled ? [.. selected, group] : selected.Where(g => g != group).ToArray();
                draft.Pending = null;
            }
            else
            {
                _ = ApplyPickerAsync(revision, () => Task.Run(() => model.Host.SetComposerTool(url, id, group, enabled)));
            }
        }), AttachButton);
    }

    private async void OnAttach(object sender, RoutedEventArgs e)
    {
        if (!AttachButton.IsEnabled
            || XamlRoot?.ContentIslandEnvironment is not { } environment) return;
        var revision = _revision;
        _pickingFiles = true;
        RefreshButtons();
        try
        {
            var picker = new FileOpenPicker();
            InitializeWithWindow.Initialize(picker, Win32Interop.GetWindowFromWindowId(environment.AppWindowId));
            picker.FileTypeFilter.Add("*");
            var files = await picker.PickMultipleFilesAsync();
            if (revision != _revision || !IsLoaded) return;
            foreach (var file in files)
            {
                if (file.Path.Length > 0 && Attachments.Any(item => item.Path == file.Path)) continue;
                Attachments.Add(new(file.Name, file, null));
            }
            RenderAttachments();
        }
        catch (Exception error)
        {
            if (revision == _revision) ShowError(error.Message);
        }
        finally
        {
            _pickingFiles = false;
            RefreshButtons();
        }
    }

    private async void OnPaste(object sender, TextControlPasteEventArgs e)
    {
        if (_input.IsComposing || !AttachButton.IsEnabled) return;
        var revision = _revision;
        try
        {
            var data = Clipboard.GetContent();
            // Keep the standard editable-text paste behavior for text and mixed formats.
            if (data.Contains(StandardDataFormats.Text) || !data.Contains(StandardDataFormats.Bitmap)) return;
            e.Handled = true;
            _pickingFiles = true;
            RefreshButtons();
            var image = await data.GetBitmapAsync();
            if (revision != _revision || !IsLoaded) return;
            Attachments.Add(new("剪贴板图片", null, image));
            RenderAttachments();
        }
        catch (Exception error)
        {
            if (revision == _revision) ShowError(error.Message);
        }
        finally
        {
            _pickingFiles = false;
            RefreshButtons();
        }
    }

    private void RenderAttachments()
    {
        AttachmentChips.Children.Clear();
        foreach (var attachment in Attachments)
        {
            var name = new TextBlock
            {
                Text = attachment.Name,
                TextTrimming = TextTrimming.CharacterEllipsis,
                MaxWidth = 144,
            };
            RiffetFont.Caption().ApplyTo(name);
            var chip = new Button
            {
                Content = new StackPanel
                {
                    Orientation = Orientation.Horizontal,
                    Spacing = Space.Sm,
                    Children = { name, new RiffetIcon { NameKey = "X", Width = Space.Md, Height = Space.Md } },
                },
                Background = ThemeManager.Brush("RiffetBgMutedBrush"),
                Style = (Style)Application.Current.Resources["RiffetChipButtonStyle"],
            };
            AutomationProperties.SetName(chip, $"移除 {attachment.Name}");
            ToolTipService.SetToolTip(chip, $"移除 {attachment.Name}");
            chip.Click += (_, _) =>
            {
                if (_draft.Sending) return;
                Attachments.Remove(attachment);
                _draft.Pending = null;
                RenderAttachments();
            };
            AttachmentChips.Children.Add(chip);
        }
        AttachmentBar.Visibility = Attachments.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        RefreshButtons();
    }

    // Loading the server defaults must not block sending a normal prompt. An explicit change does
    // hold submission until the provider's catalog has resolved all dependent options.
    private async Task LoadHomeCatalogAsync(bool userChange = false, CreationOptionsDto? options = null, bool retry = false)
    {
        var draft = _draft;
        if (!_listening || _model is not { } model || _homeServer is not { } url || !CanUseHost ||
            draft.LoadingCatalog || (!userChange && draft.Catalog is not null) ||
            (userChange && (draft.Configuring || draft.Sending))) return;
        var project = _homeProject;
        var revision = _revision;
        var server = _workbench.CurrentServer;
        var picks = userChange ? options : draft.Options;
        draft.LoadingCatalog = true;
        if (userChange)
        {
            draft.Configuring = true;
            draft.Error = null;
            RefreshStatus();
        }
        RefreshButtons();
        bool Current() => _draft == draft && ReferenceEquals(server, _workbench.CurrentServer) && CanUseHost &&
            _homeServer == url && _homeProject == project && (!userChange || revision == _revision);
        try
        {
            var catalog = await Task.Run(() => model.Host.CreationOptions(url, project, picks).ReadData<CreationCatalogDto>());
            if (!Current() || catalog.BaseUrl.TrimEnd('/') != url.TrimEnd('/') || catalog.ProjectId != project ||
                (picks is not null && catalog.TargetServerId != picks.TargetServerId)) return;
            if (userChange)
            {
                // Grants are offered for the chosen Agent and provider. Never transfer them across a switch.
                if (draft.Catalog is { } previous && (previous.AgentId != catalog.AgentId || previous.ProfileId != catalog.ProfileId ||
                    previous.TargetServerId != catalog.TargetServerId)) draft.Groups = null;
                draft.Options = picks;
                draft.Pending = null;
            }
            draft.Catalog = catalog;
            RefreshChoices();
        }
        catch (Exception error)
        {
            if (Current() && (userChange || retry)) ShowError(error.Message);
        }
        finally
        {
            draft.LoadingCatalog = false;
            if (userChange) draft.Configuring = false;
            if (_draft == draft) RefreshButtons();
        }
    }

    private async void OnModel(object sender, RoutedEventArgs e)
    {
        var revision = _revision;
        if (_homeServer is not null)
        {
            if (_draft.Catalog is null) await LoadHomeCatalogAsync(retry: true);
            if (_draft.Catalog is not { } catalog || revision != _revision || !CanUseHost || !IsLoaded) return;
            ShowPicker(ModelPicker.BuildCreation(catalog, _draft.Options, picks =>
            {
                if (revision == _revision && _draft.Catalog == catalog) _ = LoadHomeCatalogAsync(true, picks);
            }), ModelButton);
            return;
        }
        if (_model is not { } model || _target is not { } target || Choices is not { } state) return;
        ShowPicker(ModelPicker.Build(state, value => _ = ApplyPickerAsync(revision,
            () => Task.Run(() => model.Host.SetModel(target.ServerUrl, target.SessionId, value)))), ModelButton);
    }

    private void OnApproval(object sender, RoutedEventArgs e)
    {
        if (_model is not { } model || Choices is not { } state) return;
        var revision = _revision;
        var flyout = new MenuFlyout();
        ModelPicker.AddChoices(flyout.Items, state.ApprovalModes, state.Approval, value =>
        {
            if (revision != _revision || !CanUseHost) return;
            if (_target is { } target)
                _ = ApplyPickerAsync(revision, () => Task.Run(() => model.Host.SetApproval(target.ServerUrl, target.SessionId, value)));
            else if (_draft.Catalog is { } catalog)
            {
                var picks = _draft.Options ?? new CreationOptionsDto(catalog.ProjectId, catalog.TargetServerId);
                _ = LoadHomeCatalogAsync(true, picks with { Approval = value });
            }
        });
        ShowPicker(flyout, ApprovalButton);
    }

    private void ShowPicker(MenuFlyout flyout, Button anchor)
    {
        _openPicker?.Hide();
        _openPicker = flyout;
        flyout.Closed += (_, _) => { if (_openPicker == flyout) _openPicker = null; };
        flyout.ShowAt(anchor);
    }

    private async Task ApplyPickerAsync(int revision, Func<Task<HostResponse>> update)
    {
        if (revision != _revision || !CanUseHost || _draft.Configuring || _draft.Sending) return;
        var draft = _draft;
        draft.Configuring = true;
        draft.Error = null;
        RefreshStatus();
        RefreshButtons();
        try
        {
            var result = await update();
            if (!result.Ok) draft.Error = result.Error?.Message ?? "设置未保存";
        }
        catch (Exception error)
        {
            draft.Error = error.Message;
        }
        finally
        {
            draft.Configuring = false;
            if (_draft == draft)
            {
                RefreshStatus();
                RefreshButtons();
            }
        }
    }

    public void ToggleDictation() => _ = ToggleDictationAsync();

    private void OnDictation(object sender, RoutedEventArgs e) => ToggleDictation();
    private async void OnCancelDictation(object sender, RoutedEventArgs e) => await CancelRecordingAsync();

    private async Task ToggleDictationAsync()
    {
        if (_model?.Dictation is not { } service || _voiceBusy || _draft.Sending) return;
        if (!_ownsRecording && (!CanUseHost || service.IsRecording || _pickingFiles)) return;

        var revision = _revision;
        _voiceBusy = true;
        Status.Visibility = Visibility.Collapsed;
        try
        {
            if (_ownsRecording)
            {
                RefreshRecording();
                var host = _model.Host;
                var url = ServerUrl;
                var id = _target?.SessionId;
                var wav = await Task.Run(service.StopRecordingAndGetWav);
                if (url is not null && revision == _revision && IsLoaded && CanUseHost)
                {
                    var text = await Task.Run(() =>
                    {
                        using var reader = new WaveFileReader(new MemoryStream(wav));
                        var pcm = new byte[checked((int)reader.Length)];
                        reader.ReadExactly(pcm);
                        return host.TranscribeRecording(url, id, pcm).ReadData<TranscriptionDto>().Text;
                    });
                    if (revision == _revision && IsLoaded && CanUseHost && !string.IsNullOrEmpty(text))
                    {
                        var caret = Prompt.SelectionStart;
                        Prompt.SelectedText = text;
                        _draft.IncludesDesktopOrVoiceInput = true;
                        Prompt.Select(Math.Min(caret + text.Length, Prompt.Text.Length), 0);
                    }
                }
                _ownsRecording = false;
            }
            else
            {
                // Reserve ownership before the service raises its synchronous state-change event.
                _ownsRecording = true;
                service.StartRecording();
            }
        }
        catch (Exception error)
        {
            _ownsRecording = service.IsRecording && _ownsRecording;
            if (revision == _revision && IsLoaded) ShowError(error.Message);
        }
        finally
        {
            _voiceBusy = false;
            RefreshRecording();
        }
    }

    private async Task CancelRecordingAsync()
    {
        if (!_ownsRecording || _model?.Dictation is not { } service) return;
        _ownsRecording = false;
        if (_voiceBusy)
        {
            RefreshRecording();
            return;
        }
        var revision = _revision;
        _voiceBusy = true;
        RefreshRecording();
        try { await Task.Run(service.StopRecordingAndGetWav); }
        catch (Exception error)
        {
            if (revision == _revision && IsLoaded) ShowError(error.Message);
        }
        finally
        {
            _voiceBusy = false;
            RefreshRecording();
        }
    }

    private void OnDictationStateChanged(bool recording)
    {
        if (DispatcherQueue.HasThreadAccess) RefreshRecording();
        else DispatcherQueue.TryEnqueue(() => { if (_listening) RefreshRecording(); });
    }

    private void RefreshRecording()
    {
        var recording = _ownsRecording && !_voiceBusy && _model?.Dictation.IsRecording == true;
        ToolBar.Visibility = _ownsRecording ? Visibility.Collapsed : Visibility.Visible;
        RecordingBar.Visibility = _ownsRecording ? Visibility.Visible : Visibility.Collapsed;
        FinishRecordingButton.IsEnabled = CancelRecordingButton.IsEnabled = recording && !_voiceBusy;
        RecordingText.Text = _voiceBusy && !recording ? "正在转写" : "录音中";
        if (recording)
        {
            if (!_recordingDuration.IsRunning)
            {
                _recordingDuration.Restart();
                _recordingTimer.Start();
            }
            RecordingDuration.Text = _recordingDuration.Elapsed.ToString(@"mm\:ss", CultureInfo.InvariantCulture);
        }
        else
        {
            _recordingTimer.Stop();
            _recordingDuration.Reset();
            RecordingDuration.Text = "";
        }
        RefreshButtons();
    }

    private void ShowError(string message)
    {
        _draft.Error = message;
        RefreshStatus();
    }

    private void RefreshStatus()
    {
        var message = _homeProjectAvailable ? _draft.Error : "项目不可用，请重新选择";
        Status.Text = message ?? "";
        Status.Visibility = message is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
