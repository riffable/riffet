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
    ModelPickerState? Model = null,
    ToolsPickerState? Tools = null,
    Func<string, IReadOnlyList<ComposerAttachment>, Task<HostResponse>>? Send = null,
    Func<Task<HostResponse>>? Stop = null,
    Func<ModelPickerChange, Task<HostResponse>>? SetModel = null,
    Func<string, bool, Task<HostResponse>>? SetTool = null,
    Func<byte[], Task<string?>>? Transcribe = null,
    IReadOnlyList<ModelParameterOption>? ApprovalModes = null,
    string? Approval = null,
    Func<string, Task<HostResponse>>? SetApproval = null);

public sealed partial class ComposerView : UserControl
{
    private const VirtualKey PeriodKey = (VirtualKey)0xBE;

    // Matches DICTATION_BUDGET.maxDurationMs in packages/contracts/src/budgets.ts.
    private static readonly TimeSpan RecordingLimit = TimeSpan.FromMinutes(5);

    private readonly List<ComposerAttachment> _attachments = [];
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer _recordingTimer;
    private readonly Stopwatch _recordingDuration = new();
    private AppModel? _model;
    private ConversationTarget? _target;
    private ComposerSession _session = new();
    private bool _ownsRecording;
    private MenuFlyout? _openPicker;
    private bool _listening;
    private readonly ComposerInput _input;
    private bool _sending;
    private bool _configuring;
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
            _sending = _configuring = false;
            _openPicker?.Hide();
            _ = CancelRecordingAsync();
        };
    }

    public void Bind(AppModel model)
    {
        if (ReferenceEquals(_model, model)) return;
        Unsubscribe();
        ChangeTarget(null);
        _model = model;
        RefreshChoices();
        if (IsLoaded) Subscribe();
        RefreshButtons();
    }

    internal void ChangeTarget(ConversationTarget? target)
    {
        if (_target == target) return;
        _target = target;
        _revision++;
        _openPicker?.Hide();
        _ = CancelRecordingAsync();
        _session = new();
        RefreshChoices();
        _sending = _configuring = false;
        Prompt.Text = string.Empty;
        Status.Visibility = Visibility.Collapsed;
        _attachments.Clear();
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
        _model.Dictation.RecordingChanged += OnDictationStateChanged;
    }

    private void Unsubscribe()
    {
        if (!_listening || _model is null) return;
        _listening = false;
        _model.Workbench.PropertyChanged -= OnWorkbenchChanged;
        _model.Dictation.RecordingChanged -= OnDictationStateChanged;
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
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
    private bool CanSend => CanUseHost && !IsWorking && !_sending && !_configuring
        && !_ownsRecording && !_input.IsComposing && !string.IsNullOrWhiteSpace(Prompt.Text)
        && (_attachments.Count == 0 || _session.Send is not null);
    private bool CanStop => CanUseHost && IsWorking && !_sending && _session.Stop is not null;

    private bool HasTools => _session is { Tools.HasTools: true, SetTool: not null };

    private void RefreshChoices()
    {
        ModelButton.Visibility = _session is { Model.Models.Count: > 0, SetModel: not null }
            ? Visibility.Visible : Visibility.Collapsed;
        ModelName.Text = _session.Model?.SelectedModel?.Label ?? "模型";
        ApprovalButton.Visibility = _session is { ApprovalModes.Count: > 0, SetApproval: not null }
            ? Visibility.Visible : Visibility.Collapsed;
        ApprovalName.Text = _session.ApprovalModes?.FirstOrDefault(mode => mode.Id == _session.Approval)?.Label ?? "审批方式";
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
        AttachButton.IsEnabled = CanUseHost && !_sending && !_pickingFiles && !_configuring
            && (_session.Send is not null || HasTools);
        DictationButton.IsEnabled = CanUseHost && _session.Transcribe is not null && !_voiceBusy && !_sending;
        ModelButton.IsEnabled = ApprovalButton.IsEnabled = CanUseHost && !_configuring && !_sending;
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
        if (_model is not { } model) return;
        var revision = _revision;
        var text = Prompt.Text;
        var attachments = _attachments.ToArray();
        _sending = true;
        Status.Visibility = Visibility.Collapsed;
        RefreshButtons();
        try
        {
            var result = stop ? await _session.Stop!()
                : _session.Send is { } send ? await send(text, attachments) : model.Host.SendMessage(text);
            if (revision != _revision) return;
            if (!result.Ok)
            {
                ShowError(result.Error?.Message ?? (stop ? "停止失败" : "发送失败"));
                return;
            }
            if (stop) return;

            // Retain edits made while the shared sender was accepting this draft.
            if (Prompt.Text == text) Prompt.Text = string.Empty;
            foreach (var attachment in attachments) _attachments.Remove(attachment);
            RenderAttachments();
            MessageSent?.Invoke();
        }
        catch (Exception error)
        {
            if (revision == _revision) ShowError(error.Message);
        }
        finally
        {
            if (revision == _revision)
            {
                _sending = false;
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
                if (file.Path.Length > 0 && _attachments.Any(item => item.File?.Path == file.Path)) continue;
                _attachments.Add(new(file.Name, file, null));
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
        if (_input.IsComposing || !CanUseHost || _sending || _session.Send is null) return;
        var revision = _revision;
        try
        {
            var data = Clipboard.GetContent();
            // Keep the standard editable-text paste behavior for text and mixed formats.
            if (data.Contains(StandardDataFormats.Text) || !data.Contains(StandardDataFormats.Bitmap)) return;
            e.Handled = true;
            var image = await data.GetBitmapAsync();
            if (revision != _revision || !IsLoaded) return;
            _attachments.Add(new("剪贴板图片", null, image));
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
        foreach (var attachment in _attachments)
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
                _attachments.Remove(attachment);
                RenderAttachments();
            };
            AttachmentChips.Children.Add(chip);
        }
        AttachmentBar.Visibility = _attachments.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        RefreshButtons();
    }

    private void OnModel(object sender, RoutedEventArgs e)
    {
        var revision = _revision;
        if (_session is not { Model: { } state, SetModel: { } update }) return;
        ShowPicker(ModelPicker.Build(state, change =>
            _ = ApplyPickerAsync(revision, () => update(change))), ModelButton);
    }

    private void OnApproval(object sender, RoutedEventArgs e)
    {
        if (_session is not { ApprovalModes: { Count: > 0 } modes, SetApproval: { } setApproval }) return;
        var revision = _revision;
        var flyout = new MenuFlyout();
        foreach (var mode in modes)
        {
            ModelPicker.AddChoice(flyout.Items, mode.Label, mode.Id == _session.Approval,
                () => _ = ApplyPickerAsync(revision, () => setApproval(mode.Id)));
        }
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
        if (revision != _revision || !CanUseHost || _configuring || _sending) return;
        _configuring = true;
        Status.Visibility = Visibility.Collapsed;
        RefreshButtons();
        try
        {
            var result = await update();
            if (!result.Ok && revision == _revision) ShowError(result.Error?.Message ?? "设置未保存");
        }
        catch (Exception error)
        {
            if (revision == _revision) ShowError(error.Message);
        }
        finally
        {
            if (revision == _revision)
            {
                _configuring = false;
                RefreshButtons();
            }
        }
    }

    public void ToggleDictation() => _ = ToggleDictationAsync();

    private void OnDictation(object sender, RoutedEventArgs e) => ToggleDictation();
    private async void OnCancelDictation(object sender, RoutedEventArgs e) => await CancelRecordingAsync();

    private async Task ToggleDictationAsync()
    {
        if (_model?.Dictation is not { } service || _voiceBusy || _sending) return;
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
        Status.Text = message;
        Status.Visibility = Visibility.Visible;
    }
}
