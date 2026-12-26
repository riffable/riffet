using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using Riffet.Core.Bridge;
using Riffet.Core.Server;
using Riffet.Core.State;

namespace Riffet.Server;

public sealed record WslProbeResult(WslServerPresence Presence, string? Distro = null, WslDaemonInfo? Daemon = null)
{
    public IReadOnlyList<string> Distributions { get; init; } = [];
}

public sealed class WslServerHost
{
    private readonly LocalPairingService _pairing;
    private readonly SemaphoreSlim _lifecycle = new(1);
    private static readonly TimeSpan CommandTimeout = TimeSpan.FromSeconds(20);

    public WslServerHost(ISecretStore secrets) => _pairing = new LocalPairingService(secrets);

    public async Task<WslProbeResult> ProbeAsync(string? preferredDistro = null, CancellationToken ct = default)
    {
        var list = await RunAsync(["-l", "-q"], CommandTimeout, ct).ConfigureAwait(false);
        if (!list.Ok) return new(WslServerPresence.NoWsl);
        var distros = list.Output.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(IsPathSegment).ToArray();
        if (distros.Length == 0) return new(WslServerPresence.NoWsl);

        var distro = distros.FirstOrDefault(d => d.Equals(preferredDistro, StringComparison.OrdinalIgnoreCase));
        // Never run lifecycle actions against a different distro if a saved one disappeared.
        if (distro is null && !string.IsNullOrWhiteSpace(preferredDistro))
            return new(WslServerPresence.NoWsl) { Distributions = distros };
        if (distro is null)
        {
            var selected = await RunAsync(["--exec", "printenv", "WSL_DISTRO_NAME"], CommandTimeout, ct).ConfigureAwait(false);
            distro = distros.FirstOrDefault(d => selected.Ok && d == selected.Output.Trim()) ?? distros[0];
        }

        var result = await ProbeDistroAsync(distro, ct).ConfigureAwait(false);
        return result with { Distributions = distros };
    }

    private static async Task<WslProbeResult> ProbeDistroAsync(string distro, CancellationToken ct)
    {
        var kernel = await RunAsync(["-d", distro, "--", "uname", "-r"], CommandTimeout, ct).ConfigureAwait(false);
        if (!kernel.Ok || kernel.Output.Trim().EndsWith("-Microsoft", StringComparison.Ordinal))
            return new(WslServerPresence.NoWsl, distro);

        var user = await RunAsync(["-d", distro, "--", "id", "-un"], CommandTimeout, ct).ConfigureAwait(false);
        var linuxUser = user.Output.Trim();
        if (!user.Ok || !IsPathSegment(distro) || !IsPathSegment(linuxUser))
            return new(WslServerPresence.WslWithoutRiffet, distro);

        WslDaemonInfo? daemon = null;
        try
        {
            var stateDir = WslDaemonDetector.StateDirUncPath(distro, linuxUser);
            daemon = await Task.Run(() => WslDaemonDetector.ProbeStateDir(distro, linuxUser, stateDir), ct)
                .ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Debug.WriteLine(ex);
        }
        if (daemon is not null && await LocalPairingService.IsRunningAsync(daemon, ct).ConfigureAwait(false))
            return new(WslServerPresence.RunningAdopted, distro, daemon);

        var installed = await RunInDistroAsync(distro, "type -P riffet", CommandTimeout, ct).ConfigureAwait(false);
        return new(installed.Ok || daemon is not null ? WslServerPresence.InstalledStopped : WslServerPresence.WslWithoutRiffet,
            distro, daemon);
    }

    internal Task<LocalPairingResult> EnsureAutoPairedAsync(WslDaemonInfo daemon, string deviceName,
        SavedServerEntry? saved, Func<bool> current, bool userInitiated, CancellationToken ct = default) =>
        _pairing.EnsureAsync(daemon, deviceName, saved, current, userInitiated, ct);

    public async Task<bool> StartServerAsync(string distro, CancellationToken ct = default) =>
        (await RunLifecycleAsync(distro, "exec riffet start", CommandTimeout, ct).ConfigureAwait(false)).Ok;

    public async Task<bool> StopServerAsync(string distro, CancellationToken ct = default) =>
        (await RunLifecycleAsync(distro, "exec riffet stop", CommandTimeout, ct).ConfigureAwait(false)).Ok;

    public async Task<bool> RestartServerAsync(string distro, CancellationToken ct = default) =>
        (await RunLifecycleAsync(distro, "exec riffet restart", CommandTimeout, ct).ConfigureAwait(false)).Ok;

    public async Task<(bool Ok, string Output)> InstallInWslAsync(string distro, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(distro)) return (false, "Select a WSL distribution.");
        // The release installer prompts before setting up prerequisites or signing in to an Agent.
        const string install = """
            set -eo pipefail
            output=$(wslpath -u "$1")
            file=$(mktemp)
            trap 'rm -f "$file"' EXIT
            (
                curl -fsSL https://github.com/riffable/riffet/releases/latest/download/install-wsl.sh -o "$file" &&
                bash "$file"
            ) 2>&1 | tee "$output"
            """;
        await _lifecycle.WaitAsync(ct).ConfigureAwait(false);
        string? log = null;
        try
        {
            log = Path.GetTempFileName();
            var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "wsl.exe")) { UseShellExecute = true };
            foreach (var arg in new[] { "-d", distro, "--cd", "~", "--exec", "bash", "-lic", install, "riffet-install", log })
                start.ArgumentList.Add(arg);
            using var process = Process.Start(start);
            if (process is null) return (false, "Could not open the WSL installer.");
            try
            {
                await process.WaitForExitAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                TryKill(process);
                throw;
            }
            await using var output = File.OpenRead(log);
            return (process.ExitCode == 0, await ReadOutputAsync(output, ct).ConfigureAwait(false));
        }
        catch (Exception ex) when (ex is Win32Exception or IOException or UnauthorizedAccessException)
        {
            return (false, ex.Message);
        }
        finally
        {
            try { if (log is not null) File.Delete(log); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { Debug.WriteLine(ex); }
            _lifecycle.Release();
        }
    }

    private async Task<(bool Ok, string Output)> RunLifecycleAsync(string distro, string command, TimeSpan timeout,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(distro)) return (false, "Select a WSL distribution.");
        await _lifecycle.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await RunInDistroAsync(distro, command, timeout, ct).ConfigureAwait(false);
        }
        finally
        {
            _lifecycle.Release();
        }
    }

    private static Task<(bool Ok, string Output)> RunInDistroAsync(string distro, string command,
        TimeSpan timeout, CancellationToken ct) =>
        RunAsync(["-d", distro, "--cd", "~", "--exec", "bash", "-lic", command], timeout, ct, includeDiagnostics: true);

    private static async Task<(bool Ok, string Output)> RunAsync(string[] args, TimeSpan timeout, CancellationToken ct,
        bool includeDiagnostics = false)
    {
        ct.ThrowIfCancellationRequested();
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "wsl.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
        };
        start.Environment["WSL_UTF8"] = "1";
        foreach (var arg in args) start.ArgumentList.Add(arg);
        using var process = new Process { StartInfo = start };
        try
        {
            if (!process.Start()) return (false, "Could not start wsl.exe.");
        }
        catch (Win32Exception ex)
        {
            return (false, ex.Message);
        }

        process.StandardInput.Close();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout);
        var stdout = ReadOutputAsync(process.StandardOutput.BaseStream, deadline.Token);
        var stderr = ReadOutputAsync(process.StandardError.BaseStream, deadline.Token);
        try
        {
            await process.WaitForExitAsync(deadline.Token).ConfigureAwait(false);
            await Task.WhenAll(stdout, stderr).ConfigureAwait(false);
            var output = await stdout.ConfigureAwait(false);
            var errors = await stderr.ConfigureAwait(false);
            var ok = process.ExitCode == 0;
            return (ok, includeDiagnostics
                ? string.Join(Environment.NewLine, new[] { output, errors }.Where(s => s.Length > 0))
                : (ok ? output : errors));
        }
        catch (OperationCanceledException)
        {
            TryKill(process);
            try { await Task.WhenAll(stdout, stderr).ConfigureAwait(false); }
            catch (OperationCanceledException) { }
            ct.ThrowIfCancellationRequested();
            return (false, "The WSL command timed out.");
        }
    }

    private static void TryKill(Process process)
    {
        try { process.Kill(entireProcessTree: true); }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception) { }
    }

    private static async Task<string> ReadOutputAsync(Stream stream, CancellationToken ct)
    {
        // Drain both pipes, retaining up to 64 KiB per stream for diagnostics.
        const int outputLimit = 64 * 1024;
        using var output = new MemoryStream();
        var buffer = new byte[4096];
        int read;
        while ((read = await stream.ReadAsync(buffer, ct).ConfigureAwait(false)) > 0)
        {
            output.Write(buffer, 0, Math.Min(read, outputLimit - (int)output.Length));
        }
        var bytes = output.ToArray();
        var utf16 = bytes.AsSpan().StartsWith(new byte[] { 0xff, 0xfe }) ||
            (bytes.Length >= 2 && bytes[1] == 0); // Older WSL versions ignore WSL_UTF8.
        return (utf16 ? Encoding.Unicode : Encoding.UTF8).GetString(bytes).Trim('\uFEFF', '\0', '\r', '\n');
    }

    internal static bool IsPathSegment(string value) =>
        value.Length > 0 && value != "." && value != ".." &&
        value.IndexOfAny(['/', '\\', ':', '\0', '\r', '\n']) < 0;
}
