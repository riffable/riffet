using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Riffet.Features.QuickPrompt;

public sealed record DesktopContextCapture(string ProcessName, string WindowTitle, nint WindowHandle);

public static class QuickPromptDesktopCapture
{
    private const int TitleBufferLength = 1024;

    public static unsafe DesktopContextCapture? CaptureForegroundWindow()
    {
        if (!OperatingSystem.IsWindows()) return null;

        var window = GetForegroundWindow();
        if (window == 0 || GetWindowThreadProcessId(window, out var processId) == 0 ||
            processId == 0 || processId == Environment.ProcessId || processId > int.MaxValue)
        {
            return null;
        }

        try
        {
            using var process = Process.GetProcessById((int)processId);
            var processName = process.ProcessName;
            var title = stackalloc char[TitleBufferLength];
            var length = GetWindowTextW(window, title, TitleBufferLength);
            if (GetForegroundWindow() != window ||
                GetWindowThreadProcessId(window, out var currentProcessId) == 0 ||
                currentProcessId != processId)
            {
                return null;
            }

            return new DesktopContextCapture(processName, new string(title, 0, length), window);
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception or UnauthorizedAccessException)
        {
            return null;
        }
    }

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint GetForegroundWindow();

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern uint GetWindowThreadProcessId(nint window, out uint processId);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern unsafe int GetWindowTextW(nint window, char* text, int capacity);
}
