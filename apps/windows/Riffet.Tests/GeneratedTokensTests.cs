using Riffet.Theme.Generated;
using Xunit;

namespace Riffet.Tests;

public sealed class GeneratedTokensTests
{
    [Fact]
    public void PalettesIncludeRiffetDefaultAndUniqueIds()
    {
        Assert.Equal("riffet", Palettes.DefaultId);
        Assert.Single(Palettes.All, palette => palette.Id == Palettes.DefaultId);
        Assert.Equal(Palettes.All.Count, Palettes.All.Select(palette => palette.Id).Distinct().Count());
        Assert.Equal(Palettes.DefaultId, Palettes.ById("unknown").Id);
    }

    [Fact]
    public void RiffetStyleUsesGeneratedTokens()
    {
        Assert.True(0 < Space.Xxs && Space.Xxs < Space.Xs && Space.Xs < Space.Sm);
        Assert.Equal(FontSize.Sm, InterfaceStyles.Riffet.BodyTextSize);
        Assert.Equal(FontSize.Xs, InterfaceStyles.Riffet.SecondaryTextSize);
        Assert.True(InterfaceStyles.Riffet.SidebarWidth > InterfaceStyles.Riffet.SidebarRow);
    }

    [Fact]
    public void ShortcutsUseWindowsModifierNames()
    {
        Assert.NotEmpty(Shortcuts.All);
        Assert.All(Shortcuts.All, shortcut =>
        {
            Assert.False(string.IsNullOrWhiteSpace(shortcut.Key));
            Assert.Equal(shortcut.Ctrl, shortcut.DisplayHint.Split('+').Contains("Ctrl"));
        });
        var search = Assert.Single(Shortcuts.All, shortcut => shortcut.Id == "search");
        Assert.Equal("Ctrl+K", search.DisplayHint);
    }
}
