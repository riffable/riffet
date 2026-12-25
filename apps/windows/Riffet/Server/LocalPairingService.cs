using System.Diagnostics;
using System.Net.Http.Json;
using System.Security;
using System.Text.Json;
using Riffet.Core.Bridge;
using Riffet.Core.Server;

namespace Riffet.Server;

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

    internal async Task<bool> EnsureAsync(WslDaemonInfo daemon, string deviceName, CancellationToken ct)
    {
        var origin = LocalOrigin(daemon);
        if (origin is null || string.IsNullOrWhiteSpace(deviceName)) return false;
        var account = "device-token:" + daemon.BaseUrl.ToLowerInvariant();
        await _pairing.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!await IsRunningAsync(daemon, ct).ConfigureAwait(false)) return false;
            if (!string.IsNullOrWhiteSpace(secrets.Read(account))) return true;

            using var client = new HttpClient(CreateHandler()) { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(5) };
            var status = await client.GetFromJsonAsync<JsonElement>("/api/auth/status", ct).ConfigureAwait(false);
            if (status.ValueKind != JsonValueKind.Object || !status.TryGetProperty("tokenRequired", out var required) ||
                required.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false;

            if (required.GetBoolean())
            {
                if (!daemon.HasAccessToken || !WslServerHost.IsPathSegment(daemon.Distro) ||
                    !WslServerHost.IsPathSegment(daemon.LinuxUser) ||
                    daemon.StateDirUnc != WslDaemonDetector.StateDirUncPath(daemon.Distro, daemon.LinuxUser))
                    return false;
                var token = WslDaemonDetector.ReadAccessToken(daemon.StateDirUnc);
                if (token is null) return false;
                status = await PostAsync(client, "/api/auth/login", new { token }, ct).ConfigureAwait(false);
            }

            var csrfToken = ReadString(status, "csrfToken");
            if (string.IsNullOrWhiteSpace(csrfToken)) return false;
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/pairing/code")
            {
                Content = JsonContent.Create(new { name = deviceName }),
            };
            request.Headers.Add("x-csrf-token", csrfToken);
            using var response = await client.SendAsync(request, ct).ConfigureAwait(false);
            response.EnsureSuccessStatusCode();
            var code = ReadString(await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: ct)
                .ConfigureAwait(false), "code");
            if (string.IsNullOrWhiteSpace(code)) return false;

            var paired = await PostAsync(client, "/api/devices/pair", new { code, name = deviceName }, ct)
                .ConfigureAwait(false);
            var bearer = ReadString(paired, "token");
            if (string.IsNullOrWhiteSpace(bearer)) return false;
            secrets.Write(account, bearer);
            return true;
        }
        catch (Exception ex) when (IsRequestFailure(ex, ct) ||
            ex is IOException or UnauthorizedAccessException or SecurityException or InvalidOperationException or FormatException)
        {
            Debug.WriteLine($"Local pairing failed ({ex.GetType().Name}).");
            return false;
        }
        finally
        {
            _pairing.Release();
        }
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
