using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Riffet.Services;

public sealed class GlobalHotkeyService : IDisposable
{
    private const int QuickPromptId = 1;
    private const int DictationId = 2;
    private NativeMessageWindow? _window;

    public event Action? QuickPromptTriggered;
    public event Action? DictationTriggered;

    public void RegisterDefaults(string? quickPromptSpec, string? dictationSpec)
    {
        Dispose();
        _window = new NativeMessageWindow(messageOnly: true, (_, message, wParam, _) =>
        {
            if (message != 0x0312) return null; // WM_HOTKEY
            if (wParam == QuickPromptId) QuickPromptTriggered?.Invoke();
            if (wParam == DictationId) DictationTriggered?.Invoke();
            return 0;
        });
        Register(QuickPromptId, quickPromptSpec);
        Register(DictationId, dictationSpec);
    }

    private void Register(int id, string? spec)
    {
        if (_window is null || !TryParse(spec, out var modifiers, out var key)) return;
        const uint noRepeat = 0x4000;
        if (!RegisterHotKey(_window.Handle, id, modifiers | noRepeat, key))
            Debug.WriteLine($"Could not register hotkey {spec} (Win32 {Marshal.GetLastWin32Error()}).");
    }

    internal static bool TryParse(string? spec, out uint modifiers, out uint key)
    {
        modifiers = key = 0;
        if (string.IsNullOrWhiteSpace(spec)) return false;
        var parts = spec.Split('+', StringSplitOptions.TrimEntries);
        foreach (var part in parts[..^1])
        {
            uint modifier = part.ToUpperInvariant() switch
            {
                "ALT" => 1, "CTRL" or "CONTROL" => 2, "SHIFT" => 4, "WIN" or "WINDOWS" => 8, _ => 0,
            };
            if (modifier == 0 || (modifiers & modifier) != 0) return false;
            modifiers |= modifier;
        }

        var name = parts[^1].ToUpperInvariant();
        if (name.Length == 1 && (char.IsAsciiLetterUpper(name[0]) || char.IsAsciiDigit(name[0])))
            key = name[0];
        else if (name.Length is 2 or 3 && name[0] == 'F' && int.TryParse(name.AsSpan(1), out var f) &&
            f is >= 1 and <= 24)
            key = (uint)(0x6F + f);
        else
            key = name switch
            {
                "SPACE" => 0x20, "ENTER" => 0x0D, "TAB" => 0x09, "ESC" or "ESCAPE" => 0x1B,
                "UP" => 0x26, "DOWN" => 0x28, "LEFT" => 0x25, "RIGHT" => 0x27,
                "HOME" => 0x24, "END" => 0x23, "PAGEUP" => 0x21, "PAGEDOWN" => 0x22,
                "BACKSPACE" => 0x08, "DELETE" => 0x2E, "INSERT" => 0x2D,
                "," => 0xBC, "." => 0xBE, "=" => 0xBB, "-" => 0xBD, "`" => 0xC0, _ => 0,
            };
        return key != 0;
    }

    public void Dispose()
    {
        if (_window is not { } window) return;
        UnregisterHotKey(window.Handle, QuickPromptId);
        UnregisterHotKey(window.Handle, DictationId);
        window.Dispose();
        _window = null;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(nint window, int id, uint modifiers, uint key);

    [DllImport("user32.dll")]
    private static extern bool UnregisterHotKey(nint window, int id);
}

// Owned by the WinUI thread, which already pumps Win32 messages.
internal sealed class NativeMessageWindow : IDisposable
{
    private readonly SubclassProc _procedure;
    public nint Handle { get; private set; }

    internal NativeMessageWindow(bool messageOnly, Func<nint, uint, nint, nint, nint?> handler)
    {
        _procedure = (window, message, wParam, lParam, _, _) =>
        {
            try
            {
                if (handler(window, message, wParam, lParam) is { } result) return result;
            }
            catch (Exception ex) { Debug.WriteLine(ex); }
            return DefSubclassProc(window, message, wParam, lParam);
        };

        Handle = CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, messageOnly ? -3 : 0, 0, 0, 0);
        if (Handle == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!SetWindowSubclass(Handle, _procedure, 1, 0))
        {
            DestroyWindow(Handle);
            Handle = 0;
            throw new InvalidOperationException("Could not attach the Windows message handler.");
        }
    }

    public void Dispose()
    {
        if (Handle == 0) return;
        RemoveWindowSubclass(Handle, _procedure, 1);
        DestroyWindow(Handle);
        Handle = 0;
    }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate nint SubclassProc(nint window, uint message, nint wParam, nint lParam, nuint id, nuint data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern nint CreateWindowExW(uint exStyle, string className, string name, uint style, int x, int y,
        int width, int height, nint parent, nint menu, nint instance, nint param);

    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(nint window);

    [DllImport("comctl32.dll")]
    private static extern bool SetWindowSubclass(nint window, SubclassProc proc, nuint id, nuint data);

    [DllImport("comctl32.dll")]
    private static extern bool RemoveWindowSubclass(nint window, SubclassProc proc, nuint id);

    [DllImport("comctl32.dll")]
    private static extern nint DefSubclassProc(nint window, uint message, nint wParam, nint lParam);
}
