using System.Text.Json;
using System.Text.Json.Serialization;

namespace Riffet.Core.Bridge;

public static class BridgeJson
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}

public sealed record WinHostConfig(
    string? DataDir = null,
    string? DeviceName = null,
    string AppVersion = "0.0.0",
    string? IanaTimeZone = null);

public sealed record HostError(string Code, string Message);

public sealed record HostResponse(bool Ok, JsonElement? Data = null, HostError? Error = null)
{
    public void EnsureSuccess()
    {
        if (!Ok) throw new IOException(Error?.Message ?? "操作失败。");
    }

    public T ReadData<T>()
    {
        EnsureSuccess();
        try
        {
            if (Data is { } data && data.Deserialize<T>(BridgeJson.Options) is { } result)
                return result;
        }
        catch (JsonException ex)
        {
            throw new IOException("无法读取宿主响应。", ex);
        }
        throw new IOException("宿主响应缺少数据。");
    }
}

public sealed record HostSummary(
    bool Detached,
    string BaseUrl,
    bool Connected,
    bool Unauthenticated,
    string SelectedSessionId,
    int SessionCount,
    int ProjectCount,
    int InboxCount);

public sealed record SessionSummaryDto(
    string Id,
    string Title,
    string ProjectId,
    string Backend,
    string Status,
    string UpdatedAt,
    bool Pinned,
    bool Archived);

public sealed record ProjectSummaryDto(
    string Id,
    string Name,
    string Path,
    bool Archived,
    bool SystemProject = false);

public sealed record ListsEventDto(
    string BaseUrl,
    int SessionCount,
    int ProjectCount,
    IReadOnlyList<SessionSummaryDto> Sessions,
    IReadOnlyList<ProjectSummaryDto> Projects);

public sealed record ConnectionEventDto(string State, string BaseUrl);

public sealed record SessionCoreEventDto(string BaseUrl, string SessionId, bool Working, int EventCount, int RunCount);

public sealed record CreatedSessionDto(string SessionId, bool PromptAccepted);

public sealed record ComposerChoiceDto(string Id, string Label, string Family = "");

public sealed record ComposerParameterDto(string Id, string Label, string Value, IReadOnlyList<ComposerChoiceDto> Options);

public sealed record ComposerStateDto(
    string BaseUrl,
    string SessionId,
    IReadOnlyList<ComposerChoiceDto> Models,
    string ModelId,
    IReadOnlyList<ComposerParameterDto> Parameters,
    IReadOnlyList<ComposerChoiceDto> ApprovalModes,
    string Approval,
    bool CanStop);

public sealed record InboxEventDto(int Count, string BaseUrl);

public sealed record SessionAlertDto(string BaseUrl, string SessionId, string Kind, string Title);

public sealed record InteractionFrameDto(string BaseUrl, string SessionId, bool InboxLoaded,
    IReadOnlyList<InteractionRequestDto> Requests);

public sealed record InteractionOptionDto(string Id, string Label, bool Selected, string? Description, string? Preview);

public sealed record InteractionActionDto(string Id, string? Label, string? Detail, string? Tone, bool Selecting,
    bool Decline, bool Approval, bool Quick);

public readonly record struct InteractionKey(string SessionId, string Source, string Id, string Revision);

public sealed record InteractionRequestDto(string SessionId, string Source, string Id, string Revision,
    string? Title, string? Message, int? QuestionIndex, int? QuestionCount, bool Multiple,
    bool AllowOther, string? OtherText, bool OtherLocked, IReadOnlyList<InteractionOptionDto> Options,
    IReadOnlyList<InteractionActionDto> Actions)
{
    [JsonIgnore] public InteractionKey Key => new(SessionId, Source, Id, Revision);
}

public sealed record WinDeviceActionResultDto(
    bool Ok,
    JsonElement? Result = null,
    string? ErrorCode = null,
    string? ErrorMessage = null);

public sealed record TerminalOutputEvent(
    string TerminalId,
    byte[] Bytes,
    bool Fresh,
    int Cols,
    int Rows);

public interface ISecretStore
{
    string? Read(string account);
    void Write(string account, string? value);
}

public interface IWinDevicePlatform
{
    IReadOnlyList<string> GetCapabilities();
    bool IsScreenLocked();
    WinDeviceActionResultDto Execute(string callId, string capability, string argsJson);
    bool AuthenticateUser(string reason);
}
