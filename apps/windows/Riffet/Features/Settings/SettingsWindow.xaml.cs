using System.Collections.Specialized;
using System.ComponentModel;
using System.Diagnostics;
using System.Security;
using System.Text.Json;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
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
using Windows.System;

namespace Riffet.Features.Settings;

public sealed partial class SettingsWindow : Window
{
    private static readonly (string Key, string Name, string Icon)[] Sections =
    [
        ("general", "通用", "Settings2"),
        ("appearance", "外观与主题", "Palette"),
        ("workbench", "排版与工作台", "PanelsTopLeft"),
        ("shortcuts", "快捷键", "Keyboard"),
        ("security", "通知与安全", "Bell"),
        ("connections", "连接与服务", "Network"),
        ("editor", "文件与编辑器", "FileCode"),
        ("about", "更新与关于", "Info"),
        ("server-management", "服务器管理", "ExternalLink"),
    ];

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
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(TitleBar);
        TitleBar.Height = InterfaceStyles.Riffet.Header;
        WindowTitle.Margin = new Thickness(Space.Xl, 0, 0, 0);
        RiffetFont.BarTitle().ApplyTo(WindowTitle);
        Navigation.Padding = new Thickness(Space.Sm, Space.Md, Space.Sm, Space.Sm);
        PageSurface.Margin = new Thickness(0, 0, Space.Sm, Space.Sm);
        PageSurface.CornerRadius = new CornerRadius(InterfaceStyles.Riffet.CardRadius);
        var captions = new List<TextBlock>();
        foreach (var (_, name, icon) in Sections)
        {
            var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = Space.Md };
            content.Children.Add(new RiffetIcon { NameKey = icon, VerticalAlignment = VerticalAlignment.Center });
            var caption = new TextBlock { Text = name, VerticalAlignment = VerticalAlignment.Center };
            RiffetFont.Label().ApplyTo(caption);
            captions.Add(caption);
            content.Children.Add(caption);
            var item = new ListViewItem
            {
                Content = content,
                Foreground = ThemeManager.Brush("RiffetFg2Brush"),
                Padding = new Thickness(Space.Md, 0, Space.Md, 0),
                Margin = new Thickness(0, Space.Xxs, 0, Space.Xxs),
                Height = InterfaceStyles.Riffet.SidebarRow,
                CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
            };
            AutomationProperties.SetName(item, name);
            Navigation.Items.Add(item);
        }
        Root.SizeChanged += (_, args) =>
        {
            const double compactWidth = 640;
            var compact = args.NewSize.Width < compactWidth;
            if (args.PreviousSize.Width > 0 && compact == (args.PreviousSize.Width < compactWidth)) return;
            SideColumn.Width = new GridLength(compact ? 60 : 204);
            Page.Padding = new Thickness(compact ? Space.Lg : Space.Xxl);
            for (var i = 0; i < captions.Count; i++)
            {
                captions[i].Visibility = compact ? Visibility.Collapsed : Visibility.Visible;
                ToolTipService.SetToolTip((ListViewItem)Navigation.Items[i], compact ? captions[i].Text : null);
            }
        };
        WindowRouter.SetInitialBounds(this, 900, 634);
        _model.PropertyChanged += ModelChanged;
        _model.Servers.CollectionChanged += ServersChanged;
        ThemeManager.Current.Changed += ApplyTheme;
        Closed += OnClosed;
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
        if (WebHandoffRoutes.ServerSettingsEntries.Any(entry => entry.Section == key)) key = "server-management";
        Navigation.SelectedIndex = Math.Max(0, Array.FindIndex(Sections, section => section.Key == key));
    }

    private void OnClosed(object sender, WindowEventArgs e)
    {
        _closed = true;
        _model.PropertyChanged -= ModelChanged;
        _model.Servers.CollectionChanged -= ServersChanged;
        ThemeManager.Current.Changed -= ApplyTheme;
        _servers = null;
    }

    private void ApplyTheme()
    {
        var dark = ThemeManager.Current.IsDark;
        Root.RequestedTheme = dark ? ElementTheme.Dark : ElementTheme.Light;
        PageSurface.Background = ThemeManager.Brush(dark ? "RiffetBgBrush" : "RiffetBgSubtleBrush");
        if (Microsoft.UI.Windowing.AppWindowTitleBar.IsCustomizationSupported())
            AppWindow.TitleBar.ButtonForegroundColor = ThemeManager.ToWinColor(ThemeManager.Current.Palette.Fg);
    }

    private void ModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.ActiveServer)) FillServers();
    }

    private void ServersChanged(object? sender, NotifyCollectionChangedEventArgs e) => FillServers();

    private void SelectSection(object sender, SelectionChangedEventArgs args)
    {
        if (Navigation.SelectedIndex < 0) return;
        var (section, name, _) = Sections[Navigation.SelectedIndex];
        _servers = null;
        Page.Children.Clear();
        var title = Label(name);
        title.FontSize = FontSize.Xl;
        title.LineHeight = FontSize.XlLineHeight;
        title.FontWeight = FontWeights.SemiBold;
        title.Margin = new Thickness(0, 0, 0, Space.Lg);
        AutomationProperties.SetHeadingLevel(title, AutomationHeadingLevel.Level1);
        Page.Children.Add(title);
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
        var previews = new Grid { ColumnSpacing = Space.Md, Margin = new Thickness(0, Space.Lg, 0, Space.Lg) };
        var theme = Palettes.ById(p.ThemeId);
        var modes = Enum.GetValues<ThemePreferenceMode>();
        foreach (var mode in modes)
        {
            var title = mode switch { ThemePreferenceMode.Light => "浅色", ThemePreferenceMode.Dark => "深色", _ => "跟随系统" };
            var option = new RadioButton
            {
                Style = (Style)Root.Resources["ModeOption"],
                Content = Preview(mode, theme),
                CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
                FontFamily = RiffetFont.UiFamily,
                FontSize = FontSize.Sm,
                Foreground = ThemeManager.Brush("RiffetFgBrush"),
                Tag = title,
                IsChecked = p.ThemeMode == mode,
            };
            AutomationProperties.SetName(option, title);
            option.Checked += (_, _) => _model.UpdatePreferences(old => old with { ThemeMode = mode });
            Grid.SetColumn(option, previews.ColumnDefinitions.Count);
            previews.ColumnDefinitions.Add(new ColumnDefinition());
            previews.Children.Add(option);
        }
        AddContent(previews);

        Heading("主题");
        AddChoice("配色", Palettes.All, palette => palette.Name, theme, palette =>
        {
            _model.UpdatePreferences(old => old with { ThemeId = palette.Id });
            foreach (RadioButton option in previews.Children)
                option.Content = Preview(modes[Grid.GetColumn(option)], palette);
        });
        AddNumber("字体缩放（%）", p.FontScale * 100, 75, 200, 5,
            value => _model.UpdatePreferences(old => old with { FontScale = value / 100 }));
    }

    private static Grid Preview(ThemePreferenceMode mode, ThemeDefinition theme)
    {
        var preview = new Grid { Height = 104, CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius) };
        var colors = mode switch
        {
            ThemePreferenceMode.Light => new[] { theme.Light },
            ThemePreferenceMode.Dark => new[] { theme.Dark },
            _ => new[] { theme.Light, theme.Dark },
        };
        foreach (var palette in colors)
        {
            var window = new Grid { Background = ThemeManager.ToBrush(palette.BgMuted), Padding = new Thickness(Space.Sm) };
            window.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            window.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(3, GridUnitType.Star) });
            var sidebar = new StackPanel { Spacing = Space.Sm, Padding = new Thickness(Space.Xs, Space.Md, Space.Sm, 0) };
            var conversation = new StackPanel
            {
                Background = ThemeManager.ToBrush(palette.Bg),
                CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
                Padding = new Thickness(Space.Sm, Space.Lg, Space.Sm, Space.Sm),
                Spacing = Space.Xs,
            };
            conversation.Children.Add(new Border
            {
                Background = ThemeManager.ToBrush(palette.AccentSoft),
                Height = Space.Md, Margin = new Thickness(Space.Lg, 0, 0, Space.Sm),
                CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
            });
            foreach (var panel in new[] { sidebar, conversation })
                for (var n = 0; n < 3; n++)
                    panel.Children.Add(new Border
                    {
                        Background = ThemeManager.ToBrush(palette.LineStrong),
                        Height = Space.Xs, CornerRadius = new CornerRadius(Space.Xxs),
                        Margin = new Thickness(0, 0, panel == conversation && n == 2 ? Space.Lg : 0, 0),
                    });
            window.Children.Add(sidebar);
            Grid.SetColumn(conversation, 1);
            window.Children.Add(conversation);
            Grid.SetColumn(window, preview.ColumnDefinitions.Count);
            preview.ColumnDefinitions.Add(new ColumnDefinition());
            preview.Children.Add(window);
        }
        return preview;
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
        var prompt = TextField("全局快捷提问", p.GlobalQuickPromptHotkey ?? "");
        var dictation = TextField("全局语音输入", p.GlobalDictationHotkey ?? "");
        var notice = new NoticeBar { Visibility = Visibility.Collapsed };
        AddContent(ActionButton("保存热键", () =>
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
            var chords = Label(string.Join("  /  ", shortcut.Select(spec => spec.DisplayHint)));
            chords.Foreground = ThemeManager.Brush("RiffetFg2Brush");
            AddRow(ShortcutLabel(shortcut.Key), chords);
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
        var buttons = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = Space.Sm, HorizontalAlignment = HorizontalAlignment.Right,
        };
        buttons.Children.Add(ActionButton("允许设备控制", () => SetDeviceControlAsync(true, notice)));
        buttons.Children.Add(ActionButton("停用设备控制", () => SetDeviceControlAsync(false, notice)));
        AddContent(buttons);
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
            if (!enabled) _model.RevokePendingDeviceActions();
            var result = await Task.Run(() => _model.Host.SetDeviceControl(server.BaseUrl, enabled));
            if (_closed || _model.ActiveServer != server) return;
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
        var wsl = new StackPanel { Spacing = Space.Sm, Padding = new Thickness(0, Space.Sm, 0, Space.Sm) };
        AddContent(wsl);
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
        var preferred = _model.Preferences.PreferredWslDistro;
        WslProbeResult probe;
        try { probe = await _model.ProbeWslAsync(); }
        catch (Exception ex) when (ex is IOException or Win32Exception or HttpRequestException)
        {
            ShowNotice(notice, "无法检测本机 WSL 2 服务。", NoticeTone.Warning);
            return;
        }
        if (_closed || !Page.Children.Contains(notice) || preferred != _model.Preferences.PreferredWslDistro) return;
        container.Children.Clear();
        if (probe.Distributions.Count > 0)
        {
            var picker = ChoiceButton(probe.Distributions.Prepend(""), name => name == "" ? "系统默认" : name,
                preferred ?? "", async selected =>
                {
                    if (_closed || _wslBusy) return;
                    _model.UpdatePreferences(p => p with { PreferredWslDistro = selected.Length == 0 ? null : selected });
                    ShowNotice(notice, null);
                    container.Children.Clear();
                    await RefreshWslAsync(container, notice);
                });
            AutomationProperties.SetName(picker, "WSL 发行版");
            var row = new Grid();
            var title = Label("发行版");
            title.HorizontalAlignment = HorizontalAlignment.Left;
            picker.HorizontalAlignment = HorizontalAlignment.Right;
            row.Children.Add(title);
            row.Children.Add(picker);
            container.Children.Add(row);
        }
        var label = probe.Presence switch
        {
            WslServerPresence.RunningAdopted => "运行中",
            WslServerPresence.InstalledStopped => "已停止",
            WslServerPresence.WslWithoutRiffet => "发行版未安装 Riffet",
            _ when preferred is not null && probe.Distro is null && probe.Distributions.Count > 0 => "所选发行版已移除",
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

        var actions = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = Space.Sm, HorizontalAlignment = HorizontalAlignment.Right,
        };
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
                var current = _model.BeginWslConnection();
                bool Active() => !_closed && Page.Children.Contains(notice) && current();
                var error = await _model.ConnectWslAsync(daemon, Active);
                if (error is not null && Active()) ShowNotice(notice, error, NoticeTone.Warning);
            }));
        }
    }

    private async Task RunWslAsync(StackPanel container, NoticeBar notice, WslProbeResult probe, string action)
    {
        if (_wslBusy || probe.Distro is not { } distro) return;
        _wslBusy = true;
        foreach (var child in container.Children.OfType<Panel>())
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
            try { await RefreshWslAsync(container, notice); }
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
            rows.Children.Add(new RiffetCard { Content = row, BorderThickness = new Thickness(0) });
        }
    }

    private void Editor()
    {
        var editor = TextField("编辑器命令", _model.Preferences.PreferredEditorCommand);
        editor.PlaceholderText = "code / cursor";
        AddContent(ActionButton("保存", () =>
        {
            _model.UpdatePreferences(old => old with { PreferredEditorCommand = editor.Text.Trim() });
            return Task.CompletedTask;
        }));
    }

    private void About()
    {
        var notice = new NoticeBar { Visibility = Visibility.Collapsed };
        AddRow($"当前版本 {_model.Updates.CurrentVersion}", ActionButton("检查更新", async () =>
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
            var icon = new RiffetIcon { NameKey = "ExternalLink" };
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
            button.Style = (Style)Application.Current.Resources["RiffetButtonBaseStyle"];
            button.HorizontalAlignment = HorizontalAlignment.Stretch;
            button.HorizontalContentAlignment = HorizontalAlignment.Left;
            AddContent(button);
        }
    }

    private void Heading(string title)
    {
        var heading = Label(title);
        heading.FontWeight = FontWeights.SemiBold;
        heading.Margin = new Thickness(0, Space.Lg, 0, 0);
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level2);
        Page.Children.Add(heading);
    }

    private static TextBlock Label(string text)
    {
        var label = new TextBlock
        {
            Text = text, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center,
            Foreground = ThemeManager.Brush("RiffetFgBrush"),
        };
        RiffetFont.Label().ApplyTo(label);
        return label;
    }

    private void AddContent(FrameworkElement item)
    {
        if (Page.Children.LastOrDefault() is not RiffetCard { Content: StackPanel group })
        {
            group = new StackPanel();
            Page.Children.Add(new RiffetCard
            {
                Content = group, Padding = new Thickness(Space.Lg, 0, Space.Lg, 0),
                BorderThickness = new Thickness(0),
            });
        }
        if (group.Children.Count > 0)
            group.Children.Add(new Border { Height = 1, Background = ThemeManager.Brush("RiffetLineSoftBrush") });
        var row = new Grid { MinHeight = 48, Padding = new Thickness(0, Space.Xs, 0, Space.Xs) };
        item.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(item);
        group.Children.Add(row);
    }

    private void AddRow(string label, FrameworkElement field)
    {
        var row = new Grid { ColumnSpacing = Space.Md };
        row.ColumnDefinitions.Add(new ColumnDefinition());
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var caption = Label(label);
        row.Children.Add(caption);
        if (field is Control) AutomationProperties.SetLabeledBy(field, caption);
        Grid.SetColumn(field, 1);
        row.Children.Add(field);
        AddContent(row);
    }

    private TextBox TextField(string label, string value)
    {
        var field = new TextBox
        {
            Style = (Style)Application.Current.Resources["RiffetFieldStyle"],
            Text = value, Width = 176, FontFamily = RiffetFont.UiFamily,
        };
        AddRow(label, field);
        return field;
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
        AddContent(control);
    }

    private void AddNumber(string label, double value, double minimum, double maximum, double step, Action<double> apply)
    {
        var field = new NumberBox
        {
            Minimum = minimum, Maximum = maximum, Value = value, SmallChange = step,
            Template = (ControlTemplate)Root.Resources["InlineStepper"],
            Width = 144, FontFamily = RiffetFont.UiFamily, FontSize = FontSize.Sm,
            CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
            SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Inline,
        };
        // NumberBox forwards its accessible name to the inner editor when it applies the template.
        AutomationProperties.SetName(field, label);
        field.ValueChanged += (_, args) => { if (double.IsFinite(args.NewValue)) apply(args.NewValue); };
        AddRow(label, field);
    }

    private void AddChoice<T>(string label, IEnumerable<T> values, Func<T, string> display, T current, Action<T> apply)
        where T : notnull => AddRow(label, ChoiceButton(values, display, current, apply));

    private Button ChoiceButton<T>(IEnumerable<T> values, Func<T, string> display, T current, Action<T> apply)
        where T : notnull
    {
        var caption = Label(display(current));
        var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = Space.Sm };
        if (current is ThemeDefinition)
            content.Children.Add(new Border
            {
                Width = Space.Md, Height = Space.Md, CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ControlRadius),
                Background = ThemeManager.Brush("RiffetPrimaryBrush"),
            });
        content.Children.Add(caption);
        content.Children.Add(new RiffetIcon { NameKey = "ChevronDown", VerticalAlignment = VerticalAlignment.Center });
        var menu = new MenuFlyout();
        var button = new Button
        {
            Style = (Style)Application.Current.Resources["RiffetButtonBaseStyle"], Content = content, Flyout = menu,
            Padding = new Thickness(Space.Sm, 0, Space.Sm, 0),
        };
        foreach (var value in values)
        {
            var item = new RadioMenuFlyoutItem
            {
                Text = display(value), IsChecked = EqualityComparer<T>.Default.Equals(current, value),
                FontFamily = RiffetFont.UiFamily, FontSize = FontSize.Sm,
            };
            item.Click += (_, _) =>
            {
                caption.Text = item.Text;
                apply(value);
            };
            menu.Items.Add(item);
        }
        return button;
    }

    private Button ActionButton(string label, Func<Task> action)
    {
        var button = new Button
        {
            Content = label, Style = (Style)Application.Current.Resources["RiffetSubtleButtonStyle"],
            HorizontalAlignment = HorizontalAlignment.Right,
        };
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
