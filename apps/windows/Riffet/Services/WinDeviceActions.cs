using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Riffet.Core.Bridge;
using Riffet.Core.State;

namespace Riffet.Services;

public sealed class WinDeviceActions(ToastNotificationService notifications, WindowsHelloService hello) : IWinDevicePlatform
{
    private const int MaxClipboardChars = 1_048_576;
    private const int MaxSteps = 20;
    private readonly WindowCaptureService _capture = new();
    private readonly UiAutomationService _automation = new();
    private readonly WinInputActuator _input = new();
    private readonly object _execution = new();
    private int _authorization;

    // A pending Windows Hello prompt can outlive either the connection or the owner's permission.
    internal void RevokePending() => Interlocked.Increment(ref _authorization);
    private bool Revoked(int authorization) => authorization != Volatile.Read(ref _authorization);

    public IReadOnlyList<string> GetCapabilities()
    {
        List<string> capabilities =
            ["clipboard.read", "clipboard.write", "open_url", "window.capture", "screen.observe"];
        if (OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000))
            capabilities.AddRange(["screen.act", "app.launch"]);
        if (notifications.IsAvailable) capabilities.Add("notify");
        return capabilities;
    }

    public bool AuthenticateUser(string reason) => hello.VerifySync(reason);

    public bool IsScreenLocked()
    {
        const uint desktopReadObjects = 0x0001;
        var desktop = OpenInputDesktop(0, false, desktopReadObjects);
        if (desktop == 0) return true;
        try
        {
            const int uoiName = 2;
            var name = new StringBuilder(128);
            return !GetUserObjectInformationW(desktop, uoiName, name, (uint)name.Capacity * sizeof(char), out _) ||
                !name.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(desktop); }
    }

    public WinDeviceActionResultDto Execute(string callId, string capability, string argsJson)
    {
        var authorization = Volatile.Read(ref _authorization);
        if (!Monitor.TryEnter(_execution)) return Failed("The device is busy.");
        try
        {
            if (capability != "notify" && IsScreenLocked()) return Failed("Unlock Windows first.", "DEVICE_LOCKED");
            if (!GetCapabilities().Contains(capability)) return Failed("Capability unavailable.", "DEVICE_CAPABILITY_MISSING");
            using var doc = JsonDocument.Parse(argsJson);
            var args = doc.RootElement;
            if (args.ValueKind != JsonValueKind.Object) return Failed("Expected an argument object.");
            if (Revoked(authorization)) return Failed("Device control was revoked.", "DEVICE_NOT_ALLOWED");
            var response = capability switch
            {
                "notify" => Text(args, "body") is { Length: > 0 } body &&
                    notifications.TryShowDeviceNotice(Text(args, "title") ?? "Riffet", body)
                    ? Success(new { }) : Failed("Notifications are unavailable."),
                "clipboard.read" => Success(new { text = ReadClipboard() }),
                "clipboard.write" => Text(args, "text") is { Length: <= MaxClipboardChars } text && !text.Contains('\0')
                    ? WriteClipboard(text) : Failed("Invalid clipboard text."),
                "open_url" => OpenUrl(Text(args, "url")),
                "window.capture" => Capture(args),
                "screen.observe" => Observe(args),
                "screen.act" => Act(args, authorization),
                "app.launch" => Launch(args, authorization),
                _ => Failed("Capability unavailable.", "DEVICE_CAPABILITY_MISSING"),
            };
            if (Revoked(authorization)) return Failed("Device control was revoked.", "DEVICE_NOT_ALLOWED");
            if (capability != "notify" && IsScreenLocked()) return Failed("Unlock Windows first.", "DEVICE_LOCKED");
            return response;
        }
        catch (Exception ex) when (ex is JsonException or COMException or Win32Exception or IOException or
            InvalidOperationException or UnauthorizedAccessException or ArgumentException)
        {
            Debug.WriteLine(ex);
            return Failed("Windows could not complete the device action.");
        }
        finally { Monitor.Exit(_execution); }
    }

    private static WinDeviceActionResultDto OpenUrl(string? url)
    {
        if (!WebHandoffRoutes.IsSafeExternalUrl(url) || !Uri.TryCreate(url?.Trim(), UriKind.Absolute, out var uri))
            return Failed("Only HTTP and HTTPS URLs are permitted.");
        using var process = Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        return Success(new { });
    }

    private WinDeviceActionResultDto Capture(JsonElement args)
    {
        if (Flag(args, "list")) return Success(new { windows = _capture.List() });
        if (!args.TryGetProperty("windowId", out var id) || id.ValueKind != JsonValueKind.Number ||
            !id.TryGetUInt32(out var windowId) || windowId == 0)
            return Failed("A valid window ID is required.");
        var observation = _automation.Read((nint)windowId);
        if (observation is null || observation.Secure == true || observation.Windows.Any(window => window.Truncated))
            return Failed("The window cannot be shared.", "DEVICE_DENIED");
        var image = _capture.CaptureAsync(windowId).GetAwaiter().GetResult();
        return image is null ? Failed("The window could not be captured.") : Success(image);
    }

    private WinDeviceActionResultDto Observe(JsonElement args)
    {
        var observation = ObserveForeground(Flag(args, "includeScreenshot"));
        return observation is null ? Failed("No readable foreground window.") : Success(observation);
    }

    private UiAutomationService.Observation? ObserveForeground(bool includeScreenshot)
    {
        var window = WindowCaptureService.GetForegroundWindow();
        var observation = _automation.Read(window);
        if (observation is null || WindowCaptureService.GetForegroundWindow() != window || IsScreenLocked()) return null;
        if (!includeScreenshot || observation.Secure == true || observation.Windows.Any(item => item.Truncated)) return observation;
        var image = _capture.CaptureAsync(unchecked((uint)window.ToInt64())).GetAwaiter().GetResult();
        if (WindowCaptureService.GetForegroundWindow() != window || WindowCaptureService.Protected(window) || IsScreenLocked()) return null;
        return image is null ? observation :
            observation with { ImageBase64 = image.ImageBase64, Width = image.Width, Height = image.Height };
    }

    private WinDeviceActionResultDto Act(JsonElement args, int authorization)
    {
        if (args.TryGetProperty("authorize", out _) ||
            !args.TryGetProperty("steps", out var steps) || steps.ValueKind != JsonValueKind.Array ||
            steps.GetArrayLength() is 0 or > MaxSteps)
            return Failed("Expected 1 to 20 input steps.");

        var window = WindowCaptureService.GetForegroundWindow();
        if (WindowCaptureService.Protected(window)) return Failed("The window is protected.", "DEVICE_DENIED");
        var app = WindowCaptureService.AppName(window);
        var title = WindowCaptureService.Title(window);
        var completed = new List<object>();
        foreach (var step in steps.EnumerateArray())
        {
            if (step.ValueKind != JsonValueKind.Object) return Failed("Invalid input step.");
            var action = Text(step, "action");
            var problem = ApplyStep(step, action, window, app, title, authorization);
            if (problem is not null)
            {
                var stoppedAt = completed.Count;
                completed.Add(new { action, ok = false, code = problem, message = "Windows stopped the input sequence." });
                return Success(new { untrusted = true, app, steps = completed, stoppedAt });
            }
            completed.Add(new { action, ok = true, authorizedBy = "owner" });
        }
        var observation = Flag(args, "observe") ? ObserveForeground(false) : null;
        return Success(new { untrusted = true, app, steps = completed, observation, snapshotId = observation?.SnapshotId });
    }

    private string? ApplyStep(JsonElement step, string? action, nint window, string app, string title, int authorization)
    {
        if (Revoked(authorization)) return "DEVICE_NOT_ALLOWED";
        if (WindowCaptureService.Protected(window)) return "DEVICE_DENIED";
        if (IsScreenLocked()) return "DEVICE_LOCKED";
        if (window == 0 || window != WindowCaptureService.GetForegroundWindow()) return "DEVICE_FAILED";
        if (step.TryGetProperty("ref", out _) || step.TryGetProperty("guard", out _) ||
            step.TryGetProperty("target", out _)) return "DEVICE_FAILED";

        Func<bool> execute;
        string reason;
        switch (action)
        {
            case "tap" when TryPoint(step, out var tap):
                if (!WinInputActuator.IsPointInWindow(tap, window) ||
                    _automation.TargetAt(window, tap) is not { Name: { Length: > 0 } label } target)
                    return "DEVICE_HANDOFF_REQUIRED";
                reason = $"允许 Riffet 在 {app} 中点击「{label}」？";
                execute = () => WinInputActuator.IsPointInWindow(tap, window) &&
                    _automation.TargetAt(window, tap) == target && _input.Tap(tap);
                break;
            case "scroll" when Text(step, "direction") is "up" or "down" or "left" or "right":
                if (!TryPoint(step, out var scroll))
                {
                    if (!WindowCaptureService.GetWindowRect(window, out var bounds)) return "DEVICE_FAILED";
                    scroll = new(bounds.Left + bounds.Width / 2, bounds.Top + bounds.Height / 2);
                }
                if (!WinInputActuator.IsPointInWindow(scroll, window)) return "DEVICE_FAILED";
                reason = $"允许 Riffet 在 {app}（{title}）中滚动？";
                execute = () => WinInputActuator.IsPointInWindow(scroll, window) && _input.Scroll(scroll, Text(step, "direction")!);
                break;
            case "type" when Text(step, "text") is { Length: > 0 and <= 5000 } typed && !typed.Any(char.IsControl):
                if (Flag(step, "submit") || _automation.FocusedEdit(window) is not { } edit) return "DEVICE_HANDOFF_REQUIRED";
                reason = $"允许 Riffet 替换 {app}（{title}）当前输入框中的文字？";
                execute = () => _automation.FocusedEdit(window) == edit && _input.TypeText(typed);
                break;
            case "shortcut" when Text(step, "keys") is { } chord && WinInputActuator.TryEditingShortcut(chord, out var key):
                if (_automation.FocusedEdit(window) is not { } selection) return "DEVICE_FAILED";
                reason = $"允许 Riffet 在 {app}（{title}）的输入框中按 Ctrl+{(char)key}？";
                execute = () => _automation.FocusedEdit(window) == selection && _input.Shortcut(chord);
                break;
            default:
                return "DEVICE_FAILED";
        }

        if (!AuthenticateUser(reason)) return "DEVICE_DENIED";
        if (Revoked(authorization)) return "DEVICE_NOT_ALLOWED";
        if (WindowCaptureService.Protected(window)) return "DEVICE_DENIED";
        if (IsScreenLocked()) return "DEVICE_LOCKED";
        if (window != WindowCaptureService.GetForegroundWindow() || WindowCaptureService.Title(window) != title)
            return "DEVICE_FAILED";
        return execute() ? null : "DEVICE_FAILED";
    }

    private WinDeviceActionResultDto Launch(JsonElement args, int authorization)
    {
        var apps = _input.ListApps();
        if (Flag(args, "list"))
        {
            var query = Text(args, "query") ?? "";
            return Success(new { apps = apps.Where(app => app.App.Contains(query, StringComparison.OrdinalIgnoreCase) ||
                app.Package.Contains(query, StringComparison.OrdinalIgnoreCase)).Select(app => new { app.Package, app.App }).ToArray() });
        }
        var package = Text(args, "package");
        var name = Text(args, "name");
        var matches = apps.Where(app => package is not null
            ? app.Package.Equals(package, StringComparison.OrdinalIgnoreCase)
            : app.App.Equals(name, StringComparison.OrdinalIgnoreCase)).Take(2).ToArray();
        if (matches.Length != 1) return Failed("Select an installed application from the app list.");
        var selected = matches[0];
        if (!AuthenticateUser($"允许 Riffet 打开 {selected.App}？")) return Failed("The owner declined.", "DEVICE_DENIED");
        if (IsScreenLocked()) return Failed("Unlock Windows first.", "DEVICE_LOCKED");
        if (Revoked(authorization)) return Failed("Device control was revoked.", "DEVICE_NOT_ALLOWED");
        if (!_input.Launch(selected)) return Failed("Could not open the application.");
        return Success(new { selected.Package, selected.App, foreground = false });
    }

    private static bool TryPoint(JsonElement step, out WinInputActuator.Point point)
    {
        point = default;
        if (!step.TryGetProperty("x", out var x) || x.ValueKind != JsonValueKind.Number ||
            !step.TryGetProperty("y", out var y) || y.ValueKind != JsonValueKind.Number ||
            !x.TryGetInt32(out var px) || px is < 0 or > 999 || !y.TryGetInt32(out var py) || py is < 0 or > 999)
            return false;
        point = WinInputActuator.ScreenPoint(px, py);
        return true;
    }

    private const uint ClipboardUnicodeText = 13;

    private static string? ReadClipboard()
    {
        if (!OpenClipboard(0)) throw new Win32Exception();
        try
        {
            // Respect the source application's Windows history/sync exclusions before reading text.
            var excluded = RegisterClipboardFormatW("ExcludeClipboardContentFromMonitorProcessing");
            if (excluded == 0 || IsClipboardFormatAvailable(excluded) ||
                ClipboardRestricted("CanIncludeInClipboardHistory") || ClipboardRestricted("CanUploadToCloudClipboard"))
                throw new UnauthorizedAccessException("Clipboard content is private.");
            var memory = GetClipboardData(ClipboardUnicodeText);
            if (memory == 0) return null;
            var chars = (int)Math.Min(GlobalSize(memory) / sizeof(char), (nuint)(MaxClipboardChars + 1));
            var ptr = GlobalLock(memory);
            if (ptr == 0) throw new Win32Exception();
            try
            {
                var text = Marshal.PtrToStringUni(ptr, chars) ?? "";
                var end = text.IndexOf('\0');
                if (end >= 0) return text[..end];
                if (text.Length > MaxClipboardChars) throw new IOException("Clipboard text exceeds the size limit.");
                return text;
            }
            finally { GlobalUnlock(memory); }
        }
        finally { CloseClipboard(); }
    }

    private static bool ClipboardRestricted(string name)
    {
        var format = RegisterClipboardFormatW(name);
        if (format == 0) return true;
        if (!IsClipboardFormatAvailable(format)) return false;
        var memory = GetClipboardData(format);
        if (memory == 0 || GlobalSize(memory) < sizeof(uint)) return true;
        var ptr = GlobalLock(memory);
        if (ptr == 0) return true;
        try { return Marshal.ReadInt32(ptr) != 1; }
        finally { GlobalUnlock(memory); }
    }

    private static WinDeviceActionResultDto WriteClipboard(string text)
    {
        using var owner = new NativeMessageWindow(messageOnly: true, (_, _, _, _) => null);
        var memory = GlobalAlloc(0x0002, checked((nuint)((text.Length + 1) * sizeof(char))));
        if (memory == 0) return Failed("Could not allocate clipboard data.");
        try
        {
            var ptr = GlobalLock(memory);
            if (ptr == 0) return Failed("Could not access clipboard data.");
            try
            {
                var chars = (text + '\0').ToCharArray();
                Marshal.Copy(chars, 0, ptr, chars.Length);
            }
            finally { GlobalUnlock(memory); }

            if (!OpenClipboard(owner.Handle)) return Failed("The clipboard is busy.");
            try
            {
                if (!EmptyClipboard() || SetClipboardData(ClipboardUnicodeText, memory) == 0)
                    return Failed("Could not write to the clipboard.");
                memory = 0; // Clipboard now owns the memory.
                return Success(new { });
            }
            finally { CloseClipboard(); }
        }
        finally { if (memory != 0) GlobalFree(memory); }
    }

    private static string? Text(JsonElement args, string key) =>
        args.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool Flag(JsonElement args, string key) =>
        args.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.True;

    private static WinDeviceActionResultDto Success(object result) =>
        new(true, JsonSerializer.SerializeToElement(result, BridgeJson.Options));

    private static WinDeviceActionResultDto Failed(string message, string code = "DEVICE_FAILED") =>
        new(false, ErrorCode: code, ErrorMessage: message);

    [DllImport("user32.dll")] private static extern nint OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(nint desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool GetUserObjectInformationW(nint obj, int index, StringBuilder info, uint bytes, out uint needed);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint RegisterClipboardFormatW(string name);
    [DllImport("user32.dll")] private static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] private static extern bool OpenClipboard(nint window);
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
    [DllImport("user32.dll")] private static extern nint GetClipboardData(uint format);
    [DllImport("user32.dll")] private static extern bool EmptyClipboard();
    [DllImport("user32.dll")] private static extern nint SetClipboardData(uint format, nint data);
    [DllImport("kernel32.dll")] private static extern nint GlobalAlloc(uint flags, nuint bytes);
    [DllImport("kernel32.dll")] private static extern nint GlobalLock(nint memory);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(nint memory);
    [DllImport("kernel32.dll")] private static extern nuint GlobalSize(nint memory);
    [DllImport("kernel32.dll")] private static extern nint GlobalFree(nint memory);
}
