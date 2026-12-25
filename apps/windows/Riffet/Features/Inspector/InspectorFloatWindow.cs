using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Riffet.Core.State;
using Riffet.Theme.Generated;
using Windows.Graphics;

namespace Riffet.Features.Inspector;

public sealed class InspectorFloatWindow : Window
{
    public InspectorFloatWindow(UIElement inspector, double width)
    {
        Title = "Riffet · 检查器";
        Content = inspector;
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        AppWindow.Resize(new SizeInt32(
            (int)Math.Min(area.Width, Math.Max(InterfaceStyles.Riffet.RightPanel, width)),
            area.Height * 2 / 3));
    }

    internal void SetPlacement(InspectorPlacement placement)
    {
        var kind = placement == InspectorPlacement.Fullscreen
            ? AppWindowPresenterKind.FullScreen : AppWindowPresenterKind.Overlapped;
        if (AppWindow.Presenter.Kind != kind) AppWindow.SetPresenter(kind);
    }
}
