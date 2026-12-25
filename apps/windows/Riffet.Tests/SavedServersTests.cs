using Riffet.Core.Bridge;
using Riffet.Core.State;
using Xunit;

namespace Riffet.Tests;

public sealed class SavedServersTests
{
    [Fact]
    public void ParsesQrPayloadWithIpv6AndFingerprint()
    {
        var payload = LocalStateStore.TryParsePairingInput(
            """{"v":1,"scheme":"https","host":"::1","port":8443,"code":" abc ","name":"Local","fp":"AA:BB"}""");
        Assert.Equal(new PairingPayload("https://[::1]:8443", "abc", "Local", "AA:BB"), payload);
        Assert.Null(LocalStateStore.TryParsePairingInput("""{"v":1,"code":"abc"}"""));
        Assert.Equal("https://localhost:443", LocalStateStore.TryParsePairingInput(
            """{"v":1,"scheme":"https","host":"localhost","code":"abc"}""")?.BaseUrl);
    }

    [Theory]
    [InlineData(" localhost/ ", "http://localhost:4337", 4337)]
    [InlineData("http://localhost", "http://localhost:4337", 4337)]
    [InlineData("https://localhost", "https://localhost", 443)]
    [InlineData("localhost:8765", "http://localhost:8765", 8765)]
    public void NormalizesManualServerAddress(string address, string normalized, int port)
    {
        var payload = Assert.IsType<PairingPayload>(LocalStateStore.TryParsePairingInput(address, " 123 "));
        Assert.Equal(normalized, payload.BaseUrl);
        Assert.Equal(port, new Uri(payload.BaseUrl).Port);
        Assert.Equal("123", payload.Code);
    }

    [Fact]
    public void ReplacesServerAndPreferenceFilesAndReadsThemBack()
    {
        var directory = Directory.CreateTempSubdirectory("riffet-tests-");
        try
        {
            var store = new LocalStateStore(directory.FullName);
            var first = new SavedServerEntry("remote", "Remote", "https://example.com");
            var local = new SavedServerEntry("wsl:Ubuntu", "Ubuntu", "http://localhost:4337",
                IsWslLocal: true, WslDistro: "Ubuntu", AddedAt: DateTimeOffset.UtcNow);
            store.SaveServers([first, local]);
            store.SaveServers([local]);
            store.SavePreferences(new LocalPreferences(LastServerId: first.Id));
            var preferences = new LocalPreferences(LastServerId: local.Id, LaunchAtLogin: true);
            store.SavePreferences(preferences);

            var reopened = new LocalStateStore(directory.FullName);
            Assert.Equal(local, Assert.Single(reopened.LoadServers()));
            Assert.Equal(preferences, reopened.LoadPreferences());
            Assert.Empty(directory.GetFiles("*.tmp"));
        }
        finally { directory.Delete(recursive: true); }
    }

    [Fact]
    public void KeepsDeviceTokensScopedByAccountAndStore()
    {
        const string a = "device-token:http://localhost:4337";
        const string b = "device-token:https://example.com";
        var secrets = new InMemorySecretStore();
        var otherStore = new InMemorySecretStore();
        secrets.Write(a, "local");
        secrets.Write(b, "remote");
        Assert.Equal("local", secrets.Read(a));
        Assert.Null(otherStore.Read(a));
        secrets.Write(a, null);
        Assert.Null(secrets.Read(a));
        Assert.Equal("remote", secrets.Read(b));
    }
}
