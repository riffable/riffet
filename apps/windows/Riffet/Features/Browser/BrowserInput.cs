using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Input;
using Riffet.Features.Composer;
using Windows.System;

namespace Riffet.Features.Browser;

public sealed partial class BrowserPanel
{
    private string? _pressed;
    private (double X, double Y) _point;

    // Stretch=Uniform centres the remote viewport in the available image rectangle.
    private bool Project(PointerRoutedEventArgs e)
    {
        if (Screenshot.Source == null || _state?.Viewport is not { Width: > 0, Height: > 0 } view) return false;
        var p = e.GetCurrentPoint(Screenshot).Position;
        var scale = Math.Min(Screenshot.ActualWidth / view.Width, Screenshot.ActualHeight / view.Height);
        if (scale <= 0) return false;
        var x = (p.X - Screenshot.ActualWidth / 2) / scale + view.Width / 2d;
        var y = (p.Y - Screenshot.ActualHeight / 2) / scale + view.Height / 2d;
        if (x < 0 || x >= view.Width || y < 0 || y >= view.Height) return false;
        _point = (x, y);
        return true;
    }

    private void PointerDown(object sender, PointerRoutedEventArgs e)
    {
        if (!Project(e) || _pressed != null) return;
        var properties = e.GetCurrentPoint(Screenshot).Properties;
        var button = properties.IsRightButtonPressed ? "right" : properties.IsMiddleButtonPressed ? "middle" : "left";
        if (!Screenshot.CapturePointer(e.Pointer)) return;
        _pressed = button;
        Send(new { command = "mouse", action = "down", button, _point.X, _point.Y });
        e.Handled = true;
    }

    private void PointerMove(object sender, PointerRoutedEventArgs e)
    {
        if (_pressed != null && Project(e))
            Send(new { command = "mouse", action = "move", button = _pressed, _point.X, _point.Y });
    }

    private void ReleaseButton()
    {
        if (_pressed is not { } button) return;
        _pressed = null;
        Send(new { command = "mouse", action = "up", button, _point.X, _point.Y });
    }

    private void PointerUp(object sender, PointerRoutedEventArgs e)
    {
        if (_pressed == null) return;
        Project(e);
        ReleaseButton();
        Screenshot.ReleasePointerCapture(e.Pointer);
        e.Handled = true;
    }

    private void CaptureLost(object sender, PointerRoutedEventArgs e) => ReleaseButton();

    private void Wheel(object sender, PointerRoutedEventArgs e)
    {
        if (!Project(e)) return;
        var p = e.GetCurrentPoint(Screenshot).Properties;
        var deltaX = p.IsHorizontalMouseWheel ? p.MouseWheelDelta : 0;
        var deltaY = p.IsHorizontalMouseWheel ? 0 : -p.MouseWheelDelta;
        e.Handled = Send(new { command = "wheel", _point.X, _point.Y, deltaX, deltaY });
    }

    private void SendText(object sender, RoutedEventArgs e) => CommitText();

    private void CommitText()
    {
        if (PageText.Text.Length > 0 && Send(new { command = "text", text = PageText.Text }))
            PageText.Text = "";
    }

    private void InputKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Handled || e.OriginalKey == ComposerInput.ImeProcessKey || PageText.Text.Length > 0) return;
        var key = e.Key switch
        {
            VirtualKey.Back => "Backspace",
            VirtualKey.Left => "ArrowLeft",
            VirtualKey.Right => "ArrowRight",
            VirtualKey.Up => "ArrowUp",
            VirtualKey.Down => "ArrowDown",
            VirtualKey.Escape => "Escape",
            VirtualKey.Delete => "Delete",
            _ => null,
        };
        if (key != null) { KeyPress(key); e.Handled = true; }
    }

    private void KeyPress(string key)
    {
        if (Send(new { command = "key", action = "down", key }))
            Send(new { command = "key", action = "up", key });
    }
}
