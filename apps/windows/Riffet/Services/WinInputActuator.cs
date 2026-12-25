using System.Diagnostics;
using System.Reflection.PortableExecutable;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Riffet.Services;

internal sealed class WinInputActuator
{
    private const uint MouseAbsolute = 0x8000;
    private const uint MouseMove = 0x0001;
    private const uint KeyUp = 0x0002;
    private const uint KeyUnicode = 0x0004;
    private const int MaxApps = 250;
    private static readonly HashSet<string> ShellExecutables = new(StringComparer.OrdinalIgnoreCase)
    {
        "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "msiexec",
        "wt", "WindowsTerminal", "bash", "wsl", "conhost", "mmc", "regedit", "taskmgr",
    };

    internal sealed record InstalledApp(string Package, string App, string Executable);
    [StructLayout(LayoutKind.Sequential)]
    internal record struct Point(int X, int Y);

    internal static Point ScreenPoint(int x, int y) => new(
        (int)Math.Round(x * (UiAutomationService.GetSystemMetrics(0) - 1) / 999d),
        (int)Math.Round(y * (UiAutomationService.GetSystemMetrics(1) - 1) / 999d));

    internal static bool IsPointInWindow(Point point, nint window) =>
        window != 0 && WindowCaptureService.GetAncestor(WindowFromPoint(point), 2) == window;

    internal bool Tap(Point point) => Send([Move(point), Mouse(0x0002), Mouse(0x0004)], [Mouse(0x0004)]);

    internal bool Scroll(Point point, string direction)
    {
        var horizontal = direction is "left" or "right";
        var delta = direction is "up" or "right" ? 120 : -120;
        return Send([Move(point), Mouse(horizontal ? 0x1000u : 0x0800u, delta)]);
    }

    internal bool TypeText(string text)
    {
        var inputs = new Input[4 + text.Length * 2];
        inputs[0] = Key(0x11);
        inputs[1] = Key('A');
        inputs[2] = Key('A', 0, KeyUp);
        inputs[3] = Key(0x11, 0, KeyUp);
        for (var index = 0; index < text.Length; index++)
        {
            inputs[4 + 2 * index] = Key(0, text[index], KeyUnicode);
            inputs[5 + 2 * index] = Key(0, text[index], KeyUnicode | KeyUp);
        }
        return Send(inputs, [inputs[2], inputs[3]]);
    }

    internal bool Shortcut(string chord)
    {
        if (!TryEditingShortcut(chord, out var key)) return false;
        var release = new[] { Key((ushort)key, 0, KeyUp), Key(0x11, 0, KeyUp) };
        return Send([Key(0x11), Key((ushort)key), ..release], release);
    }

    internal static bool TryEditingShortcut(string chord, out uint key) =>
        GlobalHotkeyService.TryParse(chord, out var modifiers, out key) &&
        modifiers == 2 && key is 'A' or 'C' or 'Y' or 'Z';

    internal IReadOnlyList<InstalledApp> ListApps()
    {
        var apps = new Dictionary<string, InstalledApp>(StringComparer.OrdinalIgnoreCase);
        var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true,
            AttributesToSkip = FileAttributes.ReparsePoint };
        object? shell = null;
        try
        {
            var type = Type.GetTypeFromProgID("WScript.Shell");
            if (type is not null) shell = Activator.CreateInstance(type);
            if (shell is not null)
            {
                foreach (var folder in new[] { Environment.SpecialFolder.Programs, Environment.SpecialFolder.CommonPrograms })
                {
                    var path = Environment.GetFolderPath(folder);
                    if (!Directory.Exists(path)) continue;
                    foreach (var link in Directory.EnumerateFiles(path, "*.lnk", options).Take(MaxApps))
                    {
                        object? shortcut = null;
                        try
                        {
                            shortcut = ((dynamic)shell).CreateShortcut(link);
                            if (string.IsNullOrWhiteSpace((string)((dynamic)shortcut).Arguments))
                                AddApp(apps, (string)((dynamic)shortcut).TargetPath, Path.GetFileNameWithoutExtension(link));
                        }
                        catch (Exception ex) when (ex is COMException or IOException or UnauthorizedAccessException) { }
                        finally { if (shortcut is not null && Marshal.IsComObject(shortcut)) Marshal.ReleaseComObject(shortcut); }
                    }
                }
            }
        }
        catch (Exception ex) when (ex is COMException or IOException or UnauthorizedAccessException) { }
        finally { if (shell is not null && Marshal.IsComObject(shell)) Marshal.ReleaseComObject(shell); }

        foreach (var hive in new[] { Registry.CurrentUser, Registry.LocalMachine })
        {
            using var paths = hive.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths");
            if (paths is null) continue;
            foreach (var key in paths.GetSubKeyNames().Take(MaxApps))
            {
                using var registration = paths.OpenSubKey(key);
                if (registration?.GetValue("") is string path)
                    AddApp(apps, path.Trim('"'), Path.GetFileNameWithoutExtension(key));
            }
        }
        return apps.Values.OrderBy(app => app.App, StringComparer.CurrentCultureIgnoreCase).Take(MaxApps).ToArray();
    }

    private static void AddApp(Dictionary<string, InstalledApp> apps, string executable, string name)
    {
        if (apps.Count >= MaxApps || string.IsNullOrWhiteSpace(name) || !IsGuiExecutable(executable)) return;
        // Only the catalog consumes local paths. The peer can select an entry by name or id.
        var package = Path.GetFileNameWithoutExtension(executable);
        if (apps.TryGetValue(package, out var existing) &&
            !existing.Executable.Equals(executable, StringComparison.OrdinalIgnoreCase))
            return;
        apps.TryAdd(package, new InstalledApp(package, name, executable));
    }

    private static bool IsGuiExecutable(string executable)
    {
        try
        {
            if (executable.Length < 4 || !char.IsAsciiLetter(executable[0]) || executable[1] != ':' ||
                executable[2] != '\\' || !Path.GetExtension(executable).Equals(".exe", StringComparison.OrdinalIgnoreCase) ||
                ShellExecutables.Contains(Path.GetFileNameWithoutExtension(executable)) ||
                new DriveInfo(executable[..3]).DriveType != DriveType.Fixed)
                return false;
            using var file = File.OpenRead(executable);
            using var pe = new PEReader(file);
            return pe.PEHeaders.PEHeader?.Subsystem == Subsystem.WindowsGui && !pe.PEHeaders.IsDll;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or BadImageFormatException or ArgumentException)
        {
            return false;
        }
    }

    internal bool Launch(InstalledApp app)
    {
        if (!IsGuiExecutable(app.Executable)) return false;
        using var process = Process.Start(new ProcessStartInfo(app.Executable)
        {
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(app.Executable)!,
        });
        return process is not null;
    }

    private static Input Move(Point point)
    {
        var payload = new MouseInput
        {
            X = (int)Math.Round(point.X * 65535d / Math.Max(1, UiAutomationService.GetSystemMetrics(0) - 1)),
            Y = (int)Math.Round(point.Y * 65535d / Math.Max(1, UiAutomationService.GetSystemMetrics(1) - 1)),
            Flags = MouseMove | MouseAbsolute,
        };
        return new Input { Data = new InputData { Mouse = payload } };
    }

    private static Input Mouse(uint flags, int delta = 0) =>
        new() { Data = new InputData { Mouse = new MouseInput { Flags = flags, MouseData = unchecked((uint)delta) } } };

    private static Input Key(ushort key, ushort scan = 0, uint flags = 0) =>
        new() { Type = 1, Data = new InputData { Keyboard = new KeyboardInput { Key = key, Scan = scan, Flags = flags } } };

    private static bool Send(Input[] events, Input[]? release = null)
    {
        // Do not send input into a chord the owner is physically holding.
        if (new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, 1, 2, 4 }.Any(key => GetAsyncKeyState(key) < 0)) return false;
        var size = Marshal.SizeOf<Input>();
        var sent = SendInput((uint)events.Length, events, size);
        if (sent == events.Length) return true;
        if (sent > 0 && release is not null) SendInput((uint)release.Length, release, size);
        return false;
    }

    [StructLayout(LayoutKind.Sequential)] private struct Input { public uint Type; public InputData Data; }
    [StructLayout(LayoutKind.Explicit)]
    private struct InputData
    {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeyboardInput Keyboard;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput { public int X, Y; public uint MouseData, Flags, Time; public nuint ExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput { public ushort Key, Scan; public uint Flags, Time; public nuint ExtraInfo; }

    [DllImport("user32.dll")] private static extern nint WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, [In] Input[] events, int size);
}
