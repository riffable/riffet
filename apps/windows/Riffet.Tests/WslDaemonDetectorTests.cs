using Riffet.Core.Server;
using Xunit;

namespace Riffet.Tests;

public sealed class WslDaemonDetectorTests
{
    [Fact]
    public void ReadsDaemonRecordAndNormalizesWildcardToLoopback()
    {
        const string json = """{"host":"0.0.0.0","port":7337,"instanceId":"an-instance","pid":123}""";
        var stateDir = WslDaemonDetector.StateDirUncPath("Ubuntu", "user");
        var daemon = Assert.IsType<WslDaemonInfo>(
            WslDaemonDetector.TryParseDaemonJson("Ubuntu", "user", json, stateDir, true));

        Assert.Equal(new WslDaemonInfo("Ubuntu", "user", "0.0.0.0", 7337, "an-instance", 123, stateDir, true), daemon);
        Assert.Equal("http://127.0.0.1:7337", daemon.BaseUrl);
        Assert.Null(WslDaemonDetector.TryParseDaemonJson("Ubuntu", "user", "{}", stateDir, false));
        Assert.Null(WslDaemonDetector.TryParseDaemonJson("Ubuntu", "user", "{", stateDir, false));
    }

    [Fact]
    public void StateDirectoryUsesTheDistributionAndLinuxUser() =>
        Assert.Equal(@"\\wsl.localhost\Ubuntu-24.04\home\user\.local\share\riffet",
            WslDaemonDetector.StateDirUncPath("Ubuntu-24.04", "user"));

    [Theory]
    [InlineData(@"C:\work\my repo", "/mnt/c/work/my repo")]
    [InlineData(@"D:\", "/mnt/d")]
    [InlineData(@"\\wsl.localhost\Ubuntu\home\user", "/home/user")]
    [InlineData(@"\\wsl.localhost\Ubuntu", "/")]
    public void TranslatesPathsInBothDirections(string windows, string linux)
    {
        Assert.Equal(linux, WslDaemonDetector.WindowsPathToWsl(windows, "Ubuntu"));
        Assert.Equal(windows, WslDaemonDetector.WslPathToWindows(linux, "Ubuntu"));
    }

    [Fact]
    public void RecognizesLegacyWslUncPrefix() =>
        Assert.Equal("/home/user", WslDaemonDetector.WindowsPathToWsl(@"\\wsl$\Ubuntu\home\user", "Ubuntu"));
}
