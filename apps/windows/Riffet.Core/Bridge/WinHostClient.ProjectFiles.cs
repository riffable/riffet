namespace Riffet.Core.Bridge;

public sealed partial class WinHostClient
{
    public HostResponse GitStatus(string baseUrl, string projectId, bool fresh = false) =>
        DispatchProject("gitStatus", baseUrl, projectId, new() { ["fresh"] = fresh });
    public HostResponse GitDiff(string baseUrl, string projectId, string path, bool staged = false) =>
        DispatchProject("gitDiff", baseUrl, projectId, new() { ["path"] = path, ["staged"] = staged });
    public HostResponse GitStage(string baseUrl, string projectId, IReadOnlyList<string> paths) =>
        DispatchProject("gitStage", baseUrl, projectId, new() { ["paths"] = paths });
    public HostResponse GitUnstage(string baseUrl, string projectId, IReadOnlyList<string> paths) =>
        DispatchProject("gitUnstage", baseUrl, projectId, new() { ["paths"] = paths });
    public HostResponse GitCommit(string baseUrl, string projectId, string message) =>
        DispatchProject("gitCommit", baseUrl, projectId, new() { ["message"] = message });
    public HostResponse FilesList(string baseUrl, string projectId, string path = "") =>
        DispatchProject("filesList", baseUrl, projectId, new() { ["path"] = path });
    public HostResponse FilesRead(string baseUrl, string projectId, string path) =>
        DispatchProject("filesRead", baseUrl, projectId, new() { ["path"] = path });
    public HostResponse FilesSave(string baseUrl, string projectId, string path, string content, string expectedHash) =>
        DispatchProject("filesSave", baseUrl, projectId, new() { ["path"] = path, ["content"] = content, ["expectedHash"] = expectedHash });
    public HostResponse GitLog(string baseUrl, string projectId, int skip) =>
        DispatchProject("gitLog", baseUrl, projectId, new() { ["skip"] = skip });
    public HostResponse GitCommitDetail(string baseUrl, string projectId, string hash) =>
        DispatchProject("gitCommitDetail", baseUrl, projectId, new() { ["hash"] = hash });
    public HostResponse GitCommitDiff(string baseUrl, string projectId, string hash, string path, string? from = null) =>
        DispatchProject("gitCommitDiff", baseUrl, projectId, new() { ["hash"] = hash, ["path"] = path, ["from"] = from });

    private HostResponse DispatchProject(string command, string baseUrl, string projectId, Dictionary<string, object?> args)
    {
        args["baseUrl"] = baseUrl;
        args["projectId"] = projectId;
        return Dispatch(command, args);
    }
}
