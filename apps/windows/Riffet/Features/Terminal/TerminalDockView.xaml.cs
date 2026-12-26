using System.ComponentModel;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Input;
using Windows.System;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Riffet.Core.Bridge;

namespace Riffet.Features.Terminal;

public sealed partial class TerminalDockView : UserControl
{
    // TERMINAL_BUDGET.keepAliveLimit. Selected terminal is not part of this pool.
    private const int InactiveLimit = 6;

    private sealed class TerminalTab(string id, string title, ListViewItem item)
    {
        public string Id { get; } = id;
        public string Title { get; } = title;
        public ListViewItem Item { get; } = item;
        public string? Failure { get; set; }
        public WebView2TerminalBackend? Surface { get; set; }
        public bool Attached { get; set; }
        public long LastUsed { get; set; }
    }

    private readonly Dictionary<string, TerminalTab> _tabs = new(StringComparer.Ordinal);
    private readonly string _clientId = $"win-terminal-{Guid.NewGuid():N}";
    private AppModel? _model;
    private TerminalTab? _selected;
    private long _sequence;
    private long _serverEpoch;
    private bool _showing;
    private bool _resetting;
    private bool _creating;
    private sealed record CreatedTerminal(string Id, string? Title);

    public Thickness PanelPadding => new(Space.Sm);

    public TerminalDockView()
    {
        InitializeComponent();
        Loaded += (_, _) => Subscribe();
        Unloaded += (_, _) => Unsubscribe();
        UpdateActions();
    }

    public void Bind(AppModel model)
    {
        Unsubscribe();
        _model = model;
        UpdateActions();
        if (IsLoaded) Subscribe();
    }

    private void Subscribe()
    {
        if (_model is not { } model) return;
        model.Workbench.TerminalOutput += ReceiveOutput;
        model.Workbench.PropertyChanged += WorkbenchChanged;
        model.PropertyChanged += ModelChanged;
        _showing = model.Workbench.IsTerminalOpen;
        UpdateActions();
    }

    private void Unsubscribe()
    {
        if (_model is not { } model) return;
        model.Workbench.TerminalOutput -= ReceiveOutput;
        model.Workbench.PropertyChanged -= WorkbenchChanged;
        model.PropertyChanged -= ModelChanged;
        ResetTabs();
    }

    private void ModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName != nameof(AppModel.ActiveServer)) return;
        Interlocked.Increment(ref _serverEpoch);
        ResetTabs();
    }

    private void WorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.SelectedSession) or nameof(WorkbenchState.IsConnected))
            UpdateActions();
        if (e.PropertyName != nameof(WorkbenchState.IsTerminalOpen) || _model is not { } model) return;
        _showing = model.Workbench.IsTerminalOpen;
        if (!_showing)
        {
            if (_selected?.Surface is { } old) old.View.Visibility = Visibility.Collapsed;
        }
        else if (_selected is { } tab)
        {
            if (tab.Surface is not null || tab.Failure is null) _ = ActivateAsync(tab);
        }
    }

    private async void NewTab(object sender, RoutedEventArgs e)
    {
        if (_model is not { ActiveServer: { } server } model) return;
        if (model.Workbench.SelectedProject is { } project)
        {
            await CreateTabAsync(project);
            return;
        }
        // The new-conversation page has no selected session. Always ask which project
        // should own a terminal rather than choosing the first directory on the server.
        var menu = new MenuFlyout();
        foreach (var candidate in model.Workbench.Projects.Where(p => !p.Archived && !p.SystemProject))
        {
            var item = new MenuFlyoutItem { Text = candidate.Name };
            ToolTipService.SetToolTip(item, candidate.Path);
            item.Click += async (_, _) =>
            {
                if (_model == model && model.ActiveServer == server) await CreateTabAsync(candidate);
            };
            menu.Items.Add(item);
        }
        if (menu.Items.Count > 0) menu.ShowAt(AddButton);
    }

    internal async Task CreateTabAsync(ProjectSummaryDto project)
    {
        if (_creating || _model is not { ActiveServer: { } server } model || !model.Workbench.IsConnected
            || !model.Workbench.Projects.Contains(project)) return;
        if (!model.Workbench.IsTerminalOpen) model.Workbench.IsTerminalOpen = true;
        var epoch = _serverEpoch;
        _creating = true;
        UpdateActions();
        ShowStatus(null);
        try
        {
            var terminal = await Task.Run(() => model.Host.CreateShellTerminal(server.BaseUrl, project.Id).ReadData<CreatedTerminal>());
            if (_model == model && epoch == _serverEpoch && model.ActiveServer == server)
                OpenTab(terminal.Id, string.IsNullOrWhiteSpace(terminal.Title) ? project.Name : terminal.Title);
        }
        catch (Exception ex)
        {
            if (_model == model && epoch == _serverEpoch) ShowStatus(ex.Message);
        }
        finally
        {
            _creating = false;
            UpdateActions();
        }
    }

    public void OpenTab(string terminalId, string? title = null)
    {
        if (_model?.ActiveServer is null || string.IsNullOrWhiteSpace(terminalId)) return;
        if (!_tabs.TryGetValue(terminalId, out var tab))
        {
            var name = string.IsNullOrWhiteSpace(title) ? terminalId : title;
            var label = new TextBlock
            {
                Text = name, MaxWidth = InterfaceStyles.Riffet.RightPanel / 2,
                VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis,
            };
            RiffetFont.Label().ApplyTo(label);
            var item = new ListViewItem
            {
                Style = (Style)Application.Current.Resources["RiffetListItemStyle"],
                Content = new StackPanel
                {
                    Orientation = Orientation.Horizontal, Spacing = Space.Sm,
                    Children = { new RiffetIcon { NameKey = "SquareTerminal" }, label },
                },
            };
            tab = new TerminalTab(terminalId, name, item);
            item.Tag = tab;
            AutomationProperties.SetName(item, name);
            ToolTipService.SetToolTip(item, name);
            var close = new MenuFlyoutItem { Text = "关闭标签" };
            close.Click += (_, _) => CloseTab(tab);
            item.ContextFlyout = new MenuFlyout { Items = { close } };
            item.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler((_, e) =>
            {
                if (!e.GetCurrentPoint(item).Properties.IsMiddleButtonPressed) return;
                e.Handled = true;
                CloseTab(tab);
            }), handledEventsToo: true);
            _tabs.Add(terminalId, tab);
            Tabs.Items.Add(item);
        }
        Select(tab);
    }

    private void Select(TerminalTab tab)
    {
        if (!_tabs.TryGetValue(tab.Id, out var current) || current != tab) return;
        if (tab == _selected) tab.Surface?.Focus();
        else Tabs.SelectedItem = tab.Item;
    }

    private void ListTabs(object sender, object e)
    {
        OpenTabs.Items.Clear();
        foreach (var tab in _tabs.Values)
        {
            var item = new RadioMenuFlyoutItem { Text = tab.Title, IsChecked = tab == _selected };
            item.Click += (_, _) => Select(tab);
            OpenTabs.Items.Add(item);
        }
    }

    private void TabKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Handled || _selected == null) return;
        if (e.Key == VirtualKey.Delete) CloseTab(_selected);
        else if (e.Key == VirtualKey.Enter) _selected.Surface?.Focus();
        else return;
        e.Handled = true;
    }

    private void FocusTab(object sender, ItemClickEventArgs e)
    {
        if (ReferenceEquals(e.ClickedItem, _selected?.Item)) _selected?.Surface?.Focus();
    }

    private async void SelectTab(object sender, SelectionChangedEventArgs e)
    {
        if (_resetting) return;
        if (_selected?.Surface is { } old) old.View.Visibility = Visibility.Collapsed;
        _selected = (Tabs.SelectedItem as ListViewItem)?.Tag as TerminalTab;
        ShowStatus(_selected?.Failure);
        UpdateActions();
        if (_selected is not { } tab) return;
        Tabs.ScrollIntoView(tab.Item);
        if (_showing && (tab.Surface is not null || tab.Failure is null)) await ActivateAsync(tab);
    }

    private async Task ActivateAsync(TerminalTab tab)
    {
        if (_model is not { ActiveServer: { } server } model || !ReferenceEquals(_selected, tab)) return;
        tab.LastUsed = ++_sequence;
        if (tab.Surface is { } existing)
        {
            existing.View.Visibility = Visibility.Visible;
            if (tab.Attached) { existing.Fit(); existing.Focus(); }
            return;
        }

        var surface = new WebView2TerminalBackend();
        tab.Surface = surface;
        Surfaces.Children.Add(surface.View);
        TrimPool();
        UpdateActions();
        surface.StepRequested += delta =>
        {
            if (!_showing || tab != _selected || tab.Surface != surface || Tabs.Items.Count < 2) return;
            Tabs.SelectedIndex = (Tabs.SelectedIndex + delta + Tabs.Items.Count) % Tabs.Items.Count;
        };
        surface.InputBytes += bytes =>
        {
            if (!tab.Attached || !_showing || tab != _selected || tab.Surface != surface) return;
            if (!model.Host.SendTerminalBytes(tab.Id, bytes))
            {
                tab.Failure = "终端未接收这次输入。";
                ShowStatus(tab.Failure);
            }
        };
        surface.Resized += grid =>
        {
            if (tab.Attached && _showing && ReferenceEquals(_selected, tab))
                model.Host.ResizeTerminal(tab.Id, grid.Cols, grid.Rows);
        };
        surface.Failed += message => SurfaceFailed(tab, message);
        try
        {
            await surface.InitializeAsync();
            if (tab.Surface != surface) return;
            var response = model.Host.OpenTerminal(server.BaseUrl, tab.Id, _clientId);
            if (!response.Ok || response.Data is not { ValueKind: JsonValueKind.Object } data
                || !data.TryGetProperty("opened", out var opened) || opened.ValueKind != JsonValueKind.True)
            {
                SurfaceFailed(tab, response.Error?.Message ?? "无法连接终端。");
                return;
            }
            tab.Attached = true;
            UpdateActions();
            if (_showing && ReferenceEquals(_selected, tab))
            {
                surface.Fit();
                surface.Focus();
            }
        }
        catch (Exception ex)
        {
            if (tab.Surface == surface) SurfaceFailed(tab, ex.Message);
        }
    }

    private void SurfaceFailed(TerminalTab tab, string message)
    {
        Release(tab);
        tab.Failure = message;
        if (ReferenceEquals(_selected, tab)) ShowStatus(message);
        UpdateActions();
    }

    private void ReceiveOutput(TerminalOutputEvent output)
    {
        var epoch = Volatile.Read(ref _serverEpoch);
        DispatcherQueue.TryEnqueue(() =>
        {
            if (epoch != _serverEpoch || !_tabs.TryGetValue(output.TerminalId, out var tab)
                || !tab.Attached || tab.Surface is not { } surface)
                return;
            if (output.Fresh)
            {
                tab.Failure = null;
                if (_selected == tab) ShowStatus(null);
                surface.Reset();
                surface.Resize(output.Cols, output.Rows);
            }
            surface.WriteBytes(output.Bytes);
            if (output.Fresh && _showing && ReferenceEquals(_selected, tab)) surface.Fit();
        });
    }

    private void CloseSelected(object sender, RoutedEventArgs e)
    {
        if (_selected is { } tab) CloseTab(tab);
    }

    private void CloseTab(TerminalTab tab)
    {
        if (!_tabs.Remove(tab.Id)) return;
        if (tab == _selected && Tabs.Items.Count > 1)
        {
            var index = Tabs.SelectedIndex;
            Tabs.SelectedIndex = index == Tabs.Items.Count - 1 ? index - 1 : index + 1;
        }
        Release(tab);
        Tabs.Items.Remove(tab.Item);
        UpdateActions();
    }

    private void ResetTabs()
    {
        _resetting = true;
        foreach (var tab in _tabs.Values) Release(tab);
        _tabs.Clear();
        _selected = null;
        Tabs.Items.Clear();
        OpenTabs.Items.Clear();
        _resetting = false;
        ShowStatus(null);
        UpdateActions();
    }

    private void Release(TerminalTab tab)
    {
        if (tab.Attached) _model?.Host.CloseTerminal(tab.Id);
        tab.Attached = false;
        if (tab.Surface is not { } surface) return;
        tab.Surface = null;
        Surfaces.Children.Remove(surface.View);
        surface.Dispose();
    }

    private void TrimPool()
    {
        foreach (var expired in _tabs.Values.Where(tab => tab.Surface is not null && tab != _selected)
                     .OrderByDescending(tab => tab.LastUsed).Skip(InactiveLimit).ToArray())
            Release(expired);
    }

    private void Clear(object sender, RoutedEventArgs e)
    {
        _selected?.Surface?.Clear();
        _selected?.Surface?.Focus();
    }

    private async void Reconnect(object sender, RoutedEventArgs e)
    {
        if (_selected is not { } tab) return;
        Release(tab);
        tab.Failure = null;
        ShowStatus(null);
        await ActivateAsync(tab);
    }

    private async void Fit(object sender, RoutedEventArgs e)
    {
        if (_selected is not { } tab) return;
        if (tab.Surface is { } surface)
        {
            surface.Fit();
            surface.Focus();
        }
        else
        {
            tab.Failure = null;
            ShowStatus(null);
            await ActivateAsync(tab);
        }
    }

    private void UpdateActions()
    {
        ClearButton.IsEnabled = FitButton.IsEnabled = _selected?.Attached == true;
        CloseButton.IsEnabled = _selected is not null;
        TabMenu.Visibility = _tabs.Count > 1 ? Visibility.Visible : Visibility.Collapsed;
        var connected = _model?.Workbench.IsConnected == true;
        var hasProject = _model?.Workbench.Projects.Any(p => !p.Archived && !p.SystemProject) == true;
        AddButton.IsEnabled = !_creating && connected && hasProject;
        EmptyState.Visibility = _selected is null ? Visibility.Visible : Visibility.Collapsed;
        EmptyState.Text = _creating ? "正在创建终端…" : !connected ? "连接服务器后可使用终端。"
            : hasProject ? "用 + 新建终端。" : "先打开项目目录。";
    }

    private void ShowStatus(string? text)
    {
        Status.ActionText = _selected?.Failure is not null ? "重新连接" : "";
        Status.Message = text ?? "";
        Status.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
