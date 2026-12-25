using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Theme.Generated;

namespace Riffet.Theme.Controls;

public enum StatusBadgeTone
{
    Neutral,
    Accent,
    Success,
    Warning,
    Danger,
}

public sealed class StatusBadge : UserControl
{
    public static readonly DependencyProperty TextProperty = DependencyProperty.Register(
        nameof(Text), typeof(string), typeof(StatusBadge),
        new PropertyMetadata(string.Empty, (sender, args) =>
            ((StatusBadge)sender)._label.Text = (string?)args.NewValue ?? string.Empty));

    public static readonly DependencyProperty ToneProperty = DependencyProperty.Register(
        nameof(Tone), typeof(StatusBadgeTone), typeof(StatusBadge),
        new PropertyMetadata(StatusBadgeTone.Neutral, (sender, _) => ((StatusBadge)sender).UpdateTone()));

    private readonly TextBlock _label = new() { VerticalAlignment = VerticalAlignment.Center };
    private readonly Border _border;

    public StatusBadge()
    {
        RiffetFont.Footnote().ApplyTo(_label);
        _label.FontWeight = FontWeights.Medium;
        _border = new Border
        {
            Child = _label,
            HorizontalAlignment = HorizontalAlignment.Left,
            CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
            Padding = new Thickness(Space.Sm, Space.Xxs, Space.Sm, Space.Xxs),
        };
        Content = _border;
        IsTabStop = false;
        UpdateTone();
    }

    public string Text
    {
        get => (string?)GetValue(TextProperty) ?? string.Empty;
        set => SetValue(TextProperty, value);
    }

    public StatusBadgeTone Tone
    {
        get => (StatusBadgeTone)GetValue(ToneProperty);
        set => SetValue(ToneProperty, value);
    }

    private void UpdateTone()
    {
        var (background, foreground) = Tone switch
        {
            StatusBadgeTone.Accent => ("RiffetAccentSoftBrush", "RiffetAccentBrush"),
            StatusBadgeTone.Success => ("RiffetSuccessSoftBrush", "RiffetSuccessBrush"),
            StatusBadgeTone.Warning => ("RiffetWarningSoftBrush", "RiffetWarningBrush"),
            StatusBadgeTone.Danger => ("RiffetDangerSoftBrush", "RiffetDangerBrush"),
            _ => ("RiffetBgMutedBrush", "RiffetFg2Brush"),
        };

        _border.Background = ThemeManager.Brush(background);
        _label.Foreground = ThemeManager.Brush(foreground);
    }
}
