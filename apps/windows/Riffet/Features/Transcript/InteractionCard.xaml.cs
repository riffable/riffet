using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Riffet.Core.Bridge;
using Riffet.Theme;
using Riffet.Theme.Generated;

namespace Riffet.Features.Transcript;

public sealed partial class InteractionCard : UserControl
{
    private Func<InteractionDecision, Task<HostResponse>>? _respond;
    private bool _pending;
    private bool _submitting;

    public InteractionCard()
    {
        InitializeComponent();
        Card.Padding = new Thickness(Space.Md);
        Card.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.CardRadius);
        Body.Spacing = Options.Spacing = ApprovalActions.Spacing = FreeText.ColumnSpacing = Space.Sm;
        RiffetFont.BarTitle().ApplyTo(Summary);
        RiffetFont.Label().ApplyTo(Status);
    }

    public void Bind(ApprovalCardRow row, Func<InteractionDecision, Task<HostResponse>>? respond)
    {
        _respond = respond;
        Options.Children.Clear();
        Status.Visibility = Visibility.Collapsed;
        _pending = row.IsPending;
        Answer.Text = "";
        FreeText.Visibility = row.Kind == InteractionKind.AskUser && row.AllowsFreeText && _pending
            ? Visibility.Visible : Visibility.Collapsed;
        Summary.Text = row.Summary;
        Details.Child = string.IsNullOrWhiteSpace(row.Details) ? null : TranscriptView.Disclosure("详情", () =>
        {
            var text = ProseBlockRenderer.PlainText(row.Details);
            RiffetFont.Code().ApplyTo(text);
            return new ScrollViewer { MaxHeight = 288, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = text };
        });
        Details.Visibility = Details.Child is null ? Visibility.Collapsed : Visibility.Visible;
        ApprovalActions.Visibility = row.Kind == InteractionKind.Approval && _pending
            ? Visibility.Visible : Visibility.Collapsed;
        if (row.Kind == InteractionKind.AskUser && _pending && row.Options is { } options)
        {
            foreach (var option in options)
            {
                var label = new TextBlock { Text = option.Label, TextWrapping = TextWrapping.Wrap };
                RiffetFont.Label().ApplyTo(label);
                var button = new Button
                {
                    Content = label,
                    HorizontalAlignment = HorizontalAlignment.Stretch,
                    HorizontalContentAlignment = HorizontalAlignment.Left,
                    Padding = new Thickness(Space.Md, Space.Sm, Space.Md, Space.Sm),
                    Background = ThemeManager.Brush("RiffetBgElevatedBrush"),
                    Style = (Style)Application.Current.Resources["RiffetButtonBaseStyle"],
                };
                AutomationProperties.SetName(button, option.Label);
                button.Click += async (_, _) => await RespondAsync(new(InteractionAction.Answer, option.Id));
                Options.Children.Add(button);
            }
        }
        SyncActions();
        if (_pending && respond is null) ShowStatus("请在 Web 中处理");
    }

    private async void OnApprove(object sender, RoutedEventArgs e) =>
        await RespondAsync(new(InteractionAction.Approve));

    private async void OnReject(object sender, RoutedEventArgs e) =>
        await RespondAsync(new(InteractionAction.Reject));

    private void OnAnswerChanged(object sender, TextChangedEventArgs e) => SyncActions();

    private async void OnAnswer(object sender, RoutedEventArgs e)
    {
        var text = Answer.Text.Trim();
        if (text.Length > 0) await RespondAsync(new(InteractionAction.Answer, AnswerText: text));
    }

    private async Task RespondAsync(InteractionDecision decision)
    {
        if (!_pending || _submitting || _respond is null) return;
        _submitting = true;
        Status.Visibility = Visibility.Collapsed;
        SyncActions();
        try
        {
            var response = await _respond(decision);
            if (response.Ok)
            {
                _pending = false;
                ShowStatus("已提交");
            }
            else
            {
                ShowStatus(response.Error?.Message ?? "提交失败");
            }
        }
        catch (Exception error)
        {
            ShowStatus(error.Message);
        }
        finally
        {
            _submitting = false;
            SyncActions();
        }
    }

    private void SyncActions()
    {
        var enabled = _pending && !_submitting && _respond is not null;
        foreach (var button in ApprovalActions.Children.OfType<Button>()) button.IsEnabled = enabled;
        foreach (var button in Options.Children.OfType<Button>()) button.IsEnabled = enabled;
        Answer.IsEnabled = enabled;
        AnswerButton.IsEnabled = enabled && !string.IsNullOrWhiteSpace(Answer.Text);
    }

    private void ShowStatus(string message)
    {
        Status.Text = message;
        Status.Visibility = Visibility.Visible;
    }
}
