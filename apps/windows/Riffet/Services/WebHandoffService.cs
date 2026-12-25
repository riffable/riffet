using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json;
using Riffet.Core.Bridge;
using Riffet.Core.State;

namespace Riffet.Services;

public sealed class WebHandoffService
{
    private readonly WinHostClient _host;
    private readonly Func<string> _getBaseUrl;

    public WebHandoffService(WinHostClient host, Func<string> getBaseUrl)
    {
        _host = host;
        _getBaseUrl = getBaseUrl;
    }

    public bool IsAvailable => !string.IsNullOrWhiteSpace(_getBaseUrl());

    public async Task<bool> OpenAsync(WebPageTarget target, CancellationToken ct = default)
    {
        var baseUrl = _getBaseUrl();
        if (string.IsNullOrWhiteSpace(baseUrl)) return false;
        ct.ThrowIfCancellationRequested();

        string? code = null;
        try
        {
            var response = await Task.Run(_host.CreatePairingCode, ct).WaitAsync(TimeSpan.FromSeconds(2), ct);
            if (response is { Ok: true, Data: { ValueKind: JsonValueKind.Object } data } &&
                data.TryGetProperty("code", out var value) && value.ValueKind == JsonValueKind.String &&
                string.Equals(baseUrl, _getBaseUrl(), StringComparison.Ordinal))
                code = value.GetString();
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            Debug.WriteLine($"Web handoff code unavailable ({ex.GetType().Name}).");
        }

        ct.ThrowIfCancellationRequested();
        try
        {
            var uri = WebHandoffRoutes.BuildUrl(baseUrl, target, code);
            if (!WebHandoffRoutes.IsSafeExternalUrl(uri.AbsoluteUri)) return false;
            using var process = Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
            return true;
        }
        catch (Exception ex) when (ex is Win32Exception or UriFormatException or ArgumentException)
        {
            return false;
        }
    }
}
