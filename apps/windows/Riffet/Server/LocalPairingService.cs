using System.Diagnostics;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security;
using System.Text.Json;
using Riffet.Core.Bridge;
using Riffet.Core.Server;
using Riffet.Core.State;

namespace Riffet.Server;

internal enum LocalPairingResult { Failed, Reused, Issued }

internal sealed class LocalPairingService(ISecretStore secrets)
{
    private readonly SemaphoreSlim _pairing = new(1);
    private static readonly HttpClient HealthClient = new(CreateHandler()) { Timeout = TimeSpan.FromSeconds(2) };

    private static HttpClientHandler CreateHandler() => new() { AllowAutoRedirect = false, UseProxy = false };

    private static Uri? LocalOrigin(WslDaemonInfo daemon) =>
        Uri.TryCreate(daemon.BaseUrl, UriKind.Absolute, out var uri) && uri.IsLoopback &&
        uri.Scheme == Uri.UriSchemeHttp && uri.UserInfo.Length == 0 && uri.AbsolutePath == "/" &&
        uri.Query.Length == 0 && uri.Fragment.Length == 0 && uri.Port == daemon.Port ? uri : null;

    internal static async Task<bool> IsRunningAsync(WslDaemonInfo daemon, CancellationToken ct)
    {
        var origin = LocalOrigin(daemon);
        if (origin is null) return false;
        try
        {
            var health = await HealthClient.GetFromJsonAsync<JsonElement>(new Uri(origin, "/health"), ct)
                .ConfigureAwait(false);
            return ReadString(health, "instanceId") == daemon.InstanceId;
        }
        catch (Exception ex) when (IsRequestFailure(ex, ct))
        {
            return false;
        }
    }

    internal async Task<LocalPairingResult> EnsureAsync(WslDaemonInfo daemon, string deviceName,
        SavedServerEntry? saved, Func<bool> current, bool userInitiated, CancellationToken ct)
    {
        var origin = LocalOrigin(daemon);
        if (origin is null || string.IsNullOrWhiteSpace(deviceName)) return LocalPairingResult.Failed;
        var account = TokenAccount(daemon.BaseUrl);
        var reuse = saved is { IsWslLocal: true } &&
            string.Equals(saved.WslDistro, daemon.Distro, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(saved.BaseUrl, daemon.BaseUrl, StringComparison.OrdinalIgnoreCase);

        // Resume on the caller's dispatcher so the final ownership check and
        // credential write cannot interleave with switching or forgetting a server.
        await _pairing.WaitAsync(ct);
        try
        {
            if (!current()) return LocalPairingResult.Failed;
            var (ok, token) = await ProbeOrPairAsync(daemon, origin, account, reuse, userInitiated, deviceName, ct);
            ct.ThrowIfCancellationRequested();
            if (!ok || !current()) return LocalPairingResult.Failed;
            if (token is null) return LocalPairingResult.Reused;
            SavePairing(secrets, daemon.BaseUrl, token);
            return LocalPairingResult.Issued;
        }
        catch (Exception ex) when (IsRequestFailure(ex, ct) ||
            ex is IOException or UnauthorizedAccessException or SecurityException or InvalidOperationException or FormatException)
        {
            Debug.WriteLine($"Local pairing failed ({ex.GetType().Name}).");
            return LocalPairingResult.Failed;
        }
        finally
        {
            _pairing.Release();
        }
    }

    private static string TokenAccount(string url) => "device-token:" + url.TrimEnd('/').ToLowerInvariant();

    internal static void SavePairing(ISecretStore store, string url, string token)
    {
        var account = TokenAccount(url);
        store.Write(account, token);
        // The shared connection reads the serialized pairing before the raw token.
        store.Write(account + ":pairings", null);
    }

    private async Task<(bool Ok, string? Token)> ProbeOrPairAsync(WslDaemonInfo daemon, Uri origin,
        string account, bool reuse, bool userInitiated, string deviceName, CancellationToken ct)
    {
        if (!await IsRunningAsync(daemon, ct).ConfigureAwait(false)) return (false, null);
        using var client = new HttpClient(CreateHandler()) { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(5) };
        var cached = reuse ? secrets.Read(account) : null;
        using var probe = new HttpRequestMessage(HttpMethod.Get, "/api/auth/status");
        if (!string.IsNullOrWhiteSpace(cached))
            probe.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cached);
        using var result = await client.SendAsync(probe, ct).ConfigureAwait(false);
        result.EnsureSuccessStatusCode();
        var status = await result.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: ct).ConfigureAwait(false);
        if (!string.IsNullOrWhiteSpace(cached) && ReadString(status, "kind") == "device") return (true, null);
        // Only a deliberate local Connect may replace a rejected device credential.
        if (!string.IsNullOrWhiteSpace(cached) && !userInitiated) return (false, null);
        if (status.ValueKind != JsonValueKind.Object || !status.TryGetProperty("tokenRequired", out var required) ||
            required.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return (false, null);

        if (required.GetBoolean())
        {
            if (!daemon.HasAccessToken || !WslServerHost.IsPathSegment(daemon.Distro) ||
                !WslServerHost.IsPathSegment(daemon.LinuxUser) ||
                daemon.StateDirUnc != WslDaemonDetector.StateDirUncPath(daemon.Distro, daemon.LinuxUser))
                return (false, null);
            var token = WslDaemonDetector.ReadAccessToken(daemon.StateDirUnc);
            if (token is null) return (false, null);
            status = await PostAsync(client, "/api/auth/login", new { token }, ct).ConfigureAwait(false);
        }

        var csrfToken = ReadString(status, "csrfToken");
        if (string.IsNullOrWhiteSpace(csrfToken)) return (false, null);
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/pairing/code")
        {
            Content = JsonContent.Create(new { name = deviceName }),
        };
        request.Headers.Add("x-csrf-token", csrfToken);
        using var response = await client.SendAsync(request, ct).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        var code = ReadString(await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: ct)
            .ConfigureAwait(false), "code");
        if (string.IsNullOrWhiteSpace(code)) return (false, null);

        var paired = await PostAsync(client, "/api/devices/pair", new { code, name = deviceName }, ct)
            .ConfigureAwait(false);
        var bearer = ReadString(paired, "token");
        return (!string.IsNullOrWhiteSpace(bearer), bearer);
    }

    private static async Task<JsonElement> PostAsync(HttpClient client, string path, object payload, CancellationToken ct)
    {
        using var response = await client.PostAsJsonAsync(path, payload, ct).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: ct).ConfigureAwait(false);
    }

    private static string? ReadString(JsonElement obj, string property) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(property, out var value) &&
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool IsRequestFailure(Exception ex, CancellationToken ct) =>
        ex is HttpRequestException or JsonException || ex is OperationCanceledException && !ct.IsCancellationRequested;
}
