namespace Riffet.Features.Changes;

internal enum GitChangeGroup { Staged, Unstaged, Untracked }

internal sealed record GitChange(string Path, GitChangeGroup Group, char Status, string? OriginalPath = null)
{
    public string StateLabel => Group switch
    {
        GitChangeGroup.Staged => $"已暂存  {Status}",
        GitChangeGroup.Unstaged => $"未暂存  {Status}",
        _ => "未跟踪",
    };

    public override string ToString() => $"{StateLabel}  {Path}";
}

public sealed record GitHistoryCommit(string Hash, string Subject, string Author, string Date)
{
    public string Metadata
    {
        get
        {
            var hash = Hash.Length <= 8 ? Hash : Hash[..8];
            var date = DateTimeOffset.TryParse(Date, out var value) ? value.ToLocalTime().ToString("g") : Date;
            return $"{hash} · {Author} · {date}";
        }
    }
}
