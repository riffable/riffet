using System.Collections.Specialized;
using System.ComponentModel;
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

public sealed record ComposerAttachment(string Name, StorageFile? File, RandomAccessStreamReference? Image);

public sealed record ComposerSession(
    ToolsPickerState? Tools = null,
    Func<string, IReadOnlyList<ComposerAttachment>, Task<HostResponse>>? Send = null,
    Func<string, bool, Task<HostResponse>>? SetTool = null,
    Func<byte[], Task<string?>>? Transcribe = null);

public sealed partial class ComposerView : UserControl
{
    private const VirtualKey PeriodKey = (VirtualKey)0xBE;

    // Matches DICTATION_BUDGET.maxDurationMs in packages/contracts/src/budgets.ts.
    private static readonly TimeSpan RecordingLimit = TimeSpan.FromMinutes(5);

    // Acknowledgements belong to the draft that was sent, even if its tab was
    // closed and another tab was subsequently opened for the same session.
    private sealed class Draft
    {
        internal string Text = "";
        internal string? Error;
        internal bool Sending;
        internal bool Configuring;
        internal List<ComposerAttachment> Attachments { get; } = [];
    }

    private readonly Dictionary<ConversationTarget, Draft> _drafts = [];
    private Draft _draft = new();
    private List<ComposerAttachment> Attachments => _draft.Attachments;
    private ComposerStateDto? Choices => _model?.Workbench.LatestComposer is { } state &&
        _target?.SessionId == state.SessionId ? state : null;
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer _recordingTimer;
    private readonly Stopwatch _recordingDuration = new();
    private AppModel? _model;
    private ConversationTarget? _target;
    private ComposerSession _session = new();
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
        Prompt.FontSize = TypeSize.Base;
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

    public void Bind(AppModel model)
    {
        if (ReferenceEquals(_model, model)) return;
        Unsubscribe();
        ChangeTarget(null);
        _drafts.Clear();
        _model = model;
        RefreshChoices();
        if (IsLoaded) Subscribe();
        RefreshButtons();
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
        _session = new();
        RefreshChoices();
        Prompt.Text = _draft.Text;
        Prompt.Select(Prompt.Text.Length, 0);
        RefreshStatus();
        RenderAttachments();
        RefreshButtons();
    }

    internal void ApplySession(ComposerSession session)
    {
        _session = session;
        RefreshChoices();
        RefreshButtons();
    }

    public event Action? MessageSent;

    private void Subscribe()
    {
        if (_listening || _model is null) return;
        _listening = true;
        _model.Workbench.PropertyChanged += OnWorkbenchChanged;
        _model.Workbench.OpenTabs.CollectionChanged += OnTabsChanged;
        PruneDrafts();
        RefreshChoices();
        RefreshButtons();
        _model.Dictation.RecordingChanged += OnDictationStateChanged;
    }

    private void Unsubscribe()
    {
        if (!_listening || _model is null) return;
        _listening = false;
        _model.Workbench.PropertyChanged -= OnWorkbenchChanged;
        _model.Workbench.OpenTabs.CollectionChanged -= OnTabsChanged;
        _model.Dictation.RecordingChanged -= OnDictationStateChanged;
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
            if (key.ServerUrl != model.Workbench.CurrentServer?.BaseUrl || !model.Workbench.KeepsDraft(key.SessionId))
                _drafts.Remove(key);
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(WorkbenchState.LatestComposer))
        {
            _openPicker?.Hide();
            RefreshChoices();
            RefreshButtons();
        }
        if (e.PropertyName is nameof(WorkbenchState.IsWorking) or nameof(WorkbenchState.IsConnected)
            or nameof(WorkbenchState.SelectedSessionId) or nameof(WorkbenchState.CurrentServer))
        {
            RefreshButtons();
        }
    }

    private bool IsWorking => _model?.Workbench.IsWorking == true;
    private bool HasTarget => _model is { } model && _target is { } target
        && model.Workbench.CurrentServer?.BaseUrl == target.ServerUrl
        && model.Workbench.SelectedSessionId == target.SessionId;
    private bool CanUseHost => HasTarget && _model?.Workbench.IsConnected == true;
    private bool CanSend => CanUseHost && !IsWorking && !_draft.Sending && !_draft.Configuring
        && !_ownsRecording && !_input.IsComposing && !string.IsNullOrWhiteSpace(Prompt.Text)
        && (Attachments.Count == 0 || _session.Send is not null);
    private bool CanStop => CanUseHost && IsWorking && !_draft.Sending && Choices?.CanStop == true;

    private bool HasTools => _session is { Tools.HasTools: true, SetTool: not null };

    private void RefreshChoices()
    {
        var choices = Choices;
        ModelButton.Visibility = choices is { Models.Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        ModelName.Text = choices?.Models.FirstOrDefault(model => model.Id == choices.ModelId)?.Label ?? "模型";
        ApprovalButton.Visibility = choices is { ApprovalModes.Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        ApprovalName.Text = choices?.ApprovalModes.FirstOrDefault(mode => mode.Id == choices.Approval)?.Label ?? "审批方式";
        AttachButton.Visibility = _session.Send is not null || HasTools ? Visibility.Visible : Visibility.Collapsed;
        DictationButton.Visibility = _session.Transcribe is not null ? Visibility.Visible : Visibility.Collapsed;
        AutomationProperties.SetName(ApprovalButton, ApprovalName.Text);
        AutomationProperties.SetName(ModelButton, ModelName.Text);
        var addLabel = HasTools ? (_session.Send is null ? "工具" : "附件与工具") : "添加附件";
        AutomationProperties.SetName(AttachButton, addLabel);
        ToolTipService.SetToolTip(AttachButton, addLabel);
    }

    private void RefreshButtons()
    {
        SendButton.IsEnabled = IsWorking ? CanStop : CanSend;
        SendIcon.NameKey = IsWorking ? "Square" : "ArrowUp";
        AutomationProperties.SetName(SendButton, IsWorking ? "停止" : "发送");
        ToolTipService.SetToolTip(SendButton, IsWorking ? "停止 (Ctrl+.)" : "发送 (Enter)");
        AttachButton.IsEnabled = CanUseHost && !_draft.Sending && !_pickingFiles && !_draft.Configuring
            && (_session.Send is not null || HasTools);
        DictationButton.IsEnabled = CanUseHost && _session.Transcribe is not null && !_voiceBusy && !_draft.Sending;
        ModelButton.IsEnabled = ApprovalButton.IsEnabled = CanUseHost && !_draft.Configuring && !_draft.Sending;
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

    private void OnPromptChanged(object sender, TextChangedEventArgs e) => RefreshButtons();

    private async void OnSendOrStop(object sender, RoutedEventArgs e)
    {
        if (IsWorking ? CanStop : CanSend) await SubmitAsync(IsWorking);
    }

    private async Task SubmitAsync(bool stop)
    {
        if (_model is not { } model || _target is not { } target) return;
        var draft = _draft;
        var text = draft.Text = Prompt.Text;
        var attachments = draft.Attachments.ToArray();
        draft.Sending = true;
        draft.Error = null;
        RefreshStatus();
        RefreshButtons();
        try
        {
            var result = stop ? await Task.Run(() => model.Host.StopSession(target.ServerUrl, target.SessionId))
                : _session.Send is { } send ? await send(text, attachments)
                : await Task.Run(() => model.Host.SendMessage(target.ServerUrl, target.SessionId, text));
            if (!result.Ok)
            {
                draft.Error = result.Error?.Message ?? (stop ? "停止失败" : "发送失败");
                return;
            }
            if (stop) return;

            if (_draft == draft) draft.Text = Prompt.Text;
            if (draft.Text == text) draft.Text = "";
            foreach (var attachment in attachments) draft.Attachments.Remove(attachment);
            if (_draft == draft)
            {
                if (Prompt.Text != draft.Text) Prompt.Text = draft.Text;
                RenderAttachments();
                MessageSent?.Invoke();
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
        if (_session is not { Tools: { HasTools: true } tools, SetTool: { } update })
        {
            OnAttach(sender, e);
            return;
        }
        var revision = _revision;
        var menu = ToolsPicker.Build(tools, (id, enabled) =>
            _ = ApplyPickerAsync(revision, () => update(id, enabled)));
        if (_session.Send is not null)
        {
            var attach = new MenuFlyoutItem { Text = "添加附件" };
            attach.Click += OnAttach;
            menu.Items.Insert(0, attach);
            menu.Items.Insert(1, new MenuFlyoutSeparator());
        }
        ShowPicker(menu, AttachButton);
    }

    private async void OnAttach(object sender, RoutedEventArgs e)
    {
        if (!AttachButton.IsEnabled || _session.Send is null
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
                if (file.Path.Length > 0 && Attachments.Any(item => item.File?.Path == file.Path)) continue;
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
        if (_input.IsComposing || !CanUseHost || _draft.Sending || _session.Send is null) return;
        var revision = _revision;
        try
        {
            var data = Clipboard.GetContent();
            // Keep the standard editable-text paste behavior for text and mixed formats.
            if (data.Contains(StandardDataFormats.Text) || !data.Contains(StandardDataFormats.Bitmap)) return;
            e.Handled = true;
            var image = await data.GetBitmapAsync();
            if (revision != _revision || !IsLoaded) return;
            Attachments.Add(new("剪贴板图片", null, image));
            RenderAttachments();
        }
        catch (Exception error)
        {
            if (revision == _revision) ShowError(error.Message);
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
                Attachments.Remove(attachment);
                RenderAttachments();
            };
            AttachmentChips.Children.Add(chip);
        }
        AttachmentBar.Visibility = Attachments.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        RefreshButtons();
    }

    private void OnModel(object sender, RoutedEventArgs e)
    {
        if (_model is not { } model || _target is not { } target || Choices is not { } state) return;
        var revision = _revision;
        ShowPicker(ModelPicker.Build(state, value => _ = ApplyPickerAsync(revision,
            () => Task.Run(() => model.Host.SetModel(target.ServerUrl, target.SessionId, value)))), ModelButton);
    }

    private void OnApproval(object sender, RoutedEventArgs e)
    {
        if (_model is not { } model || _target is not { } target || Choices is not { } state) return;
        var revision = _revision;
        var flyout = new MenuFlyout();
        ModelPicker.AddChoices(flyout.Items, state.ApprovalModes, state.Approval, value =>
            _ = ApplyPickerAsync(revision, () => Task.Run(() =>
                model.Host.SetApproval(target.ServerUrl, target.SessionId, value))));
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
        if (!_ownsRecording && (!CanUseHost || _session.Transcribe is null || service.IsRecording)) return;

        var revision = _revision;
        _voiceBusy = true;
        Status.Visibility = Visibility.Collapsed;
        try
        {
            if (_ownsRecording)
            {
                RefreshRecording();
                var transcribe = _session.Transcribe;
                var wav = await Task.Run(service.StopRecordingAndGetWav);
                if (transcribe is not null && wav.Length > 0 && revision == _revision && IsLoaded)
                {
                    var text = await transcribe(wav);
                    if (revision == _revision && IsLoaded && !string.IsNullOrEmpty(text))
                    {
                        var caret = Prompt.SelectionStart;
                        Prompt.SelectedText = text;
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
        Status.Text = _draft.Error ?? "";
        Status.Visibility = _draft.Error is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
