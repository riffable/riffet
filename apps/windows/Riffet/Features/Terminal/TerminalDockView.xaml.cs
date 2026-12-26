using System.ComponentModel;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Riffet.Shell;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Riffet.Core.Bridge;

namespace Riffet.Features.Terminal;

public sealed partial class TerminalDockView : UserControl
{
    // TERMINAL_BUDGET.keepAliveLimit. Selected terminal is not part of this pool.
    private const int InactiveLimit = 6;

    private sealed class TerminalTab(string id, TabViewItem item)
    {
        public string Id { get; } = id;
        public TabViewItem Item { get; } = item;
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
        // Keep native tab focus, overflow and close affordances while following the active palette.
        var strip = Tabs.Resources;
        strip["TabViewItemHeaderFontSize"] = InterfaceStyles.Riffet.SidebarTextSize;
        strip["TabViewItemHeaderForeground"] = strip["TabViewButtonForeground"] =
            strip["TabViewItemHeaderCloseButtonForeground"] = ThemeManager.Brush("RiffetFg2Brush");
        strip["TabViewItemHeaderForegroundSelected"] = ThemeManager.Brush("RiffetFgBrush");
        strip["TabViewItemHeaderBackgroundPointerOver"] = strip["TabViewButtonBackgroundPointerOver"] =
            ThemeManager.Brush("RiffetBgHoverBrush");
        strip["TabViewItemHeaderBackgroundPressed"] = strip["TabViewItemHeaderBackgroundSelected"] =
            ThemeManager.Brush("RiffetBgActiveBrush");
        strip["TabViewBorderBrush"] = strip["TabViewSelectedItemBorderBrush"] = ThemeManager.Brush("RiffetLineBrush");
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
            _ = ActivateAsync(tab);
        }
    }

    private async void NewTab(TabView sender, object args)
    {
        if (_model?.Workbench.SelectedProject is { } project) await CreateTabAsync(project);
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
            var terminal = await Task.Run(() => model.Host.CreateShellTerminal(project.Id).ReadData<CreatedTerminal>());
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
            var item = new TabViewItem
            {
                Header = title ?? terminalId,
                HeaderTemplate = (DataTemplate)Resources["TerminalHeader"],
                IsClosable = true,
            };
            tab = new TerminalTab(terminalId, item);
            item.Tag = tab;
            _tabs.Add(terminalId, tab);
            Tabs.TabItems.Add(tab.Item);
        }
        Tabs.SelectedItem = tab.Item;
    }

    private async void SelectTab(object sender, SelectionChangedEventArgs e)
    {
        if (_resetting) return;
        if (_selected?.Surface is { } old) old.View.Visibility = Visibility.Collapsed;
        _selected = (Tabs.SelectedItem as TabViewItem)?.Tag as TerminalTab;
        ShowStatus(null);
        UpdateActions();
        if (_showing && _selected is { } tab) await ActivateAsync(tab);
    }

    private async Task ActivateAsync(TerminalTab tab)
    {
        if (_model is not { } model || !ReferenceEquals(_selected, tab)) return;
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
        surface.InputBytes += bytes =>
        {
            if (tab.Attached && _showing && ReferenceEquals(_selected, tab)
                && !model.Host.SendTerminalBytes(tab.Id, bytes))
                ShowStatus("终端连接已断开。");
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
            var response = model.Host.OpenTerminal(tab.Id, _clientId);
            if (!response.Ok || response.Data is not { ValueKind: JsonValueKind.Object } data
                || !data.TryGetProperty("opened", out var opened) || opened.ValueKind != JsonValueKind.True)
            {
                SurfaceFailed(tab, response.Error?.Message ?? "无法连接终端。");
                return;
            }
            tab.Attached = true;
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
                surface.Reset();
                surface.Resize(output.Cols, output.Rows);
            }
            surface.WriteBytes(output.Bytes);
            if (output.Fresh && _showing && ReferenceEquals(_selected, tab)) surface.Fit();
        });
    }

    private void CloseTab(TabView sender, TabViewTabCloseRequestedEventArgs e)
    {
        if (e.Tab.Tag is not TerminalTab tab) return;
        Release(tab);
        _tabs.Remove(tab.Id);
        Tabs.TabItems.Remove(e.Tab);
        UpdateActions();
    }

    private void ResetTabs()
    {
        _resetting = true;
        foreach (var tab in _tabs.Values) Release(tab);
        _tabs.Clear();
        _selected = null;
        Tabs.TabItems.Clear();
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

    private void Clear(object sender, RoutedEventArgs e) => _selected?.Surface?.Clear();

    private async void Fit(object sender, RoutedEventArgs e)
    {
        if (_selected is not { } tab) return;
        ShowStatus(null);
        if (tab.Surface is { } surface) surface.Fit();
        else await ActivateAsync(tab);
    }

    private void UpdateActions()
    {
        ClearButton.IsEnabled = _selected?.Surface is not null;
        FitButton.IsEnabled = _selected is not null;
        Tabs.IsAddTabButtonVisible = !_creating && _model?.Workbench is { IsConnected: true, SelectedProject: not null };
    }

    private void ShowStatus(string? text)
    {
        Status.Text = text ?? "";
        Status.Visibility = text is null ? Visibility.Collapsed : Visibility.Visible;
    }
}
