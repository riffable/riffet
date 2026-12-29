using System.Text;

namespace Riffet.Core.State;

public enum WebPageKind
{
    Home,
    Stats,
    Extensions,
    Automations,
    Marks,
    Tasks,
    Council,
    Workflows,
    Member,
    CreateMember,
    MainView,
    Plugins,
    Settings,
    Provider,
}

/// <summary>
/// Target page of the connected server's Web workbench, matching <c>apps/macos/Riffet/Services/WebHandoff.swift</c>
/// and <c>apps/web/src/app/state/page-url.ts</c> 1:1.
/// </summary>
public sealed record WebPageTarget(
    WebPageKind Kind,
    string? Id = null,
    string? Section = null,
    string? Agent = null,
    string? Profile = null,
    string? ProjectId = null)
{
    public string Path => Kind switch
    {
        WebPageKind.Home => "/",
        WebPageKind.Stats => "/stats",
        WebPageKind.Extensions => "/extensions",
        WebPageKind.Automations => "/automations",
        WebPageKind.Marks => "/marks",
        WebPageKind.Tasks => "/tasks",
        WebPageKind.Council => "/council",
        WebPageKind.Workflows => "/collaborations",
        WebPageKind.Member or WebPageKind.CreateMember => "/member",
        WebPageKind.MainView => "/view",
        WebPageKind.Plugins => "/plugins",
        WebPageKind.Settings => string.IsNullOrWhiteSpace(Section) ? "/settings" : $"/settings/{Section}",
        WebPageKind.Provider => "/settings/providers",
        _ => "/",
    };

    public IReadOnlyList<(string Key, string Value)> QueryParameters => Kind switch
    {
        WebPageKind.Member when !string.IsNullOrWhiteSpace(Id) => [("id", Id!), ("dialog", "settings")],
        WebPageKind.CreateMember => [("dialog", "create")],
        WebPageKind.MainView when !string.IsNullOrWhiteSpace(Id) => [("id", Id!)],
        WebPageKind.Plugins when !string.IsNullOrWhiteSpace(Id) => [("id", Id!)],
        WebPageKind.Workflows when !string.IsNullOrWhiteSpace(ProjectId) => [("project", ProjectId!)],
        WebPageKind.Provider when !string.IsNullOrWhiteSpace(Agent) && !string.IsNullOrWhiteSpace(Profile) =>
            [("backend", Agent!), ("profile", Profile!)],
        _ => Array.Empty<(string, string)>(),
    };
}

public sealed record WebSettingsEntry(string Section, string Title, string Group, string Keywords);

/// <summary>
/// Pure URL construction for one-step browser handoff (docs/guide/mac-scope.md §3.4).
/// The one-time pairing code rides in <c>#handoff=&lt;code&gt;</c> so it never hits server HTTP logs.
/// </summary>
public static class WebHandoffRoutes
{
    public static readonly IReadOnlyList<WebSettingsEntry> ServerSettingsEntries =
    [
        new("profile", "个人资料", "account", "profile name avatar 个人资料"),
        new("assistant", "个人助理", "features", "assistant 个人助理"),
        new("quickchat", "快速对话", "features", "quickchat 快速对话"),
        new("workitems", "任务看板", "features", "tasks board work items 任务 看板"),
        new("backends", "Agent 与 CLI", "server", "agent cli backends"),
        new("providers", "模型提供商", "server", "providers models api key 模型 提供商"),
        new("auxiliary", "辅助模型", "server", "auxiliary models 辅助模型"),
        new("titles", "标题规则", "behavior", "title rules 标题规则"),
        new("rules", "对话规则", "behavior", "conversation rules 对话规则"),
        new("interaction", "语音输入", "behavior", "voice dictation 语音输入"),
        new("channels", "机器人与通道", "integrations", "bots channels feishu 机器人"),
        new("devices", "已配对设备", "connections", "devices pairing 设备 配对"),
        new("shares", "会话分享管理", "data", "shares 分享"),
        new("storage", "存储", "data", "storage 存储"),
        new("backup", "备份", "data", "backup 备份"),
        new("service", "服务监控", "server", "service monitor status 服务 监控"),
        new("diagnostics", "诊断", "server", "diagnostics doctor 诊断"),
    ];

    public static Uri BuildUrl(string baseUrl, WebPageTarget target, string? pairingCode = null)
    {
        if (string.IsNullOrWhiteSpace(baseUrl))
        {
            throw new ArgumentException("Server base URL is required.", nameof(baseUrl));
        }

        var trimmed = baseUrl.Trim().TrimEnd('/');
        if (!trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            trimmed = "http://" + trimmed;
        }

        var sb = new StringBuilder(trimmed).Append(target.Path);
        var query = target.QueryParameters;
        if (query.Count > 0)
        {
            sb.Append('?');
            for (var i = 0; i < query.Count; i++)
            {
                if (i > 0) sb.Append('&');
                sb.Append(Uri.EscapeDataString(query[i].Key));
                sb.Append('=');
                sb.Append(Uri.EscapeDataString(query[i].Value));
            }
        }

        if (!string.IsNullOrWhiteSpace(pairingCode))
        {
            sb.Append("#handoff=").Append(Uri.EscapeDataString(pairingCode.Trim()));
        }

        return new Uri(sb.ToString(), UriKind.Absolute);
    }

    /// <summary>Security gate matching docs/guide/mac-scope.md §3.1: only http/https may be opened.</summary>
    public static bool IsSafeExternalUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return false;
        if (!Uri.TryCreate(url.Trim(), UriKind.Absolute, out var uri)) return false;
        return uri.Scheme.Equals(Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) ||
               uri.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);
    }
}
