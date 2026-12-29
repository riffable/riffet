using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using Riffet.Core.State;
using Riffet.Theme.Generated;
using Windows.UI;
using Windows.UI.ViewManagement;

namespace Riffet.Theme;

public sealed class ThemeManager
{
    private readonly UISettings _settings = new();
    private DispatcherQueue? _dispatcher;
    private ThemePreferenceMode _mode = ThemePreferenceMode.System;

    private ThemeManager() { }

    public static ThemeManager Current { get; } = new();
    public ThemePalette Palette { get; private set; } = Palettes.ById(Palettes.DefaultId).Light;
    public bool IsDark { get; private set; }
    public string CurrentThemeId { get; private set; } = Palettes.DefaultId;
    public event Action? Changed;

    public void Initialize()
    {
        if (_dispatcher is not null)
        {
            return;
        }

        _dispatcher = DispatcherQueue.GetForCurrentThread();
        _settings.ColorValuesChanged += OnSystemColorsChanged;
        Apply(CurrentThemeId, _mode);
    }

    public void Apply(string themeId, ThemePreferenceMode mode)
    {
        var theme = Palettes.ById(themeId);
        var dark = mode switch
        {
            ThemePreferenceMode.Dark => true,
            ThemePreferenceMode.Light => false,
            _ => SystemUsesDarkMode(),
        };

        ApplyPalette(theme, dark);
        _mode = mode;
        Changed?.Invoke();
    }

    private void OnSystemColorsChanged(UISettings sender, object args)
    {
        _dispatcher?.TryEnqueue(() =>
        {
            if (_mode != ThemePreferenceMode.System)
            {
                return;
            }

            var dark = SystemUsesDarkMode();
            if (dark != IsDark)
            {
                ApplyPalette(Palettes.ById(CurrentThemeId), dark);
                Changed?.Invoke();
            }
        });
    }

    private bool SystemUsesDarkMode()
    {
        var background = _settings.GetColorValue(UIColorType.Background);
        return 0.299 * background.R + 0.587 * background.G + 0.114 * background.B < 128;
    }

    private void ApplyPalette(ThemeDefinition theme, bool dark)
    {
        var p = dark ? theme.Dark : theme.Light;

        // Keep the brushes already held by XAML elements and styles alive across theme changes.
        SetBrush("RiffetBgBrush", p.Bg);
        SetBrush("RiffetBgSidebarBrush", p.BgSidebar);
        SetBrush("RiffetSurfaceBrush", p.BgElevated);
        SetBrush("RiffetPopoverBrush", p.BgPopover);
        SetBrush("RiffetBgElevatedBrush", p.BgElevated);
        SetBrush("RiffetBgSubtleBrush", p.BgSubtle);
        SetBrush("RiffetBgMutedBrush", p.BgMuted);
        SetBrush("RiffetBgHoverBrush", p.BgHover);
        SetBrush("RiffetBgActiveBrush", p.BgActive);
        SetBrush("RiffetFgBrush", p.Fg);
        SetBrush("RiffetFg2Brush", p.Fg2);
        SetBrush("RiffetFg3Brush", p.Fg3);
        SetBrush("RiffetFg4Brush", p.Fg4);
        SetBrush("RiffetLineBrush", p.Line);
        SetBrush("RiffetLineSoftBrush", p.LineSoft);
        SetBrush("RiffetLineStrongBrush", p.LineStrong);
        SetBrush("RiffetPrimaryBrush", p.Primary);
        SetBrush("RiffetPrimaryHoverBrush", p.PrimaryHover);
        SetBrush("RiffetPrimaryFgBrush", p.PrimaryFg);
        SetBrush("RiffetAccentBrush", p.Accent);
        SetBrush("RiffetAccentSoftBrush", p.AccentSoft);
        SetBrush("RiffetBgBubbleBrush", p.BgBubble);
        SetBrush("RiffetSuccessBrush", p.Success);
        SetBrush("RiffetSuccessSoftBrush", p.SuccessSoft);
        SetBrush("RiffetWarningBrush", p.Warning);
        SetBrush("RiffetWarningSoftBrush", p.WarningSoft);
        SetBrush("RiffetDangerBrush", p.Danger);
        SetBrush("RiffetDangerSoftBrush", p.DangerSoft);
        SetBrush("RiffetDiffAddBrush", p.DiffAdd);
        SetBrush("RiffetDiffDelBrush", p.DiffDel);

        Palette = p;
        IsDark = dark;
        CurrentThemeId = theme.Id;
    }

    internal static SolidColorBrush Brush(string key) =>
        (SolidColorBrush)Application.Current.Resources[key];

    private static void SetBrush(string key, RgbaColor color) => Brush(key).Color = ToWinColor(color);

    public static Color ToWinColor(RgbaColor c) => new() { A = c.A, R = c.R, G = c.G, B = c.B };

    public static SolidColorBrush ToBrush(RgbaColor c) => new(ToWinColor(c));
}
