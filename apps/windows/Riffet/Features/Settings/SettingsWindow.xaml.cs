using System.Collections.Specialized;
using System.ComponentModel;
using System.Diagnostics;
using System.Security;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.Win32;
using Riffet.Shell;
using Riffet.Core.Server;
using Riffet.Core.State;
using Riffet.Features.Home;
using Riffet.Server;
using Riffet.Services;
using Riffet.Theme;
using Riffet.Theme.Controls;
using Riffet.Theme.Generated;
using Windows.Graphics;
using Windows.System;

namespace Riffet.Features.Settings;

public sealed partial class SettingsWindow : Window
{
    private readonly AppModel _model;
    private StackPanel? _servers;
    private NoticeBar? _actionError;
    private bool _deviceBusy;
    private bool _wslBusy;
    private bool _closed;

    public SettingsWindow(AppModel model)
    {
        _model = model;
        InitializeComponent();
        var area = Microsoft.UI.Windowing.DisplayArea.GetFromWindowId(AppWindow.Id,
            Microsoft.UI.Windowing.DisplayAreaFallback.Nearest).WorkArea;
        AppWindow.Resize(new SizeInt32(Math.Min(area.Width, 960), Math.Min(area.Height, 720)));
        _model.PropertyChanged += ModelChanged;
        _model.Servers.CollectionChanged += ServersChanged;
        ThemeManager.Current.Changed += ApplyTheme;
        Closed += OnClosed;
        var shortcut = new KeyboardAccelerator { Key = (VirtualKey)188, Modifiers = VirtualKeyModifiers.Control };
        shortcut.Invoked += (_, e) => { e.Handled = true; Activate(); };
        Navigation.KeyboardAccelerators.Add(shortcut);
        ApplyTheme();
        NavigateToSection("general");
    }

    public void NavigateToSection(string section)
    {
        var key = section.Trim().ToLowerInvariant() switch
        {
            "theme" => "appearance",
            "layout" => "workbench",
            "hotkeys" => "shortcuts",
            "notifications" or "privacy" => "security",
            "connection" or "servers" or "wsl" => "connections",
            "files" => "editor",
            "updates" => "about",
            var id => id,
        };
        var items = Navigation.MenuItems.Concat(Navigation.FooterMenuItems).OfType<NavigationViewItem>();
        var webSection = WebHandoffRoutes.ServerSettingsEntries.Any(entry => entry.Section == key);
        Navigation.SelectedItem = items.FirstOrDefault(item => (string)item.Tag == (webSection ? "server-management" : key))
            ?? items.First();
    }

    private void OnClosed(object sender, WindowEventArgs e)
    {
        _closed = true;
        _model.PropertyChanged -= ModelChanged;
        _model.Servers.CollectionChanged -= ServersChanged;
        ThemeManager.Current.Changed -= ApplyTheme;
        _servers = null;
    }

    private void ApplyTheme() => Navigation.RequestedTheme =
        ThemeManager.Current.IsDark ? ElementTheme.Dark : ElementTheme.Light;

    private void ModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.ActiveServer)) FillServers();
    }

    private void ServersChanged(object? sender, NotifyCollectionChangedEventArgs e) => FillServers();

    private void SelectSection(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        if (args.SelectedItem is not NavigationViewItem { Tag: string section }) return;
        _servers = null;
        Page.Children.Clear();
        _actionError = new NoticeBar { Visibility = Visibility.Collapsed };
        Page.Children.Add(_actionError);
        PageScroll.ChangeView(null, 0, null, disableAnimation: true);
        switch (section)
        {
            case "general": General(); break;
            case "appearance": Appearance(); break;
            case "workbench": Workbench(); break;
            case "shortcuts": ShortcutSettings(); break;
            case "security": Security(); break;
            case "connections": Connections(); break;
            case "editor": Editor(); break;
            case "about": About(); break;
            case "server-management": ServerManagement(); break;
        }
    }

    private void General()
    {
        var p = _model.Preferences;
        AddSwitch("关闭窗口时最小化到托盘", p.CloseToTray,
            enabled => _model.UpdatePreferences(old => old with { CloseToTray = enabled }));
        AddSwitch("开机自启", p.LaunchAtLogin, enabled =>
        {
            _model.ShellIntegration.SetLaunchAtLogin(enabled);
            _model.UpdatePreferences(old => old with { LaunchAtLogin = enabled });
        });
        var explorerEnabled = false;
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Classes\Directory\Background\shell\Riffet");
            explorerEnabled = key is not null;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or SecurityException or IOException) { }
        AddSwitch("资源管理器右键菜单", explorerEnabled, _model.ShellIntegration.SetExplorerContextMenu);
    }

    private void Appearance()
    {
        var p = _model.Preferences;
        AddChoice("色板", Palettes.All, palette => palette.Name,
            Palettes.ById(p.ThemeId), palette => _model.UpdatePreferences(old => old with { ThemeId = palette.Id }));
        AddChoice("主题模式", Enum.GetValues<ThemePreferenceMode>(),
            mode => mode switch { ThemePreferenceMode.Light => "浅色", ThemePreferenceMode.Dark => "深色", _ => "跟随系统" },
            p.ThemeMode, mode => _model.UpdatePreferences(old => old with { ThemeMode = mode }));
        AddNumber("字体缩放（%）", p.FontScale * 100, 75, 200, 5,
            value => _model.UpdatePreferences(old => old with { FontScale = value / 100 }));
    }

    private void Workbench()
    {
        var p = _model.Preferences;
        AddNumber("阅读列宽", p.ReadingColumnWidth, 640, 1600, Space.Sm,
            value => _model.UpdatePreferences(old => old with { ReadingColumnWidth = value }));
        AddNumber("侧栏宽度", p.SidebarWidth, 210, 400, Space.Sm,
            value => _model.UpdatePreferences(old => old with { SidebarWidth = value }));
        AddNumber("检查器宽度", p.RightPanelWidth, 300, 1600, Space.Sm,
            value => _model.UpdatePreferences(old => old with { RightPanelWidth = value }));
        AddNumber("终端高度", p.TerminalHeight, 140, 720, Space.Sm,
            value => _model.UpdatePreferences(old => old with { TerminalHeight = value }));
        AddChoice("会话排序", Enum.GetValues<SessionListSortMode>(),
            mode => mode == SessionListSortMode.ProjectGrouped ? "按项目分组" : "按时间平铺",
            p.SessionSortMode, mode => _model.UpdatePreferences(old => old with { SessionSortMode = mode }));
    }

    private void ShortcutSettings()
    {
        var p = _model.Preferences;
        var prompt = new TextBox { Header = "全局快捷提问", Text = p.GlobalQuickPromptHotkey ?? "" };
        var dictation = new TextBox { Header = "全局语音输入", Text = p.GlobalDictationHotkey ?? "" };
        var notice = new NoticeBar { Visibility = Visibility.Collapsed };
        Page.Children.Add(prompt);
        Page.Children.Add(dictation);
        Page.Children.Add(ActionButton("保存热键", () =>
        {
            var first = prompt.Text.Trim();
            var second = dictation.Text.Trim();
            var firstValid = GlobalHotkeyService.TryParse(first, out var firstModifiers, out var firstKey);
            var secondValid = GlobalHotkeyService.TryParse(second, out var secondModifiers, out var secondKey);
            if ((!firstValid && first.Length > 0) || (!secondValid && second.Length > 0))
            {
                ShowNotice(notice, "请输入有效热键，如 Ctrl+Shift+V，或留空以停用。", NoticeTone.Warning);
                return Task.CompletedTask;
            }
            if (firstValid && secondValid && firstModifiers == secondModifiers && firstKey == secondKey)
            {
                ShowNotice(notice, "请为两个操作设置不同的热键。", NoticeTone.Warning);
                return Task.CompletedTask;
            }

            _model.Hotkeys.RegisterDefaults(first, second);
            _model.UpdatePreferences(old => old with
            {
                GlobalQuickPromptHotkey = first.Length == 0 ? null : first,
                GlobalDictationHotkey = second.Length == 0 ? null : second,
            });
            ShowNotice(notice, "热键已保存。");
            return Task.CompletedTask;
        }));
        Page.Children.Add(notice);

        Heading("工作台快捷键");
        foreach (var shortcut in Shortcuts.All.GroupBy(spec => spec.Id))
        {
            var row = new Grid { ColumnSpacing = Space.Sm };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.Children.Add(Label(ShortcutLabel(shortcut.Key)));
            var chords = Label(string.Join("  /  ", shortcut.Select(spec => spec.DisplayHint)));
            Grid.SetColumn(chords, 1);
            row.Children.Add(chords);
            Page.Children.Add(row);
        }
    }

    private void Security()
    {
        var p = _model.Preferences;
        AddSwitch("Toast 通知", p.NotificationsEnabled,
            enabled => _model.UpdatePreferences(old => old with { NotificationsEnabled = enabled }));
        AddSwitch("审批前要求 Windows Hello 验证", p.RequireHelloForApprovals,
            enabled => _model.UpdatePreferences(old => old with { RequireHelloForApprovals = enabled }));

        Heading("设备控制 T0/T1");
        var notice = new NoticeBar { Visibility = Visibility.Collapsed };
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = Space.Sm };
        buttons.Children.Add(ActionButton("允许设备控制", () => SetDeviceControlAsync(true, notice)));
        buttons.Children.Add(ActionButton("停用设备控制", () => SetDeviceControlAsync(false, notice)));
        Page.Children.Add(buttons);
        Page.Children.Add(notice);
    }

    private async Task SetDeviceControlAsync(bool enabled, NoticeBar notice)
    {
        if (_deviceBusy) return;
        if (_model.ActiveServer is not { } server)
        {
            ShowNotice(notice, "连接服务器后可设置设备控制。", NoticeTone.Warning);
            return;
        }
        _deviceBusy = true;
        try
        {
            if (enabled && !await _model.Hello.VerifyAsync($"允许 {server.Name} 使用设备控制"))
            {
                ShowNotice(notice, "Windows Hello 验证未通过。", NoticeTone.Warning);
                return;
            }

            if (_closed || _model.ActiveServer != server
                || _model.Host.QuerySummary() is not { Connected: true } host
                || !string.Equals(host.BaseUrl.TrimEnd('/'), server.BaseUrl.TrimEnd('/'), StringComparison.OrdinalIgnoreCase))
            {
                ShowNotice(notice, "服务器连接已变化，请重试。", NoticeTone.Warning);
                return;
            }
            var result = _model.Host.SetDeviceControl(enabled);
            var confirmed = result.Data is { ValueKind: JsonValueKind.Object } data
                && data.TryGetProperty("enabled", out var value)
                && value.ValueKind == (enabled ? JsonValueKind.True : JsonValueKind.False);
            ShowNotice(notice, result.Ok && confirmed
                    ? $"{server.Name} 的设备控制已{(enabled ? "开启" : "关闭")}。"
                    : result.Error?.Message ?? "无法更新设备控制。",
                result.Ok && confirmed ? NoticeTone.Neutral : NoticeTone.Warning);
        }
        finally { _deviceBusy = false; }
    }

    private void Connections()
    {
        Heading("本机 WSL 2 服务");
        var wsl = new StackPanel { Spacing = Space.Sm };
        Page.Children.Add(wsl);
        var notice = new NoticeBar { Visibility = Visibility.Collapsed };
        Page.Children.Add(notice);
        _ = RefreshWslAsync(wsl, notice);

        Heading("已保存的服务器");
        _servers = new StackPanel { Spacing = Space.Sm };
        Page.Children.Add(_servers);
        FillServers();

        var pairing = new ServerConnectionView();
        pairing.Bind(_model, remoteOnly: true);
        Page.Children.Add(pairing);
    }

    private async Task RefreshWslAsync(StackPanel container, NoticeBar notice)
    {
        WslProbeResult probe;
        try { probe = await _model.WslHost.ProbeAsync(_model.Preferences.PreferredWslDistro); }
        catch (Exception ex) when (ex is IOException or Win32Exception or HttpRequestException)
        {
            ShowNotice(notice, "无法检测本机 WSL 2 服务。", NoticeTone.Warning);
            return;
        }
        if (_closed) return;
        container.Children.Clear();
        var label = probe.Presence switch
        {
            WslServerPresence.RunningAdopted => "运行中",
            WslServerPresence.InstalledStopped => "已停止",
            WslServerPresence.WslWithoutRiffet => "发行版未安装 Riffet",
            _ => "未检测到 WSL 2 发行版",
        };
        container.Children.Add(Label(probe.Distro is { } distro ? $"{distro} · {label}" : label));

        if (probe.Presence == WslServerPresence.NoWsl || probe.Distro is null)
        {
            container.Children.Add(ActionButton("安装 WSL 2", async () =>
            {
                await Launcher.LaunchUriAsync(new Uri("https://learn.microsoft.com/windows/wsl/install"));
            }));
            return;
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = Space.Sm };
        container.Children.Add(actions);
        if (probe.Presence == WslServerPresence.WslWithoutRiffet)
            actions.Children.Add(ActionButton("安装 Riffet", () => RunWslAsync(container, notice, probe, "install")));
        else
        {
            var running = probe.Presence == WslServerPresence.RunningAdopted;
            if (!running) actions.Children.Add(ActionButton("启动", () => RunWslAsync(container, notice, probe, "start")));
            if (running)
            {
                actions.Children.Add(ActionButton("停止", () => RunWslAsync(container, notice, probe, "stop")));
                actions.Children.Add(ActionButton("重启", () => RunWslAsync(container, notice, probe, "restart")));
            }
        }
        if (probe.Daemon is { } daemon && probe.Presence == WslServerPresence.RunningAdopted)
        {
            actions.Children.Add(ActionButton("连接", async () =>
            {
                var previous = _model.ActiveServer;
                if (!await _model.WslHost.EnsureAutoPairedAsync(daemon, Environment.MachineName))
                {
                    ShowNotice(notice, "本机服务配对失败。", NoticeTone.Warning);
                    return;
                }
                if (_closed || _model.ActiveServer != previous) return;
                var existing = _model.Servers.FirstOrDefault(server => server.Id == $"wsl:{daemon.Distro}");
                var entry = new SavedServerEntry($"wsl:{daemon.Distro}", $"本机 WSL ({daemon.Distro})", daemon.BaseUrl,
                    IsWslLocal: true, WslDistro: daemon.Distro, AddedAt: existing?.AddedAt ?? DateTimeOffset.UtcNow);
                _model.UpsertServer(entry);
                _model.ConnectToServer(entry);
            }));
        }
    }

    private async Task RunWslAsync(StackPanel container, NoticeBar notice, WslProbeResult probe, string action)
    {
        if (_wslBusy || probe.Distro is not { } distro) return;
        _wslBusy = true;
        foreach (var child in container.Children.OfType<StackPanel>())
            foreach (var button in child.Children.OfType<Button>()) button.IsEnabled = false;
        ShowNotice(notice, null);
        var error = false;
        try
        {
            var ok = action switch
            {
                "start" => await _model.WslHost.StartServerAsync(distro),
                "stop" => await _model.WslHost.StopServerAsync(distro),
                "restart" => await _model.WslHost.RestartServerAsync(distro),
                "install" => (await _model.WslHost.InstallInWslAsync(distro)).Ok,
                _ => false,
            };
            error = !ok;
        }
        finally
        {
            try { if (!_closed) await RefreshWslAsync(container, notice); }
            finally { _wslBusy = false; }
        }
        if (error) ShowNotice(notice, "WSL 服务操作失败。", NoticeTone.Warning);
    }

    private void FillServers()
    {
        if (_servers is not { } rows) return;
        rows.Children.Clear();
        foreach (var server in _model.Servers)
        {
            var row = new Grid { ColumnSpacing = Space.Sm };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.Children.Add(Label($"{server.Name}\n{server.BaseUrl}"));
            var active = _model.ActiveServer?.Id == server.Id;
            var connect = ActionButton(active ? "当前服务器" : "切换", () =>
            {
                _model.ConnectToServer(server);
                return Task.CompletedTask;
            });
            connect.IsEnabled = !active;
            Grid.SetColumn(connect, 1);
            row.Children.Add(connect);
            var forget = ActionButton("忘记", async () =>
            {
                var dialog = new ContentDialog
                {
                    XamlRoot = Navigation.XamlRoot,
                    Title = $"忘记 {server.Name}？",
                    Content = "再次连接需要重新配对。",
                    PrimaryButtonText = "忘记",
                    CloseButtonText = "取消",
                    DefaultButton = ContentDialogButton.Close,
                };
                if (await dialog.ShowAsync() == ContentDialogResult.Primary) _model.ForgetServer(server);
            });
            Grid.SetColumn(forget, 2);
            row.Children.Add(forget);
            rows.Children.Add(row);
        }
    }

    private void Editor()
    {
        var editor = new TextBox
        {
            Header = "编辑器命令",
            PlaceholderText = "code / cursor",
            Text = _model.Preferences.PreferredEditorCommand,
        };
        Page.Children.Add(editor);
        Page.Children.Add(ActionButton("保存", () =>
        {
            _model.UpdatePreferences(old => old with { PreferredEditorCommand = editor.Text.Trim() });
            return Task.CompletedTask;
        }));
    }

    private void About()
    {
        Page.Children.Add(Label($"当前版本 {_model.Updates.CurrentVersion}"));
        var notice = new NoticeBar { Visibility = Visibility.Collapsed };
        Page.Children.Add(ActionButton("检查更新", async () =>
        {
            var update = await _model.Updates.CheckForUpdatesAsync();
            ShowNotice(notice, update is null ? "当前没有可安装的更新。" : "有可用更新。");
            if (update is null || _closed || notice.XamlRoot is null) return;
            var confirm = new ContentDialog
            {
                XamlRoot = notice.XamlRoot,
                Title = "安装更新",
                Content = "Riffet 将重新启动。",
                PrimaryButtonText = "安装并重启",
                CloseButtonText = "取消",
            };
            if (await confirm.ShowAsync() == ContentDialogResult.Primary
                && !await _model.Updates.DownloadAndApplyAsync(update))
                ShowNotice(notice, "无法安装更新。", NoticeTone.Warning);
        }));
        Page.Children.Add(notice);
    }

    private void ServerManagement()
    {
        var notice = new NoticeBar { Visibility = Visibility.Collapsed };
        Page.Children.Add(notice);
        foreach (var entry in WebHandoffRoutes.ServerSettingsEntries)
        {
            var icon = new FontIcon { Glyph = "\uE8A7", FontSize = Riffet.Theme.Generated.FontSize.Xs };
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = Space.Sm };
            row.Children.Add(Label(entry.Title));
            row.Children.Add(icon);
            var button = ActionButton(entry.Title, async () =>
            {
                var opened = await _model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Settings, Section: entry.Section));
                ShowNotice(notice, opened ? null : "连接服务器后可在 Web 中打开设置。", NoticeTone.Warning);
            });
            button.Content = row;
            AutomationProperties.SetName(button, $"{entry.Title}（在 Web 中打开）");
            Page.Children.Add(button);
        }
    }

    private void Heading(string title)
    {
        var heading = Label(title);
        RiffetFont.BarTitle().ApplyTo(heading);
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level2);
        Page.Children.Add(heading);
    }

    private static TextBlock Label(string text)
    {
        var label = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap };
        RiffetFont.Body().ApplyTo(label);
        return label;
    }

    private void AddSwitch(string label, bool value, Action<bool> apply)
    {
        var control = new RiffetSwitch { Header = label, IsOn = value };
        control.Toggled += (_, _) =>
        {
            if (control.IsOn == value) return;
            value = control.IsOn;
            apply(value);
        };
        Page.Children.Add(control);
    }

    private void AddNumber(string label, double value, double minimum, double maximum, double step, Action<double> apply)
    {
        var field = new NumberBox
        {
            Header = label, Minimum = minimum, Maximum = maximum, Value = value, SmallChange = step,
            SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Inline,
        };
        field.ValueChanged += (_, args) => { if (double.IsFinite(args.NewValue)) apply(args.NewValue); };
        Page.Children.Add(field);
    }

    private void AddChoice<T>(string label, IEnumerable<T> values, Func<T, string> display, T current, Action<T> apply)
        where T : notnull
    {
        var field = new ComboBox { Header = label, HorizontalAlignment = HorizontalAlignment.Stretch };
        foreach (var value in values)
        {
            var item = new ComboBoxItem { Content = display(value), Tag = value };
            field.Items.Add(item);
            if (EqualityComparer<T>.Default.Equals(current, value)) field.SelectedItem = item;
        }
        field.SelectionChanged += (_, _) =>
        {
            if (field.SelectedItem is ComboBoxItem { Tag: T selection }) apply(selection);
        };
        Page.Children.Add(field);
    }

    private Button ActionButton(string label, Func<Task> action)
    {
        var button = new Button { Content = label };
        button.Click += async (_, _) =>
        {
            button.IsEnabled = false;
            var notice = _actionError;
            if (notice is not null) ShowNotice(notice, null);
            try { await action(); }
            catch (Exception ex)
            {
                Debug.WriteLine(ex);
                if (!_closed && notice is not null && notice == _actionError)
                    ShowNotice(notice, "操作失败，请重试。", NoticeTone.Warning);
            }
            finally { button.IsEnabled = true; }
        };
        return button;
    }

    private static void ShowNotice(NoticeBar notice, string? message, NoticeTone tone = NoticeTone.Neutral)
    {
        notice.Message = message ?? "";
        notice.Tone = tone;
        notice.Visibility = string.IsNullOrWhiteSpace(message) ? Visibility.Collapsed : Visibility.Visible;
    }

    private static string ShortcutLabel(string id) => id switch
    {
        "search" => "搜索",
        "commandPalette" => "命令面板",
        "toggleSidebar" => "切换侧栏",
        "toggleTerminal" => "切换终端",
        "newSession" => "新会话",
        "searchContent" => "搜索会话内容",
        "refresh" => "刷新",
        "textBigger" => "放大字号",
        "textSmaller" => "缩小字号",
        "textReset" => "重置字号",
        "toggleInspector" => "切换检查器",
        "showChanges" => "打开变更",
        "showFiles" => "打开文件",
        "inspectorFullscreen" => "检查器全屏",
        "openMarks" => "收藏",
        "openTasks" => "任务",
        "openExtensions" => "扩展",
        "openStats" => "统计",
        "previousSession" => "上一个会话",
        "nextSession" => "下一个会话",
        "tabGoTo" => "跳到标签页",
        "tabLast" => "最后一个标签页",
        "tabPrevious" => "上一个标签页",
        "tabNext" => "下一个标签页",
        "tabClose" => "关闭标签页",
        "tabReopen" => "重新打开标签页",
        "paneSplit" => "拆分窗格",
        "paneFocusPrev" => "聚焦上一个窗格",
        "paneFocusNext" => "聚焦下一个窗格",
        "sessionInfo" => "会话详情",
        "switchView" => "切换会话视图",
        "toggleChatTerminal" => "切换会话终端",
        "find" => "查找",
        "findNext" => "下一个匹配",
        "findPrevious" => "上一个匹配",
        "interrupt" => "中断",
        "send" => "发送",
        "openInNewWindow" => "在新窗口中打开",
        "quickOpen" => "快速打开",
        "quickPrompt" => "快捷提问",
        _ => id,
    };
}
