namespace Riffet.Core.Bridge;

// The chosen values and the server's effective values stay separate: an untouched field is omitted on create.
public sealed record CreationOptionsDto(string? ProjectId, string TargetServerId,
    string? AgentId = null, string? ProfileId = null, string? Model = null, string? Approval = null);

public sealed record CreationCatalogDto(string BaseUrl, string? ProjectId, string TargetServerId,
    IReadOnlyList<ComposerChoiceDto> Agents, string AgentId, IReadOnlyList<ComposerChoiceDto> Profiles,
    string? ProfileId, string Summary, ComposerStateDto Composer);

public sealed partial class WinHostClient
{
    public HostResponse CreationOptions(string baseUrl, string? projectId, CreationOptionsDto? options = null) =>
        Dispatch("creationOptions", new() { ["baseUrl"] = baseUrl, ["projectId"] = projectId, ["options"] = options });
}
