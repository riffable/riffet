using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Markup;

namespace Riffet.Theme.Controls;

[ContentProperty(Name = nameof(Header))]
public sealed class RiffetSwitch : UserControl
{
    public static readonly DependencyProperty IsOnProperty = DependencyProperty.Register(
        nameof(IsOn), typeof(bool), typeof(RiffetSwitch), new PropertyMetadata(false));

    public static readonly DependencyProperty HeaderProperty = DependencyProperty.Register(
        nameof(Header), typeof(object), typeof(RiffetSwitch), new PropertyMetadata(null));

    public RiffetSwitch()
    {
        var label = RiffetFont.Label();
        var toggle = new ToggleSwitch
        {
            FontFamily = label.Family,
            FontSize = label.Size,
            OnContent = null,
            OffContent = null,
            MinWidth = 0,
            UseSystemFocusVisuals = true,
        };

        var resources = toggle.Resources;
        resources["ToggleSwitchHeaderForeground"] = ThemeManager.Brush("RiffetFgBrush");
        resources["ToggleSwitchFillOn"] = ThemeManager.Brush("RiffetPrimaryBrush");
        resources["ToggleSwitchFillOnPointerOver"] = ThemeManager.Brush("RiffetPrimaryHoverBrush");
        resources["ToggleSwitchFillOnPressed"] = ThemeManager.Brush("RiffetPrimaryHoverBrush");
        resources["ToggleSwitchStrokeOn"] = ThemeManager.Brush("RiffetPrimaryBrush");
        resources["ToggleSwitchStrokeOnPointerOver"] = ThemeManager.Brush("RiffetPrimaryHoverBrush");
        resources["ToggleSwitchStrokeOnPressed"] = ThemeManager.Brush("RiffetPrimaryHoverBrush");
        resources["ToggleSwitchKnobFillOn"] = ThemeManager.Brush("RiffetPrimaryFgBrush");
        resources["ToggleSwitchKnobFillOnPointerOver"] = ThemeManager.Brush("RiffetPrimaryFgBrush");
        resources["ToggleSwitchKnobFillOnPressed"] = ThemeManager.Brush("RiffetPrimaryFgBrush");

        toggle.SetBinding(ToggleSwitch.HeaderProperty, new Binding
        {
            Source = this,
            Path = new PropertyPath(nameof(Header)),
        });
        toggle.SetBinding(ToggleSwitch.IsOnProperty, new Binding
        {
            Source = this,
            Path = new PropertyPath(nameof(IsOn)),
            Mode = BindingMode.TwoWay,
        });
        toggle.Toggled += (_, args) => Toggled?.Invoke(this, args);

        Content = toggle;
        IsTabStop = false;
    }

    public bool IsOn
    {
        get => (bool)GetValue(IsOnProperty);
        set => SetValue(IsOnProperty, value);
    }

    public object? Header
    {
        get => GetValue(HeaderProperty);
        set => SetValue(HeaderProperty, value);
    }

    public event RoutedEventHandler? Toggled;
}
