using System.Collections.Specialized;
using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Riffet.Shell;
using Riffet.Core.State;
using Riffet.Features.Home;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.System;
using RiffetApplication = Riffet.App;

namespace Riffet.Features.CommandPalette;

internal sealed record PaletteEntry(string Title, string Hint, Action Run, bool External = false)
{
    public Visibility ExternalGlyph => External ? Visibility.Visible : Visibility.Collapsed;
}

public sealed partial class CommandPaletteOverlay : UserControl
{

    private AppModel? _model;
    private bool _commandMode;
    private bool _choosingServer;
    private Control? _previousFocus;
    private bool _composing;

    public Thickness PanelMargin => new(Space.Lg, InterfaceStyles.Riffet.Header + Space.Sm, Space.Lg, Space.Xxl);
    public Thickness PanelPadding => new(Space.Md);
    public double PanelWidth => InterfaceStyles.Riffet.SidebarWidth * 2 + Space.Xxl * 2;
    public CornerRadius PanelRadius => new(InterfaceStyles.Riffet.FloatingRadius);

    public CommandPaletteOverlay()
    {
        InitializeComponent();
        Visibility = Visibility.Collapsed;
        Loaded += (_, _) =>
        {
            ElevationHelper.Apply(Panel);
            Subscribe();
        };
        Unloaded += (_, _) =>
        {
            Unsubscribe();
            _previousFocus = null;
        };
    }

    public void Bind(AppModel model)
    {
        Unsubscribe();
        _model = model;
        if (IsLoaded) Subscribe();
    }

    public void Open(bool commandMode)
    {
        if (_model is null) return;
        if (Visibility == Visibility.Collapsed && XamlRoot is { } root)
            _previousFocus = FocusManager.GetFocusedElement(root) as Control;

        _commandMode = commandMode;
        _choosingServer = false;
        Visibility = Visibility.Visible;
        ResetSearch(commandMode ? "搜索命令" : "搜索会话");
    }

    private void ResetSearch(string placeholder)
    {
        Search.PlaceholderText = placeholder;
        AutomationProperties.SetName(Search, placeholder);
        Search.Text = string.Empty;
        RefreshResults();
        DispatcherQueue.TryEnqueue(() =>
        {
            if (Visibility == Visibility.Visible) Search.Focus(FocusState.Programmatic);
        });
    }

    private void Close()
    {
        Visibility = Visibility.Collapsed;
        _composing = false;
        Results.ItemsSource = null;
        _previousFocus?.Focus(FocusState.Programmatic);
        _previousFocus = null;
    }

    private void Subscribe()
    {
        if (_model is null) return;
        _model.Workbench.PropertyChanged += OnWorkbenchChanged;
        _model.Servers.CollectionChanged += OnServersChanged;
    }

    private void Unsubscribe()
    {
        if (_model is null) return;
        _model.Workbench.PropertyChanged -= OnWorkbenchChanged;
        _model.Servers.CollectionChanged -= OnServersChanged;
    }

    private void OnWorkbenchChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WorkbenchState.CurrentServer) or nameof(WorkbenchState.SelectedSession))
            RefreshResults();
    }

    private void OnServersChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        if (_choosingServer) RefreshResults();
    }

    private void RefreshResults()
    {
        if (Visibility != Visibility.Visible || _model is not { } model) return;
        var query = Search.Text.Trim();
        var previous = Results.SelectedItem as PaletteEntry;
        var entries = GetEntries(model)
            .Where(entry => entry.Title.Contains(query, StringComparison.CurrentCultureIgnoreCase) ||
                            entry.Hint.Contains(query, StringComparison.OrdinalIgnoreCase))
            .ToArray();
        Results.ItemsSource = entries;
        Results.SelectedIndex = entries.Length switch
        {
            0 => -1,
            _ when previous is not null => Math.Max(0, Array.FindIndex(entries,
                entry => entry.Title == previous.Title && entry.Hint == previous.Hint)),
            _ => 0,
        };
        if (Results.SelectedItem is { } selection) Results.ScrollIntoView(selection);
        NoResults.Visibility = entries.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private IEnumerable<PaletteEntry> GetEntries(AppModel model)
    {
        var wb = model.Workbench;
        if (_choosingServer)
        {
            foreach (var server in model.Servers)
            {
                yield return new PaletteEntry(server.Name, server.Id == model.ActiveServer?.Id ? "当前服务器" : string.Empty, () =>
                {
                    if (model.ActiveServer?.Id == server.Id) return;
                    model.ConnectToServer(server);
                    wb.OpenNewSessionHome();
                });
            }
            yield return new PaletteEntry("连接服务器…", string.Empty, () =>
            {
                if (XamlRoot is { } root) _ = ServerConnectionView.ShowPairingAsync(model, root);
            });
            yield break;
        }

        if (_commandMode)
        {
            yield return Command("新建会话", "newSession", wb.OpenNewSessionHome);
            yield return Command("切换侧栏", "toggleSidebar", () => RiffetApplication.Router.MainWindow?.ToggleSidebar());
            yield return Command("切换终端", "toggleTerminal", () => RiffetApplication.Router.MainWindow?.ToggleTerminal());
            yield return Command("切换检查器", "toggleInspector", () => wb.ToggleInspector());
            // Settings is registered directly in MainWindow.
            yield return new PaletteEntry("打开设置", "Ctrl+,", () => RiffetApplication.Router.OpenSettings());
            yield return Command("刷新列表", "refresh", () => model.Host.RefreshLists());
            yield return new PaletteEntry("切换服务器", string.Empty, ChooseServer);
            if (model.ActiveServer is not null)
            {
                yield return WebCommand(model, "工作流", WebPageKind.Workflows);
                yield return WebCommand(model, "任务看板", WebPageKind.Tasks, "openTasks");
                yield return WebCommand(model, "模型协作", WebPageKind.Council);
                yield return WebCommand(model, "统计", WebPageKind.Stats, "openStats");
                yield return WebCommand(model, "插件", WebPageKind.Plugins);
                yield return WebCommand(model, "扩展", WebPageKind.Extensions, "openExtensions");
            }
        }

        if (model.ActiveServer is not null)
        {
            foreach (var session in wb.Sessions.Where(session => !session.Archived)
                         .OrderByDescending(session => session.UpdatedAt, StringComparer.Ordinal))
            {
                var title = string.IsNullOrWhiteSpace(session.Title) ? "未命名会话" : session.Title;
                yield return new PaletteEntry(title, string.Empty, () => wb.SelectSession(session.Id));
            }
        }
    }

    private static PaletteEntry Command(string title, string id, Action run) => new(title, Hint(id), run);

    private static PaletteEntry WebCommand(AppModel model, string title, WebPageKind kind, string? id = null) =>
        new(title, id is null ? string.Empty : Hint(id), () =>
        {
            var projectId = kind == WebPageKind.Workflows && model.Workbench.CurrentServer?.Id == model.ActiveServer?.Id
                ? model.Workbench.SelectedProject?.Id : null;
            _ = model.WebHandoff.OpenAsync(new WebPageTarget(kind, ProjectId: projectId));
        }, External: true);

    private static string Hint(string id) => string.Join(" / ",
        Shortcuts.All.Where(shortcut => shortcut.Id == id).Select(shortcut => shortcut.DisplayHint));

    private void ChooseServer()
    {
        _choosingServer = true;
        Visibility = Visibility.Visible;
        ResetSearch("切换服务器");
    }

    private void Run(PaletteEntry entry)
    {
        if (entry.Run == ChooseServer)
        {
            ChooseServer();
            return;
        }
        Close();
        entry.Run();
    }

    private void OnSearchChanged(object sender, TextChangedEventArgs e) => RefreshResults();

    private void OnResultClick(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is PaletteEntry entry) Run(entry);
    }

    private void OnCompositionStarted(TextBox sender, TextCompositionStartedEventArgs e) => _composing = true;

    private void OnCompositionEnded(TextBox sender, TextCompositionEndedEventArgs e) => _composing = false;

    private void OnBackdropTapped(object sender, TappedRoutedEventArgs e) => Close();

    private void OnKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape)
        {
            e.Handled = true;
            Close();
            return;
        }

        if (_composing || Search.FocusState == FocusState.Unfocused || Results.Items.Count == 0 ||
            e.OriginalKey == (VirtualKey)0xE5) return;

        switch (e.Key)
        {
            case VirtualKey.Up:
            case VirtualKey.Down:
                e.Handled = true;
                var delta = e.Key == VirtualKey.Down ? 1 : -1;
                Results.SelectedIndex = Math.Clamp(Results.SelectedIndex + delta, 0, Results.Items.Count - 1);
                Results.ScrollIntoView(Results.SelectedItem);
                break;
            case VirtualKey.Enter:
                if (Results.SelectedItem is PaletteEntry entry)
                {
                    e.Handled = true;
                    Run(entry);
                }
                break;
        }
    }
}
