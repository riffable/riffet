using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Riffet.Features.Conversation;
using Riffet.Theme;

namespace Riffet.Shell;

/// <summary>A pinned conversation. The main workbench still owns the server and its lists.</summary>
internal sealed class ConversationWindow : Window
{
    private readonly AppModel _model;
    private readonly ConversationView _main;
    private readonly ConversationView _view = new();
    private readonly string _key = Guid.NewGuid().ToString("N");
    private readonly int _tabIndex;
    private bool _attached;
    private bool _restore;

    internal ConversationTarget Target { get; }
    internal WorkbenchState State { get; }
    internal bool IsActive { get; private set; }

    private ConversationWindow(AppModel model, ConversationView main, ConversationTarget target)
    {
        _model = model;
        _main = main;
        Target = target;
        _tabIndex = model.Workbench.OpenTabs.IndexOf(target.SessionId);
        State = new WorkbenchState(model.Workbench, target.SessionId);
        Content = _view;
        _view.Bind(model, State);
        RefreshTitle();
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(_view.TitleBarDragArea);
        _view.SizeChanged += (_, _) =>
        {
            var inset = AppWindow.TitleBar.RightInset;
            _view.HeaderInset = inset > 0 ? inset / (_view.XamlRoot?.RasterizationScale ?? 1) : 140;
        };
        WindowRouter.SetInitialBounds(this, (int)model.Preferences.ReadingColumnWidth, 800);
        ApplyTheme();
        ThemeManager.Current.Changed += ApplyTheme;
        Activated += (_, args) =>
        {
            IsActive = args.WindowActivationState != WindowActivationState.Deactivated;
            if (_attached) model.Host.SetForeground(IsActive);
        };
        AppWindow.Closing += (_, args) =>
        {
            if (!_restore || _view.CanMove(Target)) return;
            args.Cancel = true;
            _view.ShowBusy();
        };
        Closed += (_, _) => Release();
    }

    internal static void Open(AppModel model, ConversationView main, ConversationTarget target)
    {
        var window = new ConversationWindow(model, main, target);
        var result = model.Host.OpenSessionWindow(target.ServerUrl, target.SessionId, window._key);
        if (!result.Ok)
        {
            window.Close();
            model.Workbench.LastErrorBanner = result.Error?.Message ?? "无法打开会话窗口。";
            return;
        }
        window._attached = window._restore = true;
        model.SessionWindow = window;
        main.MoveDraftTo(target, window._view);
        model.Workbench.DetachSession(target.SessionId);
        window.ShowAndBringToFront();
    }

    internal void ShowAndBringToFront()
    {
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter)
            presenter.Restore();
        AppWindow.Show();
        Activate();
    }

    internal void RefreshTitle()
    {
        State.RefreshWindowSelection();
        Title = State.SelectedSession?.Title ?? "Riffet";
    }

    internal void Receive(string type, string json)
    {
        var prefix = $"window:{_key}:";
        if (!_attached || !type.StartsWith(prefix, StringComparison.Ordinal)) return;
        var kind = type[prefix.Length..];
        if (kind == "removed") Discard();
        else State.ApplyHostEvent(kind, json);
    }

    internal void Discard()
    {
        _restore = false;
        Close();
    }

    internal bool CanLeaveServer()
    {
        if (!_view.HasUnsentDraft && _view.CanMove(Target)) return true;
        ShowAndBringToFront();
        _view.ShowBusy();
        return false;
    }

    private void Release()
    {
        ThemeManager.Current.Changed -= ApplyTheme;
        if (!_attached) return;
        _attached = false;
        _model.SessionWindow = null;
        _model.Host.CloseSessionWindow(Target.SessionId, _key);
        var main = _model.Workbench;
        main.ReturnSession(Target.SessionId, _tabIndex < 0 ? main.OpenTabs.Count : _tabIndex, _restore);
        if (_restore) _view.MoveDraftTo(Target, _main);
        State.OpenNewSessionHome();
        if (_restore && main.SelectedSessionId is null && _tabIndex >= 0)
            main.SelectSession(Target.SessionId);
    }

    private void ApplyTheme()
    {
        var theme = ThemeManager.Current;
        _view.RequestedTheme = theme.IsDark ? ElementTheme.Dark : ElementTheme.Light;
        _view.Background = ThemeManager.Brush("RiffetBgBrush");
        if (AppWindowTitleBar.IsCustomizationSupported())
            AppWindow.TitleBar.ButtonForegroundColor = ThemeManager.ToWinColor(theme.Palette.Fg);
    }
}
