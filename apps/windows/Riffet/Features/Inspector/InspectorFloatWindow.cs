using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Core.State;
using Riffet.Shell;
using Riffet.Theme.Generated;
using WinRT.Interop;

namespace Riffet.Features.Inspector;

public sealed class InspectorFloatWindow : Window
{
    private readonly Grid _root;
    private readonly WindowFrame _frame;

    internal InspectorFloatWindow(UIElement inspector, FrameworkElement dragArea, double width)
    {
        Title = "Riffet · 检查器";
        _root = new Grid { Children = { inspector } };
        Content = _root;
        _frame = new WindowFrame(this, _root, dragArea);
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var scale = WindowRouter.GetDpiForWindow(WindowNative.GetWindowHandle(this)) / 96d;
        var pixels = (int)Math.Round(Math.Max(InterfaceStyles.Riffet.RightPanel, width) * scale);
        AppWindow.Resize(new Windows.Graphics.SizeInt32(
            Math.Min(area.Width, pixels),
            area.Height * 2 / 3));
    }

    internal void Detach(UIElement inspector) => _root.Children.Remove(inspector);

    internal double SetPlacement(InspectorPlacement placement)
    {
        var fullscreen = placement == InspectorPlacement.Fullscreen;
        var kind = fullscreen ? AppWindowPresenterKind.FullScreen : AppWindowPresenterKind.Overlapped;
        if (AppWindow.Presenter.Kind != kind) AppWindow.SetPresenter(kind);
        return fullscreen ? 0 : _frame.Inset;
    }
}
