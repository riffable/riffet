using System.Runtime.InteropServices;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Windows.Graphics;
using WinRT.Interop;
using Riffet.Core.State;
using Riffet.Features.CommandPalette;
using Riffet.Features.Onboarding;
using Riffet.Features.QuickPrompt;
using Riffet.Features.Settings;

namespace Riffet.Shell;

/// <summary>
/// Manages main window, standalone <c>SettingsWindow</c> (<c>Ctrl+,</c>), detached session windows,
/// quick-prompt activation, and <c>riffet://</c> deep link routing (matching macOS <c>WindowRouter</c>).
/// </summary>
public sealed class WindowRouter
{
    private readonly AppModel _model;
    private MainWindow? _mainWindow;
    private SettingsWindow? _settingsWindow;

    public WindowRouter(AppModel model)
    {
        _model = model;
    }

    public MainWindow? MainWindow => _mainWindow;

    [DllImport("user32.dll")]
    internal static extern uint GetDpiForWindow(nint hwnd);

    // AppWindow takes physical pixels. Keep the initial layout in DIPs on scaled displays.
    internal static void SetInitialBounds(Window window, int width, int height)
    {
        var app = window.AppWindow;
        var area = DisplayArea.GetFromWindowId(app.Id, DisplayAreaFallback.Nearest).WorkArea;
        var scale = GetDpiForWindow(WindowNative.GetWindowHandle(window)) / 96d;
        var w = Math.Min(area.Width, (int)Math.Round(width * scale));
        var h = Math.Min(area.Height, (int)Math.Round(height * scale));
        app.MoveAndResize(new RectInt32(area.X + (area.Width - w) / 2, area.Y + (area.Height - h) / 2, w, h));
    }

    public void ShowMainWindow()
    {
        if (_mainWindow is null)
        {
            _mainWindow = new MainWindow(_model);
            _mainWindow.Closed += (_, _) => _mainWindow = null;
        }

        _mainWindow.ShowAndBringToFront();

        if (!_model.Preferences.OnboardingCompleted && _model.Servers.Count == 0)
        {
            _mainWindow.ShowOnboardingOverlay();
        }
    }

    public void OpenSettings(string? section = null)
    {
        if (_settingsWindow is null)
        {
            _settingsWindow = new SettingsWindow(_model);
            _settingsWindow.Closed += (_, _) => _settingsWindow = null;
        }

        if (!string.IsNullOrEmpty(section))
        {
            _settingsWindow.NavigateToSection(section);
        }

        _settingsWindow.Activate();
    }

    public void OpenCommandPalette(bool commandMode = false)
    {
        ShowMainWindow();
        _mainWindow?.OpenCommandPalette(commandMode);
    }

    public void ShowQuickPrompt()
    {
        var context = QuickPromptDesktopCapture.CaptureForegroundWindow();
        ShowMainWindow();
        _mainWindow?.FocusQuickPrompt(context);
    }

    public void ToggleGlobalDictation()
    {
        ShowMainWindow();
        _mainWindow?.ToggleVoiceDictation();
    }

    public void HandleDeepLink(Uri uri)
    {
        if (!uri.Scheme.Equals("riffet", StringComparison.OrdinalIgnoreCase)) return;

        var host = uri.Host.ToLowerInvariant();
        var segments = uri.AbsolutePath.Trim('/').Split('/', StringSplitOptions.RemoveEmptyEntries);
        ShowMainWindow();

        switch (host)
        {
            case "session" when segments.Length > 0:
                _model.Workbench.SelectSession(segments[0]);
                break;
            case "home":
            case "new":
                _model.Workbench.OpenNewSessionHome();
                break;
            case "settings":
                OpenSettings(segments.FirstOrDefault());
                break;
            case "stats":
                _ = _model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Stats));
                break;
            case "extensions":
                _ = _model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Extensions));
                break;
            case "plugins":
                _ = _model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Plugins, Id: segments.FirstOrDefault()));
                break;
            case "tasks":
                _ = _model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Tasks));
                break;
            case "marks":
                _ = _model.WebHandoff.OpenAsync(new WebPageTarget(WebPageKind.Marks));
                break;
        }
    }
}
