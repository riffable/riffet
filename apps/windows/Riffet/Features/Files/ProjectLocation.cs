using Riffet.Shell;

namespace Riffet.Features.Files;

internal sealed record ProjectLocation(string ProjectId, string Name, string ServerId, string BaseUrl)
{
    internal static ProjectLocation? From(AppModel? model)
    {
        // WinHost routes the project ID to its owner, including projects on linked servers.
        if (model?.Workbench is not { IsConnected: true, CurrentServer: { } server, SelectedProject: { } project }
            || server.Id != model.ActiveServer?.Id)
            return null;
        return new ProjectLocation(project.Id, project.Name, server.Id, server.BaseUrl);
    }
}
