using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Riffet.Theme.Generated;
using FontSizeToken = Riffet.Theme.Generated.FontSize;

namespace Riffet.Theme.Controls;

public enum NoticeTone
{
    Neutral,
    Warning,
    Danger,
}

public sealed class NoticeBar : UserControl
{
    private const double TintedMinHeight = 38;

    public static readonly DependencyProperty MessageProperty = DependencyProperty.Register(
        nameof(Message), typeof(string), typeof(NoticeBar),
        new PropertyMetadata(string.Empty, (sender, _) => ((NoticeBar)sender).UpdateMessage()));

    public static readonly DependencyProperty ToneProperty = DependencyProperty.Register(
        nameof(Tone), typeof(NoticeTone), typeof(NoticeBar),
        new PropertyMetadata(NoticeTone.Neutral, (sender, _) => ((NoticeBar)sender).UpdateTone()));

    public static readonly DependencyProperty ActionTextProperty = DependencyProperty.Register(
        nameof(ActionText), typeof(string), typeof(NoticeBar),
        new PropertyMetadata(string.Empty, (sender, _) => ((NoticeBar)sender).UpdateAction()));

    public static readonly DependencyProperty IsDismissibleProperty = DependencyProperty.Register(
        nameof(IsDismissible), typeof(bool), typeof(NoticeBar),
        new PropertyMetadata(false, (sender, _) => ((NoticeBar)sender).UpdateAction()));

    private readonly TextBlock _message = new()
    {
        TextWrapping = TextWrapping.Wrap,
        VerticalAlignment = VerticalAlignment.Center,
    };
    private readonly FontIcon _icon = new()
    {
        FontFamily = new FontFamily(IconGlyphs.FontFamily),
        FontSize = FontSizeToken.Xs,
        VerticalAlignment = VerticalAlignment.Center,
    };
    private readonly Button _action;
    private readonly Button _dismiss;
    private readonly StackPanel _actions;
    private readonly Border _surface;

    public NoticeBar()
    {
        var resources = Application.Current.Resources;
        RiffetFont.Label().ApplyTo(_message);
        _message.Foreground = ThemeManager.Brush("RiffetFg2Brush");
        AutomationProperties.SetAccessibilityView(_icon, AccessibilityView.Raw);

        _action = new Button { Style = (Style)resources["RiffetChipButtonStyle"] };
        _action.Click += (_, args) => ActionInvoked?.Invoke(this, args);

        _dismiss = new Button
        {
            Style = (Style)resources["RiffetIconButtonStyle"],
            Content = new FontIcon
            {
                FontFamily = new FontFamily(IconGlyphs.FontFamily),
                Glyph = IconGlyphs.Close,
                FontSize = FontSizeToken.Sm,
            },
        };
        const string dismissLabel = "关闭";
        AutomationProperties.SetName(_dismiss, dismissLabel);
        ToolTipService.SetToolTip(_dismiss, dismissLabel);
        _dismiss.Click += (_, args) =>
        {
            Visibility = Visibility.Collapsed;
            Dismissed?.Invoke(this, args);
        };

        _actions = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = Space.Xs,
            VerticalAlignment = VerticalAlignment.Center,
        };
        _actions.Children.Add(_action);
        _actions.Children.Add(_dismiss);

        var row = new Grid { ColumnSpacing = Space.Sm };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        Grid.SetColumn(_message, 1);
        Grid.SetColumn(_actions, 2);
        row.Children.Add(_icon);
        row.Children.Add(_message);
        row.Children.Add(_actions);

        _surface = new Border
        {
            Child = row,
            CornerRadius = new CornerRadius(InterfaceStyles.Riffet.CardRadius),
            BorderBrush = ThemeManager.Brush("RiffetLineBrush"),
        };
        Content = _surface;
        IsTabStop = false;
        UpdateTone();
        UpdateAction();
    }

    public string Message
    {
        get => (string?)GetValue(MessageProperty) ?? string.Empty;
        set => SetValue(MessageProperty, value);
    }

    public NoticeTone Tone
    {
        get => (NoticeTone)GetValue(ToneProperty);
        set => SetValue(ToneProperty, value);
    }

    public string ActionText
    {
        get => (string?)GetValue(ActionTextProperty) ?? string.Empty;
        set => SetValue(ActionTextProperty, value);
    }

    public bool IsDismissible
    {
        get => (bool)GetValue(IsDismissibleProperty);
        set => SetValue(IsDismissibleProperty, value);
    }

    public event RoutedEventHandler? ActionInvoked;
    public event RoutedEventHandler? Dismissed;

    private void UpdateMessage()
    {
        _message.Text = Message;
        if (IsLoaded && Visibility == Visibility.Visible)
        {
            FrameworkElementAutomationPeer.CreatePeerForElement(_message)?
                .RaiseAutomationEvent(AutomationEvents.LiveRegionChanged);
        }
    }

    private void UpdateAction()
    {
        _action.Content = ActionText;
        _action.Visibility = string.IsNullOrWhiteSpace(ActionText) ? Visibility.Collapsed : Visibility.Visible;
        _dismiss.Visibility = IsDismissible ? Visibility.Visible : Visibility.Collapsed;
        _actions.Visibility = IsDismissible || _action.Visibility == Visibility.Visible
            ? Visibility.Visible
            : Visibility.Collapsed;
    }

    private void UpdateTone()
    {
        var (glyph, foreground, background) = Tone switch
        {
            NoticeTone.Warning => (IconGlyphs.Warning, "RiffetWarningBrush", "RiffetWarningSoftBrush"),
            NoticeTone.Danger => (IconGlyphs.Error, "RiffetDangerBrush", "RiffetDangerSoftBrush"),
            _ => (IconGlyphs.Info, "RiffetFg3Brush", null),
        };

        _icon.Glyph = glyph;
        _icon.Foreground = ThemeManager.Brush(foreground);
        _surface.Background = background is null ? null : ThemeManager.Brush(background);
        _surface.BorderThickness = new Thickness(background is null ? 0 : 1);
        _surface.Padding = background is null
            ? new Thickness(0, Space.Xxs, 0, Space.Xxs)
            : new Thickness(Space.Md, Space.Sm, Space.Md, Space.Sm);
        _surface.MinHeight = background is null ? Space.Xl : TintedMinHeight;
        AutomationProperties.SetLiveSetting(_message,
            Tone == NoticeTone.Danger ? AutomationLiveSetting.Assertive : AutomationLiveSetting.Polite);
    }
}
