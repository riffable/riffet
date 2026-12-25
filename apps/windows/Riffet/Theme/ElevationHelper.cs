using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Riffet.Theme.Generated;
using Windows.UI.ViewManagement;

namespace Riffet.Theme;

public static class ElevationHelper
{
    private static readonly UISettings Settings = new();

    public static void Apply(Border surface)
    {
        surface.BorderBrush = ThemeManager.Brush("RiffetLineStrongBrush");
        surface.BorderThickness = new Thickness(1);
        surface.Shadow ??= new ThemeShadow();
        surface.Translation = surface.Translation with { Z = (float)Space.Xxl };
    }

    // The shadow itself is static. Callers can use this for the panel's entrance and exit.
    public static TimeSpan MotionDuration(int milliseconds) =>
        Settings.AnimationsEnabled ? TimeSpan.FromMilliseconds(milliseconds) : TimeSpan.Zero;
}
