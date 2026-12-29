using System.Runtime.InteropServices;
using Riffet.Services;
using Riffet.Theme.Generated;
using Rect = Riffet.Services.WindowCaptureService.Rect;

namespace Riffet.Shell;

/// <summary>Windows 10 only. Keep the invisible sizing grips outside DWM's visible frame.</summary>
internal sealed class WindowCorners(nint hwnd)
{
    private const uint ExtendedFrameBounds = 9;
    private const int RegionDifference = 4;
    private (int Width, int Height, int Left, int Top, int Right, int Bottom, int Diameter)? _applied;

    internal void Clear()
    {
        if (_applied is null) return;
        _applied = null;
        SetWindowRgn(hwnd, 0, true);
    }

    internal void Update()
    {
        if (!WindowCaptureService.GetWindowRect(hwnd, out var window) ||
            DwmGetWindowAttribute(hwnd, ExtendedFrameBounds, out var frame, Marshal.SizeOf<Rect>()) < 0 ||
            frame.Width <= 0 || frame.Height <= 0)
        {
            Clear();
            return;
        }

        var left = frame.Left - window.Left;
        var top = frame.Top - window.Top;
        var right = frame.Right - window.Left;
        var bottom = frame.Bottom - window.Top;
        var diameter = (int)Math.Round(2 * InterfaceStyles.Riffet.CardRadius * WindowRouter.GetDpiForWindow(hwnd) / 96d);
        var bounds = (window.Width, window.Height, left, top, right, bottom, diameter);
        if (_applied == bounds) return;

        // Subtract just the visible corner pixels. Clipping to the rounded frame itself
        // would discard the resize hit targets outside the left, right and bottom edges.
        var region = CreateRectRgn(0, 0, window.Width, window.Height);
        var corners = CreateRectRgn(left, top, right, bottom);
        var rounded = CreateRoundRectRgn(left, top, right + 1, bottom + 1, diameter, diameter);
        try
        {
            if (region == 0 || corners == 0 || rounded == 0 ||
                CombineRgn(corners, corners, rounded, RegionDifference) == 0 ||
                CombineRgn(region, region, corners, RegionDifference) == 0)
            {
                Clear();
                return;
            }
            _applied = bounds; // SetWindowRgn sends another window-position change.
            if (SetWindowRgn(hwnd, region, true) != 0) region = 0; // ownership passed to Windows
            else Clear();
        }
        finally
        {
            if (rounded != 0) DeleteObject(rounded);
            if (corners != 0) DeleteObject(corners);
            if (region != 0) DeleteObject(region);
        }
    }

    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint hwnd, uint attribute, out Rect value, int size);
    [DllImport("user32.dll")] private static extern int SetWindowRgn(nint hwnd, nint region, bool redraw);
    [DllImport("gdi32.dll")] private static extern nint CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("gdi32.dll")] private static extern nint CreateRoundRectRgn(int left, int top, int right, int bottom, int width, int height);
    [DllImport("gdi32.dll")] private static extern int CombineRgn(nint result, nint first, nint second, int mode);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(nint handle);
}
