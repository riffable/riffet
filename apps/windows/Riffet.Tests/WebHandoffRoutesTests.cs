using Riffet.Core.State;
using Xunit;

namespace Riffet.Tests;

public sealed class WebHandoffRoutesTests
{
    public static TheoryData<WebPageKind, string> Paths => new()
    {
        { WebPageKind.Home, "/" },
        { WebPageKind.Stats, "/stats" },
        { WebPageKind.Extensions, "/extensions" },
        { WebPageKind.Automations, "/automations" },
        { WebPageKind.Marks, "/marks" },
        { WebPageKind.Tasks, "/tasks" },
        { WebPageKind.Council, "/council" },
        { WebPageKind.Workflows, "/collaborations" },
        { WebPageKind.Member, "/member" },
        { WebPageKind.CreateMember, "/member" },
        { WebPageKind.MainView, "/view" },
        { WebPageKind.Plugins, "/plugins" },
        { WebPageKind.Settings, "/settings" },
        { WebPageKind.Provider, "/settings/providers" },
    };

    [Fact]
    public void FixturesCoverEveryPageKind() =>
        Assert.Equal(Enum.GetValues<WebPageKind>().Length, Paths.Count);

    [Theory]
    [MemberData(nameof(Paths))]
    public void BuildsPagePath(WebPageKind kind, string path)
    {
        var uri = WebHandoffRoutes.BuildUrl("localhost:4337/", new(kind));
        Assert.Equal("http://localhost:4337", uri.GetLeftPart(UriPartial.Authority));
        Assert.Equal(path, uri.AbsolutePath);
    }

    [Theory]
    [InlineData(WebPageKind.Member, "?id=a%2Fb&dialog=settings")]
    [InlineData(WebPageKind.CreateMember, "?dialog=create")]
    [InlineData(WebPageKind.MainView, "?id=a%2Fb")]
    [InlineData(WebPageKind.Plugins, "?id=a%2Fb")]
    [InlineData(WebPageKind.Workflows, "?project=project%2Fid")]
    [InlineData(WebPageKind.Provider, "?backend=claude%20code&profile=dev%26test")]
    [InlineData(WebPageKind.Settings, "")]
    public void EncodesTargetQueryAndKeepsCodeInFragment(WebPageKind kind, string query)
    {
        var target = new WebPageTarget(kind, Id: "a/b", Section: "devices", Agent: "claude code", Profile: "dev&test", ProjectId: "project/id");
        var uri = WebHandoffRoutes.BuildUrl("https://localhost", target, " a +/#? ");
        Assert.Equal(query, uri.Query);
        Assert.Equal("#handoff=a%20%2B%2F%23%3F", uri.Fragment);
        if (kind == WebPageKind.Settings) Assert.Equal("/settings/devices", uri.AbsolutePath);
    }

    [Theory]
    [InlineData("http://localhost", true)]
    [InlineData("https://example.com/page", true)]
    [InlineData("file:///C:/Windows", false)]
    [InlineData("javascript:alert(1)", false)]
    [InlineData("cmd:/c/calc", false)]
    [InlineData("//example.com", false)]
    [InlineData(null, false)]
    public void AllowsOnlyAbsoluteHttpAndHttps(string? url, bool expected) =>
        Assert.Equal(expected, WebHandoffRoutes.IsSafeExternalUrl(url));
}
