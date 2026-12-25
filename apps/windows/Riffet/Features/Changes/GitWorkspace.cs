namespace Riffet.Features.Changes;

internal enum GitChangeGroup { Staged, Unstaged, Untracked }

internal sealed record GitChange(string Path, GitChangeGroup Group, char Status, string? OriginalPath = null)
{
    public override string ToString() => Group switch
    {
        GitChangeGroup.Staged => $"已暂存  {Status}  {Path}",
        GitChangeGroup.Unstaged => $"未暂存  {Status}  {Path}",
        _ => $"未跟踪  {Path}",
    };
}
