using System.Text.Json;
using Riffet.Core.Bridge;

namespace Riffet.Core.Server;

public sealed record WslDaemonInfo(
    string Distro,
    string LinuxUser,
    string Host,
    int Port,
    string InstanceId,
    int? Pid,
    string StateDirUnc,
    bool HasAccessToken)
{
    public string BaseUrl => $"http://{(Host == "0.0.0.0" ? "127.0.0.1" : Host)}:{Port}";
}

public enum WslServerPresence
{
    NoWsl,
    WslWithoutRiffet,
    InstalledStopped,
    RunningAdopted,
}

/// <summary>
/// Pure-C# WSL 2 state detection and path translation utilities, matching <c>apps/server/src/wsl.ts</c>
/// and docs/WINDOWS.md "本机 WSL 2 托管与免配对".
/// </summary>
public static class WslDaemonDetector
{
    /// <summary>Builds the UNC path to a user's Riffet state dir inside a WSL 2 distribution.</summary>
    public static string StateDirUncPath(string distro, string linuxUser) =>
        $@"\\wsl.localhost\{distro}\home\{linuxUser}\.local\share\riffet";

    /// <summary>Parses a WSL <c>daemon.json</c> file into a typed <see cref="WslDaemonInfo"/>.</summary>
    public static WslDaemonInfo? TryParseDaemonJson(
        string distro,
        string linuxUser,
        string daemonJson,
        string stateDirUnc,
        bool hasAccessToken)
    {
        if (string.IsNullOrWhiteSpace(daemonJson)) return null;
        try
        {
            using var doc = JsonDocument.Parse(daemonJson);
            var root = doc.RootElement;
            var host = root.TryGetProperty("host", out var h) && !string.IsNullOrWhiteSpace(h.GetString())
                ? h.GetString()!
                : "127.0.0.1";
            var port = root.TryGetProperty("port", out var p) && p.ValueKind == JsonValueKind.Number
                ? p.GetInt32()
                : 4337;
            var instanceId = root.TryGetProperty("instanceId", out var id) ? id.GetString() : null;
            if (string.IsNullOrWhiteSpace(instanceId)) return null;
            int? pid = root.TryGetProperty("pid", out var pidEl) && pidEl.ValueKind == JsonValueKind.Number
                ? pidEl.GetInt32()
                : null;
            return new WslDaemonInfo(distro, linuxUser, host, port, instanceId!, pid, stateDirUnc, hasAccessToken);
        }
        catch
        {
            return null;
        }
    }

    /// <summary>Reads <c>daemon.json</c> and checks <c>access-token</c> under a given directory.</summary>
    public static WslDaemonInfo? ProbeStateDir(string distro, string linuxUser, string stateDir)
    {
        var daemonFile = Path.Combine(stateDir, "daemon.json");
        if (!File.Exists(daemonFile)) return null;
        var raw = File.ReadAllText(daemonFile);
        var hasToken = File.Exists(Path.Combine(stateDir, "access-token"));
        return TryParseDaemonJson(distro, linuxUser, raw, stateDir, hasToken);
    }

    public static string? ReadAccessToken(string stateDir)
    {
        var tokenFile = Path.Combine(stateDir, "access-token");
        if (!File.Exists(tokenFile)) return null;
        var raw = File.ReadAllText(tokenFile).Trim();
        return string.IsNullOrEmpty(raw) ? null : raw;
    }

    /// <summary>Converts a Windows drive path (<c>C:\work\app</c>) or UNC WSL path into a Linux WSL path.</summary>
    public static string WindowsPathToWsl(string windowsPath, string? expectedDistro = null)
    {
        var trimmed = windowsPath.Trim();
        if (trimmed.StartsWith(@"\\wsl.localhost\", StringComparison.OrdinalIgnoreCase) ||
            trimmed.StartsWith(@"\\wsl$\", StringComparison.OrdinalIgnoreCase))
        {
            var parts = trimmed.Split('\\', StringSplitOptions.RemoveEmptyEntries);
            // parts: ["wsl.localhost", "<distro>", ...path]
            if (parts.Length >= 2)
            {
                if (expectedDistro is null || parts[1].Equals(expectedDistro, StringComparison.OrdinalIgnoreCase))
                {
                    return parts.Length == 2 ? "/" : "/" + string.Join('/', parts.Skip(2));
                }
            }
        }

        if (trimmed.Length >= 2 && char.IsLetter(trimmed[0]) && trimmed[1] == ':')
        {
            var drive = char.ToLowerInvariant(trimmed[0]);
            var rest = trimmed.Length > 2 ? trimmed[2..].Replace('\\', '/').TrimStart('/') : string.Empty;
            return string.IsNullOrEmpty(rest) ? $"/mnt/{drive}" : $"/mnt/{drive}/{rest}";
        }

        return trimmed.Replace('\\', '/');
    }

    /// <summary>Converts a WSL Linux path (<c>/home/user/repo</c> or <c>/mnt/c/repo</c>) to a Windows path.</summary>
    public static string WslPathToWindows(string linuxPath, string distro)
    {
        var trimmed = linuxPath.Trim();
        if (trimmed.StartsWith("/mnt/", StringComparison.Ordinal) && trimmed.Length >= 6 &&
            char.IsLetter(trimmed[5]) && (trimmed.Length == 6 || trimmed[6] == '/'))
        {
            var drive = char.ToUpperInvariant(trimmed[5]);
            var rest = trimmed.Length > 7 ? trimmed[7..].Replace('/', '\\') : string.Empty;
            return string.IsNullOrEmpty(rest) ? $@"{drive}:\" : $@"{drive}:\{rest}";
        }
        var rel = trimmed.TrimStart('/').Replace('/', '\\');
        return string.IsNullOrEmpty(rel) ? $@"\\wsl.localhost\{distro}" : $@"\\wsl.localhost\{distro}\{rel}";
    }
}
