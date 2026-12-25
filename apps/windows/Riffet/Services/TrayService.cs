using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;
using Riffet.Shell;

namespace Riffet.Services;

public sealed class TrayService(AppModel model) : IDisposable
{
    private const uint TrayMessage = 0x8001;
    private NativeMessageWindow? _window;
    private uint _taskbarCreated;
    private int _badgeCount;
    private bool _registered;
    private bool _changingWsl;
    private nint _icon;

    public void Start()
    {
        if (_window is not null) return;
        _taskbarCreated = RegisterWindowMessageW("TaskbarCreated");
        _icon = LoadIconW(0, 32512); // Shared system app icon.
        _window = new NativeMessageWindow(messageOnly: false, OnMessage);
        AddIcon();
    }

    public void UpdateBadgeCount(int count)
    {
        _badgeCount = Math.Max(0, count);
        if (!_registered) return;
        var data = IconData();
        Shell_NotifyIconW(1, ref data);
    }

    private void AddIcon()
    {
        var data = IconData();
        _registered = Shell_NotifyIconW(0, ref data);
    }

    private NotifyIconData IconData() => new()
    {
        Size = (uint)Marshal.SizeOf<NotifyIconData>(),
        Window = _window?.Handle ?? 0,
        Id = 1,
        Flags = 7, // NIF_MESSAGE | NIF_ICON | NIF_TIP
        Callback = TrayMessage,
        Icon = _icon,
        Tip = _badgeCount == 0 ? "Riffet" : $"Riffet · 收件箱 ({_badgeCount})",
        Info = "",
        InfoTitle = "",
    };

    private nint? OnMessage(nint window, uint message, nint wParam, nint lParam)
    {
        if (message == _taskbarCreated) AddIcon();
        if (message != TrayMessage) return null;
        var queue = DispatcherQueue.GetForCurrentThread();
        if (lParam == 0x0202) queue.TryEnqueue(global::Riffet.App.Router.ShowMainWindow); // WM_LBUTTONUP
        if (lParam == 0x0205) queue.TryEnqueue(() => ShowMenu(window)); // WM_RBUTTONUP
        return 0;
    }

    private void ShowMenu(nint window)
    {
        var menu = CreatePopupMenu();
        if (menu == 0) return;
        uint selected;
        try
        {
            AppendMenuW(menu, 0, 1, "打开 Riffet");
            AppendMenuW(menu, 0, 2, "快速提问");
            AppendMenuW(menu, 0, 3, "设置");
            AppendMenuW(menu, _changingWsl ? 1u : 0, 4, "启动或重启 WSL 服务");
            AppendMenuW(menu, 0x800, 0, null);
            AppendMenuW(menu, 0, 5, "退出");
            if (!GetCursorPos(out var point)) return;
            SetForegroundWindow(window);
            selected = TrackPopupMenu(menu, 0x102, point.X, point.Y, 0, window, 0);
            PostMessageW(window, 0, 0, 0);
        }
        finally { DestroyMenu(menu); }

        switch (selected)
        {
            case 1: global::Riffet.App.Router.ShowMainWindow(); break;
            case 2: global::Riffet.App.Router.ShowQuickPrompt(); break;
            case 3: global::Riffet.App.Router.OpenSettings(); break;
            case 4: _ = ChangeWslAsync(); break;
            case 5: (Microsoft.UI.Xaml.Application.Current as global::Riffet.App)?.ExitApplication(); break;
        }
    }

    private async Task ChangeWslAsync()
    {
        if (_changingWsl) return;
        _changingWsl = true;
        try
        {
            var result = await model.WslHost.ProbeAsync(model.ActiveServer?.WslDistro ?? model.Preferences.PreferredWslDistro);
            if (_window is null) return;
            if (result.Distro is { } distro)
            {
                var ok = result.Presence == Core.Server.WslServerPresence.RunningAdopted
                    ? await model.WslHost.RestartServerAsync(distro)
                    : await model.WslHost.StartServerAsync(distro);
                if (ok) return;
            }
            if (_window is not null) global::Riffet.App.Router.OpenSettings();
        }
        catch (Exception ex) { System.Diagnostics.Debug.WriteLine(ex); }
        finally { _changingWsl = false; }
    }

    public void Dispose()
    {
        if (_window is null) return;
        model.Notifications.Dispose();
        if (_registered)
        {
            var data = IconData();
            Shell_NotifyIconW(2, ref data);
            _registered = false;
        }
        _window.Dispose();
        _window = null;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NotifyIconData
    {
        public uint Size;
        public nint Window;
        public uint Id, Flags, Callback;
        public nint Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Tip;
        public uint State, StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Info;
        public uint TimeoutOrVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string InfoTitle;
        public uint InfoFlags;
        public Guid Guid;
        public nint BalloonIcon;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern bool Shell_NotifyIconW(uint message, ref NotifyIconData data);
    [DllImport("user32.dll", ExactSpelling = true)] private static extern nint LoadIconW(nint instance, nint resource);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern uint RegisterWindowMessageW(string name);
    [DllImport("user32.dll")] private static extern nint CreatePopupMenu();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern bool AppendMenuW(nint menu, uint flags, nuint id, string? title);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(nint window);
    [DllImport("user32.dll")] private static extern uint TrackPopupMenu(nint menu, uint flags, int x, int y, int reserved, nint window, nint rect);
    [DllImport("user32.dll")] private static extern bool DestroyMenu(nint menu);
    [DllImport("user32.dll", ExactSpelling = true)] private static extern bool PostMessageW(nint window, uint message, nint wParam, nint lParam);
}
