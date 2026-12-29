using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace Riffet.Services;

internal sealed class WindowCaptureService
{
    private const long MaxPixels = 16L * 1024 * 1024;
    private const int MaxWindows = 200;

    internal sealed record WindowImage(string ImageBase64, int Width, int Height);
    internal sealed record WindowInfo(uint Id, string App, string Title, int Width, int Height, bool OnScreen);
    [StructLayout(LayoutKind.Sequential)]
    internal struct Rect
    {
        public int Left, Top, Right, Bottom;
        public readonly int Width => Right - Left;
        public readonly int Height => Bottom - Top;
    }

    internal IReadOnlyList<WindowInfo> List()
    {
        var windows = new List<WindowInfo>();
        EnumWindows((window, _) =>
        {
            if (TryDescribe(window, out var info)) windows.Add(info);
            return windows.Count < MaxWindows;
        }, 0);
        return windows;
    }

    // A protected window must be excluded from the accessibility tree as well as screenshots.
    // Never expose Riffet's own credential, pairing or device-control surfaces to a device call.
    internal static bool Protected(nint window) =>
        window == 0 || GetWindowThreadProcessId(window, out var processId) == 0 ||
        processId == Environment.ProcessId || (GetWindowDisplayAffinity(window, out var affinity) && affinity != 0);

    private static bool TryDescribe(nint window, out WindowInfo info)
    {
        info = null!;
        if (!IsWindowVisible(window) || GetAncestor(window, 2) != window || Protected(window) ||
            (DwmGetWindowAttribute(window, 14, out int cloaked, sizeof(int)) >= 0 && cloaked != 0))
            return false;

        var title = Title(window);
        if (string.IsNullOrWhiteSpace(title)) return false;
        if (DwmGetWindowAttribute(window, 9, out Rect rect, Marshal.SizeOf<Rect>()) < 0 &&
            !GetWindowRect(window, out rect)) return false;
        if (rect.Width <= 0 || rect.Height <= 0) return false;

        var app = AppName(window);
        info = new WindowInfo(unchecked((uint)window.ToInt64()), app, title, rect.Width, rect.Height, !IsIconic(window));
        return true;
    }

    internal static string Title(nint window)
    {
        var title = new StringBuilder(301);
        GetWindowTextW(window, title, title.Capacity);
        return title.ToString();
    }

    internal static string AppName(nint window)
    {
        GetWindowThreadProcessId(window, out var processId);
        try
        {
            using var process = Process.GetProcessById((int)processId);
            return process.ProcessName;
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception)
        {
            return ClassName(window);
        }
    }

    internal static string ClassName(nint window)
    {
        var name = new StringBuilder(256);
        GetClassNameW(window, name, name.Capacity);
        return name.ToString();
    }

    internal async Task<WindowImage?> CaptureAsync(uint id)
    {
        var window = (nint)id;
        if (id == 0 || !TryDescribe(window, out var original) || !original.OnScreen || !GetWindowRect(window, out var rect) ||
            rect.Width <= 0 || rect.Height <= 0 || (long)rect.Width * rect.Height > MaxPixels)
            return null;

        var pixels = CapturePixels(window, rect.Width, rect.Height);
        if (pixels is null) return null;
        using var stream = new InMemoryRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, stream).AsTask().ConfigureAwait(false);
        encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore, (uint)rect.Width, (uint)rect.Height,
            96, 96, pixels);
        await encoder.FlushAsync().AsTask().ConfigureAwait(false);
        if (stream.Size > 12 * 1024 * 1024) return null;
        using var reader = new DataReader(stream.GetInputStreamAt(0));
        var length = (uint)stream.Size;
        if (await reader.LoadAsync(length).AsTask().ConfigureAwait(false) != length) return null;
        var png = new byte[length];
        reader.ReadBytes(png);
        if (!TryDescribe(window, out var current) || current != original) return null;
        return new WindowImage(Convert.ToBase64String(png), rect.Width, rect.Height);
    }

    private static byte[]? CapturePixels(nint window, int width, int height)
    {
        var dc = CreateCompatibleDC(0);
        if (dc == 0) return null;
        try
        {
            var format = new BitmapInfoHeader
            {
                Size = (uint)Marshal.SizeOf<BitmapInfoHeader>(), Width = width, Height = -height, Planes = 1, BitCount = 32,
            };
            var bitmap = CreateDIBSection(dc, ref format, 0, out var bits, 0, 0);
            if (bitmap == 0) return null;
            try
            {
                var previous = SelectObject(dc, bitmap);
                if (previous is 0 or -1) return null;
                try
                {
                    if (!PrintWindow(window, dc, 2)) return null; // PW_RENDERFULLCONTENT
                    var copy = new byte[checked(width * height * 4)];
                    Marshal.Copy(bits, copy, 0, copy.Length);
                    return copy;
                }
                finally { SelectObject(dc, previous); }
            }
            finally { DeleteObject(bitmap); }
        }
        finally { DeleteDC(dc); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapInfoHeader
    {
        public uint Size;
        public int Width, Height;
        public ushort Planes, BitCount;
        public uint Compression, SizeImage;
        public int XPixelsPerMeter, YPixelsPerMeter;
        public uint ColorsUsed, ColorsImportant;
    }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    internal delegate bool EnumWindowsProc(nint window, nint parameter);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, nint parameter);
    [DllImport("user32.dll")] internal static extern bool EnumChildWindows(nint window, EnumWindowsProc callback, nint parameter);
    [DllImport("user32.dll")] internal static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll")] private static extern bool IsIconic(nint window);
    [DllImport("user32.dll")] internal static extern nint GetAncestor(nint window, uint flags);
    [DllImport("user32.dll")] internal static extern bool GetWindowRect(nint window, out Rect rect);
    [DllImport("user32.dll")] private static extern bool GetWindowDisplayAffinity(nint window, out uint affinity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern int GetWindowTextW(nint window, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern int GetClassNameW(nint window, StringBuilder name, int count);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint window, out uint processId);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint window, uint attribute, out Rect value, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint window, uint attribute, out int value, int size);
    [DllImport("user32.dll")] private static extern bool PrintWindow(nint window, nint dc, uint flags);
    [DllImport("gdi32.dll")] private static extern nint CreateCompatibleDC(nint dc);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(nint dc);
    [DllImport("gdi32.dll")] private static extern nint CreateDIBSection(nint dc, ref BitmapInfoHeader format, uint usage, out nint bits, nint section, uint offset);
    [DllImport("gdi32.dll")] private static extern nint SelectObject(nint dc, nint obj);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(nint obj);
}
