using Riffet.Core.Server;
using Xunit;

namespace Riffet.Tests;

public sealed class WslDaemonDetectorTests
{
    [Fact]
    public void ReadsDaemonRecordAndNormalizesWildcardToLoopback()
    {
        const string json = """{"host":"0.0.0.0","port":7337,"instanceId":"an-instance","pid":123}""";
        var stateDir = WslDaemonDetector.StateDirUncPath("Ubuntu", "alice");
        var daemon = Assert.IsType<WslDaemonInfo>(
            WslDaemonDetector.TryParseDaemonJson("Ubuntu", "alice", json, stateDir, true));

        Assert.Equal(new WslDaemonInfo("Ubuntu", "alice", "0.0.0.0", 7337, "an-instance", 123, stateDir, true), daemon);
        Assert.Equal("http://127.0.0.1:7337", daemon.BaseUrl);
        Assert.Null(WslDaemonDetector.TryParseDaemonJson("Ubuntu", "alice", "{}", stateDir, false));
        Assert.Null(WslDaemonDetector.TryParseDaemonJson("Ubuntu", "alice", "{", stateDir, false));
    }

    [Fact]
    public void StateDirectoryUsesTheDistributionAndLinuxUser() =>
        Assert.Equal(@"\\wsl.localhost\Ubuntu-24.04\home\alice\.local\share\riffet",
            WslDaemonDetector.StateDirUncPath("Ubuntu-24.04", "alice"));

    [Theory]
    [InlineData(@"C:\work\my repo", "/mnt/c/work/my repo")]
    [InlineData(@"D:\", "/mnt/d")]
    [InlineData(@"\\wsl.localhost\Ubuntu\home\alice", "/home/alice")]
    [InlineData(@"\\wsl.localhost\Ubuntu", "/")]
    public void TranslatesPathsInBothDirections(string windows, string linux)
    {
        Assert.Equal(linux, WslDaemonDetector.WindowsPathToWsl(windows, "Ubuntu"));
        Assert.Equal(windows, WslDaemonDetector.WslPathToWindows(linux, "Ubuntu"));
    }

    [Fact]
    public void RecognizesLegacyWslUncPrefix() =>
        Assert.Equal("/home/alice", WslDaemonDetector.WindowsPathToWsl(@"\\wsl$\Ubuntu\home\alice", "Ubuntu"));
}
