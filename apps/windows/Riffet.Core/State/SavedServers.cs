using System.Text.Json;
using Riffet.Core.Bridge;

namespace Riffet.Core.State;

public sealed record SavedServerEntry(
    string Id,
    string Name,
    string BaseUrl,
    bool IsWslLocal = false,
    string? WslDistro = null,
    string? CertificateFingerprint = null,
    DateTimeOffset AddedAt = default);

public sealed record PairingPayload(
    string BaseUrl,
    string Code,
    string? Name = null,
    string? Fingerprint = null);

public enum ThemePreferenceMode
{
    System,
    Light,
    Dark,
}

public enum SessionListSortMode
{
    TimeBucketed,
    ProjectGrouped,
}

public enum InspectorPlacement
{
    Docked,
    Floating,
    Fullscreen,
}

/// <summary>
/// L-class local preferences belonging only to this Windows installation (docs/WINDOWS.md).
/// </summary>
public sealed record LocalPreferences(
    string ThemeId = "riffet",
    ThemePreferenceMode ThemeMode = ThemePreferenceMode.System,
    double FontScale = 1.0,
    double SidebarWidth = 244,
    double RightPanelWidth = 320,
    double TerminalHeight = 240,
    double ReadingColumnWidth = 760,
    bool CloseToTray = true,
    bool LaunchAtLogin = false,
    bool RequireHelloForApprovals = false,
    bool NotificationsEnabled = true,
    bool OnboardingCompleted = false,
    SessionListSortMode SessionSortMode = SessionListSortMode.TimeBucketed,
    string PreferredEditorCommand = "code",
    string? PreferredWslDistro = null,
    string? LastServerId = null,
    string? GlobalQuickPromptHotkey = "Alt+Space",
    string? GlobalDictationHotkey = "Ctrl+Shift+V");

/// <summary>
/// Persistent store for saved remote/WSL servers and local Windows preferences under <c>%LOCALAPPDATA%\Riffet\</c>.
/// </summary>
public sealed class LocalStateStore
{
    private readonly string _rootDir;
    private readonly string _serversPath;
    private readonly string _prefsPath;

    public LocalStateStore(string? rootDir = null)
    {
        _rootDir = string.IsNullOrWhiteSpace(rootDir)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Riffet")
            : rootDir;
        _serversPath = Path.Combine(_rootDir, "servers.json");
        _prefsPath = Path.Combine(_rootDir, "preferences.json");
    }

    public string RootDir => _rootDir;

    public List<SavedServerEntry> LoadServers()
    {
        if (!File.Exists(_serversPath)) return new List<SavedServerEntry>();
        try
        {
            var raw = File.ReadAllText(_serversPath);
            return JsonSerializer.Deserialize<List<SavedServerEntry>>(raw, BridgeJson.Options) ?? new List<SavedServerEntry>();
        }
        catch
        {
            return new List<SavedServerEntry>();
        }
    }

    public void SaveServers(IReadOnlyList<SavedServerEntry> servers)
    {
        WriteAtomic(_serversPath, JsonSerializer.Serialize(servers, BridgeJson.Options));
    }

    public LocalPreferences LoadPreferences()
    {
        if (!File.Exists(_prefsPath)) return new LocalPreferences();
        try
        {
            var raw = File.ReadAllText(_prefsPath);
            return JsonSerializer.Deserialize<LocalPreferences>(raw, BridgeJson.Options) ?? new LocalPreferences();
        }
        catch
        {
            return new LocalPreferences();
        }
    }

    public void SavePreferences(LocalPreferences prefs)
    {
        WriteAtomic(_prefsPath, JsonSerializer.Serialize(prefs, BridgeJson.Options));
    }

    private static void WriteAtomic(string path, string content)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        var tmp = path + ".tmp";
        File.WriteAllText(tmp, content);
        File.Move(tmp, path, overwrite: true);
    }

    /// <summary>
    /// Parses either a pasted QR pairing JSON payload (<c>{"v":1,"scheme":...,"host":...,"port":...,"code":...}</c>)
    /// or a normalized bare address + code input (matching docs/MACOS.md "连接其他服务器").
    /// </summary>
    public static PairingPayload? TryParsePairingInput(string addressOrJson, string? manualCode = null)
    {
        var trimmed = addressOrJson?.Trim() ?? string.Empty;
        if (string.IsNullOrEmpty(trimmed)) return null;

        if (trimmed.StartsWith('{'))
        {
            try
            {
                using var doc = JsonDocument.Parse(trimmed);
                var root = doc.RootElement;
                var host = root.TryGetProperty("host", out var h) ? h.GetString() : null;
                var code = root.TryGetProperty("code", out var c) ? c.GetString() : manualCode;
                if (string.IsNullOrWhiteSpace(host) || string.IsNullOrWhiteSpace(code)) return null;
                var scheme = root.TryGetProperty("scheme", out var s) && !string.IsNullOrWhiteSpace(s.GetString())
                    ? s.GetString()!
                    : "http";
                var port = root.TryGetProperty("port", out var p) && p.ValueKind == JsonValueKind.Number
                    ? p.GetInt32()
                    : (scheme.Equals("https", StringComparison.OrdinalIgnoreCase) ? 443 : 4337);
                var name = root.TryGetProperty("name", out var n) ? n.GetString() : null;
                var fp = root.TryGetProperty("fp", out var f) ? f.GetString() : null;
                var formattedHost = host!.Contains(':') && !host.StartsWith('[') ? $"[{host}]" : host;
                return new PairingPayload($"{scheme}://{formattedHost}:{port}", code!.Trim(), name, fp);
            }
            catch
            {
                return null;
            }
        }

        var normalizedUrl = NormalizeServerUrl(trimmed);
        if (normalizedUrl is null) return null;
        return new PairingPayload(normalizedUrl, manualCode?.Trim() ?? string.Empty);
    }

    public static string? NormalizeServerUrl(string raw)
    {
        var input = raw.Trim().TrimEnd('/');
        if (string.IsNullOrEmpty(input)) return null;
        if (!input.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !input.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            input = "http://" + input;
        }
        if (!Uri.TryCreate(input, UriKind.Absolute, out var uri)) return null;
        if (!uri.Scheme.Equals(Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
            !uri.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        var hasExplicitPort = input.Contains($":{uri.Port}", StringComparison.Ordinal);
        if (!hasExplicitPort && uri.Scheme.Equals(Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) && uri.IsDefaultPort)
        {
            var builder = new UriBuilder(uri) { Port = 4337 };
            return builder.Uri.ToString().TrimEnd('/');
        }
        return uri.ToString().TrimEnd('/');
    }
}
