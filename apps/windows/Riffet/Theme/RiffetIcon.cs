using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.Media;
using Riffet.Theme.Generated;
using Path = Microsoft.UI.Xaml.Shapes.Path;

namespace Riffet.Theme;

/// <summary>Lucide's 24-unit canvas, at the same 1.25 DIP stroke on a 16 DIP button icon as Mac.</summary>
public sealed class RiffetIcon : UserControl
{
    private readonly Path _path = new()
    {
        StrokeLineJoin = PenLineJoin.Round,
        StrokeStartLineCap = PenLineCap.Round,
        StrokeEndLineCap = PenLineCap.Round,
        StrokeThickness = 1.875,
    };
    private string _nameKey = "";

    public RiffetIcon()
    {
        IsTabStop = false;
        IsHitTestVisible = false;
        Foreground = ThemeManager.Brush("RiffetFg2Brush");
        Width = Height = Space.Lg;
        _path.SetBinding(Path.StrokeProperty, new Binding { Source = this, Path = new PropertyPath(nameof(Foreground)) });
        Content = new Viewbox { Child = new Canvas { Width = 24, Height = 24, Children = { _path } } };
    }

    public string NameKey
    {
        get => _nameKey;
        set
        {
            if (_nameKey == value) return;
            _path.Data = (Geometry)XamlBindingHelper.ConvertValue(typeof(Geometry), IconPaths.Get(value));
            _nameKey = value;
        }
    }
}
