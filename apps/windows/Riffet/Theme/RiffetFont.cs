using Microsoft.UI.Text;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Riffet.Theme.Generated;
using Windows.UI.Text;

namespace Riffet.Theme;

public static class RiffetFont
{
    public static FontFamily UiFamily { get; } = new("Segoe UI Variable, Segoe UI, Microsoft YaHei UI");
    public static FontFamily MonoFamily { get; } = new("Cascadia Mono, Consolas");

    public readonly record struct TextStyle(FontFamily Family, double Size, double LineHeight, FontWeight Weight)
    {
        public void ApplyTo(TextBlock text)
        {
            text.FontFamily = Family;
            text.FontSize = Size;
            text.FontWeight = Weight;
            text.LineHeight = LineHeight;
        }
    }

    public static TextStyle Body(double scale = 1) => Ui(FontSize.Base, FontSize.BaseLineHeight, scale, FontWeights.Normal);

    public static TextStyle Label(double scale = 1) => Ui(FontSize.Sm, FontSize.SmLineHeight, scale, FontWeights.Normal);

    public static TextStyle Caption(double scale = 1) => Ui(FontSize.Xs, FontSize.XsLineHeight, scale, FontWeights.Normal);

    public static TextStyle Footnote(double scale = 1) => Ui(FontSize.Xxs, FontSize.XxsLineHeight, scale, FontWeights.Normal);

    public static TextStyle DialogTitle(double scale = 1) => Ui(FontSize.Lg, FontSize.LgLineHeight, scale, FontWeights.Medium);

    public static TextStyle BarTitle(double scale = 1) => Ui(FontSize.Sm, FontSize.SmLineHeight, scale, FontWeights.Medium);

    public static TextStyle Code(double scale = 1) =>
        new(MonoFamily, FontSize.Sm * scale, FontSize.SmLineHeight * scale, FontWeights.Normal);

    private static TextStyle Ui(double size, double lineHeight, double scale, FontWeight weight) =>
        new(UiFamily, size * scale, lineHeight * scale, weight);
}
