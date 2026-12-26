using System.Runtime.InteropServices;

namespace Riffet.Services;

internal sealed unsafe class UiAutomationService
{
    private const int MaxNodes = 400;
    private const int MaxDepth = 24;
    private const int MaxText = 300;

    internal sealed record Node(string Ref, string Role, string Class, int ControlType, int[] Bounds,
        string? Text, string? ResourceId, bool? Clickable, bool? Editable, bool? Focused, bool? Disabled, bool? Secret, bool? TextTruncated = null);
    internal sealed record Window(uint Id, string Type, string Title, bool Active, bool Truncated, IReadOnlyList<Node> Nodes);
    internal sealed record Observation(bool Untrusted, string SnapshotId, string App, IReadOnlyList<Window> Windows,
        bool? Secure = null, string? ImageBase64 = null, int? Width = null, int? Height = null);
    internal sealed record InputTarget(string? Name, string? Class, string? AutomationId, int ControlType,
        WindowCaptureService.Rect Bounds);

    internal Observation? Read(nint window)
    {
        if (WindowCaptureService.Protected(window) || !WindowCaptureService.IsWindowVisible(window)) return null;
        var nodes = new List<Node>();
        var truncated = false;
        using var apartment = new ComApartment();
        var automation = apartment.IsAvailable ? CreateAutomation() : 0;
        if (automation != 0)
        {
            nint root = 0, walker = 0;
            try
            {
                root = ElementFromHandle(automation, window);
                walker = GetInterface(automation, 14); // IUIAutomation::get_ControlViewWalker
                if (root != 0 && walker != 0)
                    AppendTree(root, walker, nodes, 0, ref truncated);
            }
            finally
            {
                Release(walker);
                Release(root);
                Release(automation);
            }
        }
        if (nodes.Count == 0)
        {
            AddNative(window, nodes);
            WindowCaptureService.EnumChildWindows(window, (child, _) =>
            {
                if (WindowCaptureService.IsWindowVisible(child)) AddNative(child, nodes);
                return nodes.Count < MaxNodes;
            }, 0);
            truncated = nodes.Count >= MaxNodes;
        }
        if (WindowCaptureService.Protected(window)) return null;
        return new(true, Guid.NewGuid().ToString("N"), WindowCaptureService.AppName(window),
            [new Window(unchecked((uint)window.ToInt64()), "app", WindowCaptureService.Title(window), true, truncated, nodes)],
            Secure: TrueOrNull(nodes.Any(node => node.Secret == true)));
    }

    internal InputTarget? FocusedEdit(nint window) => GetInputTarget(window, null);

    internal InputTarget? TargetAt(nint window, WinInputActuator.Point point) => GetInputTarget(window, point);

    private static InputTarget? GetInputTarget(nint window, WinInputActuator.Point? point)
    {
        using var apartment = new ComApartment();
        if (!apartment.IsAvailable) return null;
        var automation = CreateAutomation();
        if (automation == 0) return null;
        var element = point is { } p ? ElementFromPoint(automation, p) : GetInterface(automation, 8);
        try
        {
            if (element == 0 || WindowCaptureService.GetForegroundWindow() != window ||
                Property(element, 35, 1) != 0 || Property(element, 28, 0) == 0) return null;
            var controlType = Property(element, 21, 0);
            var bounds = GetBounds(element);
            if (controlType == 0 || (point is null && controlType != 50004) ||
                bounds.Width <= 0 || bounds.Height <= 0) return null;
            var name = ReadBstr(element, 23, out var shortened);
            if (shortened) return null;
            return new InputTarget(name, ReadBstr(element, 30), ReadBstr(element, 29), controlType, bounds);
        }
        finally
        {
            Release(element);
            Release(automation);
        }
    }

    private static void AppendTree(nint element, nint walker, List<Node> nodes, int depth, ref bool truncated)
    {
        if (nodes.Count >= MaxNodes || depth > MaxDepth)
        {
            truncated = true;
            return;
        }
        var type = Property(element, 21, 0);
        var password = Property(element, 35, 1) != 0;
        var className = ReadBstr(element, 30) ?? "";
        var role = type switch
        {
            50000 => "button", 50002 => "checkbox", 50003 => "combobox", 50004 => "edittext",
            50005 => "link", 50007 => "listitem", 50008 => "list", 50011 => "menuitem",
            50013 => "radiobutton", 50019 => "tabitem", 50020 => "textview",
            50030 => "document", 50032 => "window", _ => "control",
        };
        var shortened = false;
        var text = password ? null : ReadBstr(element, 23, out shortened);
        nodes.Add(new Node($"@e{nodes.Count + 1}", role, className, type, Normalize(GetBounds(element)),
            text, password ? null : ReadBstr(element, 29),
            TrueOrNull(type is 50000 or 50002 or 50005 or 50007 or 50011 or 50013 or 50019),
            TrueOrNull(type == 50004), TrueOrNull(Property(element, 26, 0) != 0),
            TrueOrNull(Property(element, 28, 1) == 0), TrueOrNull(password), TrueOrNull(shortened)));
        if (password) return;

        var child = Walk(walker, element, 4); // GetFirstChildElement
        while (child != 0)
        {
            var current = child;
            child = 0;
            try
            {
                AppendTree(current, walker, nodes, depth + 1, ref truncated);
                if (truncated) break;
                child = Walk(walker, current, 6); // GetNextSiblingElement
            }
            finally { Release(current); }
        }
    }

    private static void AddNative(nint window, List<Node> nodes)
    {
        if (!WindowCaptureService.GetWindowRect(window, out var bounds)) return;
        var name = WindowCaptureService.ClassName(window);
        var edit = name.Equals("Edit", StringComparison.OrdinalIgnoreCase) ||
            name.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase);
        var password = edit && (GetWindowLongW(window, -16) & 0x20) != 0;
        // Cross-process GetWindowText only supplies a window caption. UIA owns control text.
        nodes.Add(new Node($"@e{nodes.Count + 1}", edit ? "edittext" : "window", name, 0, Normalize(bounds),
            edit ? null : WindowCaptureService.Title(window), null, null, TrueOrNull(edit), null, null, TrueOrNull(password)));
    }

    private static int[] Normalize(WindowCaptureService.Rect r)
    {
        var width = Math.Max(1, GetSystemMetrics(0) - 1);
        var height = Math.Max(1, GetSystemMetrics(1) - 1);
        return [Scale(r.Left, width), Scale(r.Top, height), Scale(r.Right, width), Scale(r.Bottom, height)];
    }

    private static int Scale(int value, int size) => (int)Math.Clamp((long)value * 999 / size, 0, 999);
    private static bool? TrueOrNull(bool value) => value ? true : null;
    private static nint Method(nint iface, int slot) => (*(nint**)iface)[slot];

    private static nint CreateAutomation()
    {
        var clsid = new Guid("ff48dba4-60ef-4201-aa87-54103eef594e");
        var iid = new Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee");
        return CoCreateInstance(in clsid, 0, 1, in iid, out var result) >= 0 ? result : 0;
    }

    private static nint ElementFromHandle(nint automation, nint window)
    {
        nint element = 0;
        var call = (delegate* unmanaged[Stdcall]<nint, nint, nint*, int>)Method(automation, 6);
        return call(automation, window, &element) >= 0 ? element : 0;
    }

    private static nint ElementFromPoint(nint automation, WinInputActuator.Point point)
    {
        nint element = 0;
        var call = (delegate* unmanaged[Stdcall]<nint, WinInputActuator.Point, nint*, int>)Method(automation, 7);
        return call(automation, point, &element) >= 0 ? element : 0;
    }

    private static WindowCaptureService.Rect GetBounds(nint element)
    {
        var bounds = default(WindowCaptureService.Rect);
        var call = (delegate* unmanaged[Stdcall]<nint, WindowCaptureService.Rect*, int>)Method(element, 43);
        return call(element, &bounds) >= 0 ? bounds : default;
    }

    private static nint GetInterface(nint iface, int slot)
    {
        nint result = 0;
        var call = (delegate* unmanaged[Stdcall]<nint, nint*, int>)Method(iface, slot);
        return call(iface, &result) >= 0 ? result : 0;
    }

    private static nint Walk(nint walker, nint element, int slot)
    {
        nint result = 0;
        var call = (delegate* unmanaged[Stdcall]<nint, nint, nint*, int>)Method(walker, slot);
        return call(walker, element, &result) >= 0 ? result : 0;
    }

    private static int Property(nint element, int slot, int fallback)
    {
        int result = 0;
        var call = (delegate* unmanaged[Stdcall]<nint, int*, int>)Method(element, slot);
        return call(element, &result) >= 0 ? result : fallback;
    }

    private static string? ReadBstr(nint element, int slot) => ReadBstr(element, slot, out _);

    private static string? ReadBstr(nint element, int slot, out bool truncated)
    {
        truncated = false;
        var ptr = GetInterface(element, slot);
        if (ptr == 0) return null;
        try
        {
            var size = Marshal.ReadInt32(ptr, -4) / sizeof(char);
            truncated = size > MaxText;
            var length = Math.Min(MaxText, size);
            if (truncated && char.IsHighSurrogate((char)Marshal.ReadInt16(ptr, (length - 1) * sizeof(char)))) length--;
            return length > 0 ? Marshal.PtrToStringUni(ptr, length) : null;
        }
        finally { Marshal.FreeBSTR(ptr); }
    }

    private static void Release(nint iface)
    {
        if (iface != 0) Marshal.Release(iface);
    }

    private readonly struct ComApartment : IDisposable
    {
        private readonly int _result;
        public ComApartment() => _result = CoInitializeEx(0, 0);
        public bool IsAvailable => _result >= 0 || _result == unchecked((int)0x80010106); // Already an STA.
        public void Dispose() { if (_result >= 0) CoUninitialize(); }
    }

    [DllImport("ole32.dll")] private static extern int CoInitializeEx(nint reserved, uint mode);
    [DllImport("ole32.dll")] private static extern void CoUninitialize();
    [DllImport("ole32.dll")] private static extern int CoCreateInstance(in Guid clsid, nint outer, uint context, in Guid iid, out nint result);
    [DllImport("user32.dll", ExactSpelling = true)] private static extern int GetWindowLongW(nint window, int index);
    [DllImport("user32.dll")] internal static extern int GetSystemMetrics(int index);
}
