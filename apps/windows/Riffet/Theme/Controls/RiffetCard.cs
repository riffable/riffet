using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Theme.Generated;

namespace Riffet.Theme.Controls;

public sealed class RiffetCard : ContentControl
{
    public RiffetCard()
    {
        Template = (ControlTemplate)Application.Current.Resources["RiffetCardTemplate"];
        Background = ThemeManager.Brush("RiffetSurfaceBrush");
        BorderBrush = ThemeManager.Brush("RiffetLineBrush");
        BorderThickness = new Thickness(1);
        CornerRadius = new CornerRadius(InterfaceStyles.Riffet.CardRadius);
        Padding = new Thickness(Space.Md);
        HorizontalContentAlignment = HorizontalAlignment.Stretch;
        VerticalContentAlignment = VerticalAlignment.Stretch;
        IsTabStop = false;
    }
}
