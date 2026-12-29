using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Riffet.Core.Bridge;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.System;
using Windows.UI.Core;

namespace Riffet.Features.Transcript;

public sealed partial class InteractionCard : UserControl
{
    private AppModel _model = null!;
    private InteractionRequestDto _request = null!;
    private readonly HashSet<string> _selected = [];
    private readonly List<(Button Button, RiffetIcon Tick)> _options = [];
    private readonly List<(Button Button, InteractionActionDto Action)> _actions = [];
    private bool _online;
    private bool _busy;
    private bool _accepted;
    private string? _preview;
    internal InteractionKey Key => _request.Key;

    public InteractionCard()
    {
        InitializeComponent();
        Card.Padding = new Thickness(Space.Md, Space.Sm + Space.Xxs, Space.Md, Space.Sm + Space.Xxs);
        Card.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.CardRadius);
        Body.Spacing = Options.Spacing = Actions.RowSpacing = Actions.ColumnSpacing = Heading.ColumnSpacing = Space.Sm;
        Details.Padding = Preview.Padding = new Thickness(Space.Sm);
        Details.CornerRadius = Preview.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ContainerRadius);
        RiffetFont.BarTitle().ApplyTo(Summary);
        RiffetFont.Label().ApplyTo(Status);
        RiffetFont.Caption().ApplyTo(Progress);
        RiffetFont.Caption().ApplyTo(Shortcut);
        GotFocus += (_, _) => Shortcut.Visibility = !string.IsNullOrEmpty(Shortcut.Text) &&
            Answer.FocusState == FocusState.Unfocused ? Visibility.Visible : Visibility.Collapsed;
        LostFocus += (_, _) => Shortcut.Visibility = Visibility.Collapsed;
    }

    internal void Bind(AppModel model, InteractionRequestDto request)
    {
        _model = model;
        _request = request;
        Summary.Text = string.IsNullOrWhiteSpace(request.Title) ? "需要回答" : request.Title;
        ToolTipService.SetToolTip(Summary, Summary.Text);
        if (request.QuestionCount is > 1 && request.QuestionIndex is { } index)
            Progress.Text = $"{index} / {request.QuestionCount}";
        var hints = new List<string>();
        if (request.Options.Count > 1) hints.Add($"1–{Math.Min(9, request.Options.Count)} 选择");
        if (request.Actions.Any(action => action.Decline)) hints.Add("Esc 拒绝");
        Shortcut.Text = string.Join("  ", hints);
        var body = new List<string>();
        if (!string.IsNullOrWhiteSpace(request.Message)) body.Add(request.Message);
        foreach (var action in request.Actions)
            if (!string.IsNullOrWhiteSpace(action.Detail)) body.Add($"{action.Label}\n{action.Detail}");
        SetDetails(Details, string.Join("\n\n", body));
        if (request.Options.Count > 0) OptionScroller.Visibility = Visibility.Visible;
        foreach (var option in request.Options) AddOption(option);
        if (request.AllowOther)
        {
            Answer.Visibility = Visibility.Visible;
            Answer.PlaceholderText = request.Options.Count == 0 ? "回答" : "其他回答";
            Answer.MaxLength = request.Source == "native" ? 2000 : 0;
            Answer.Text = request.OtherText ?? "";
        }
        var stacked = request.Actions.Count > 3 || request.Actions.Any(item => !string.IsNullOrEmpty(item.Detail));
        foreach (var action in request.Actions) AddAction(action, stacked);
        if (request.Actions.Count == 0) ShowStatus("请在终端中处理");
        SyncActions();
    }

    private static void SetDetails(Border container, string? content, bool preview = false)
    {
        if (string.IsNullOrWhiteSpace(content))
        {
            container.Child = null;
            container.Visibility = Visibility.Collapsed;
            return;
        }
        var text = ProseBlockRenderer.PlainText(content);
        RiffetFont.Code().ApplyTo(text);
        if (preview) text.TextWrapping = TextWrapping.NoWrap;
        container.Child = new ScrollViewer
        {
            MaxHeight = 288,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollMode = preview ? ScrollMode.Enabled : ScrollMode.Disabled,
            HorizontalScrollBarVisibility = preview ? ScrollBarVisibility.Auto : ScrollBarVisibility.Disabled,
            Content = text,
        };
        container.Visibility = Visibility.Visible;
    }

    internal void FocusEditor()
    {
        if (_options.Count > 0) _options[0].Button.Focus(FocusState.Programmatic);
        else if (_request.AllowOther) Answer.Focus(FocusState.Programmatic);
        else _actions.FirstOrDefault().Button?.Focus(FocusState.Programmatic);
    }

    internal void SetConnected(bool online)
    {
        _online = online;
        SyncActions();
    }

    private void AddOption(InteractionOptionDto option)
    {
        if (option.Selected) _selected.Add(option.Id);
        var title = new TextBlock { Text = option.Label, TextWrapping = TextWrapping.Wrap };
        RiffetFont.BarTitle().ApplyTo(title);
        var label = new StackPanel { Spacing = Space.Xxs, Children = { title } };
        if (!string.IsNullOrWhiteSpace(option.Description))
        {
            var description = new TextBlock { Text = option.Description, TextWrapping = TextWrapping.Wrap };
            RiffetFont.Caption().ApplyTo(description);
            label.Children.Add(description);
        }
        var tick = new RiffetIcon { NameKey = "Check", Width = Space.Lg, Height = Space.Lg, VerticalAlignment = VerticalAlignment.Top };
        var grid = new Grid { ColumnSpacing = Space.Sm };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition());
        Grid.SetColumn(label, 1);
        grid.Children.Add(tick);
        grid.Children.Add(label);
        var button = new Button
        {
            Content = grid,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Padding = new Thickness(Space.Md, Space.Sm, Space.Md, Space.Sm),
            MinHeight = Space.Xxl + Space.Xs,
        };
        AutomationProperties.SetName(button, option.Label);
        if (option.Description is not null) AutomationProperties.SetHelpText(button, option.Description);
        button.Click += (_, _) => SelectOption(option);
        button.GotFocus += (_, _) => SetPreview(option.Preview);
        Options.Children.Add(button);
        _options.Add((button, tick));
    }

    private void SetPreview(string? content)
    {
        if (_preview == content) return;
        _preview = content;
        SetDetails(Preview, content, preview: true);
    }

    private void SelectOption(InteractionOptionDto option)
    {
        if (!_request.Multiple)
        {
            Answer.Text = "";
            _selected.Clear();
        }
        if (!_selected.Add(option.Id)) _selected.Remove(option.Id);
        SetPreview(option.Preview);
        SyncActions();
    }

    private void AddAction(InteractionActionDto action, bool stacked)
    {
        var label = string.IsNullOrWhiteSpace(action.Label) ? "提交" : action.Label;
        var style = action.Tone switch
        {
            "primary" => "RiffetPrimaryButtonStyle",
            "danger" => "RiffetDangerButtonStyle",
            _ => "RiffetSubtleButtonStyle",
        };
        var button = new Button
        {
            Content = new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center },
            Style = (Style)Application.Current.Resources[style],
            HorizontalAlignment = HorizontalAlignment.Stretch,
            Padding = new Thickness(Space.Sm, Space.Xs, Space.Sm, Space.Xs),
        };
        AutomationProperties.SetName(button, label);
        if (stacked)
        {
            Grid.SetRow(button, Actions.RowDefinitions.Count);
            Actions.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        }
        else
        {
            Grid.SetColumn(button, Actions.ColumnDefinitions.Count);
            Actions.ColumnDefinitions.Add(new ColumnDefinition());
        }
        button.Click += async (_, _) => await SubmitAsync(action);
        _actions.Add((button, action));
        Actions.Children.Add(button);
    }

    private void OnAnswerChanged(object sender, TextChangedEventArgs e)
    {
        if (_request is null || _busy) return;
        if (!_request.Multiple && !string.IsNullOrWhiteSpace(Answer.Text))
        {
            _selected.Clear();
            SetPreview(null);
        }
        SyncActions();
    }

    private async void OnPreviewKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (_busy || _accepted || !_online || Answer.FocusState != FocusState.Unfocused || e.KeyStatus.WasKeyDown) return;
        foreach (var modifier in new[] { VirtualKey.Control, VirtualKey.Menu, VirtualKey.Shift })
            if ((InputKeyboardSource.GetKeyStateForCurrentThread(modifier) & CoreVirtualKeyStates.Down) != 0) return;
        var index = (int)e.Key - (int)VirtualKey.Number1;
        if (index >= 0 && index < Math.Min(9, _options.Count))
        {
            e.Handled = true;
            _options[index].Button.Focus(FocusState.Keyboard);
            SelectOption(_request.Options[index]);
        }
        else if (e.Key == VirtualKey.Escape && _request.Actions.FirstOrDefault(action => action.Decline) is { } decline)
        {
            e.Handled = true;
            await SubmitAsync(decline);
        }
    }

    private async Task SubmitAsync(InteractionActionDto action)
    {
        if (!_online || _busy || _accepted || !IsLoaded) return;
        var ids = action.Selecting ? _request.Options.Where(option => _selected.Contains(option.Id)).Select(option => option.Id).ToArray() : [];
        var text = action.Selecting && !string.IsNullOrWhiteSpace(Answer.Text) ? Answer.Text : null;
        _busy = true;
        SyncActions();
        try
        {
            var response = await _model.WorkbenchFor(_request.SessionId).Responses.SubmitAsync(_model, _request, action, ids, text);
            _accepted = response.Ok;
            ShowStatus(response.Ok ? "已提交" : response.Error?.Message ?? "提交失败");
        }
        catch (Exception error) { ShowStatus(error.Message); }
        finally
        {
            _busy = false;
            SyncActions();
        }
    }

    private void SyncActions()
    {
        var enabled = !_accepted && !_busy && _online;
        var text = !string.IsNullOrWhiteSpace(Answer.Text);
        for (var i = 0; i < _options.Count; i++)
        {
            var (button, tick) = _options[i];
            var option = _request.Options[i];
            var selected = _selected.Contains(option.Id);
            tick.Opacity = selected ? 1 : 0;
            button.IsEnabled = enabled;
            button.Style = (Style)Application.Current.Resources[selected ? "RiffetPrimaryButtonStyle" : "RiffetSubtleButtonStyle"];
            AutomationProperties.SetItemStatus(button, selected ? "已选择" : "未选择");
            if (selected && _preview is null) SetPreview(option.Preview);
        }
        Answer.IsEnabled = enabled;
        foreach (var (button, action) in _actions)
            button.IsEnabled = enabled && (!action.Selecting || text || (_selected.Count > 0 && !_request.OtherLocked));
        if (_busy) ShowStatus("正在提交");
        else if (!_online && !_accepted) ShowStatus("重连后提交");
        else if (Status.Text == "重连后提交") Status.Visibility = Visibility.Collapsed;
    }

    private void ShowStatus(string message)
    {
        Status.Text = message;
        Status.Visibility = Visibility.Visible;
    }
}
