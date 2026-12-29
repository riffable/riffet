namespace Riffet.Features.Transcript;

public abstract record TranscriptRow(string Id);

public sealed record UserMessageRow(string Id, string Text, string? Sender = null, string? References = null) : TranscriptRow(Id)
{
    internal IReadOnlyList<UserAttachment>? Attachments { get; init; }
}
internal sealed record UserAttachment(string? Id, string Name, string? MimeType, string? Type);
public sealed record AssistantMessageRow(string Id, string Markdown, bool IsStreaming = false) : TranscriptRow(Id);
public sealed record ThinkingRow(string Id, string Markdown) : TranscriptRow(Id);
public sealed record ToolCallRow(string Id, string Title, string? Details = null,
    IReadOnlyList<string>? Images = null) : TranscriptRow(Id);
public sealed record SubAgentRow(string Id, string Title, string? Details = null) : TranscriptRow(Id);
internal sealed record ImageRow(string Id, string Source) : TranscriptRow(Id);
internal sealed record StatusRow(string Id, string Text, string? Detail, bool Danger = false) : TranscriptRow(Id);
internal sealed record ProcessRow(string Id, bool Running, bool Stopped, bool Expanded, int ToolCount, int IssueCount,
    string Answer, IReadOnlyList<TranscriptRow> Items) : TranscriptRow(Id);

internal sealed record TimelineFrame(string BaseUrl, string SessionId, bool Loaded, bool ShowsWorking, string Step,
    IReadOnlyList<TimelineItem> Rows);

internal sealed record TimelineItem(string Key, string Kind, string Text, string? Title, string? Status,
    string? Detail, bool? Settled, bool Running, int ToolCount, IReadOnlyList<TimelineItem>? Items,
    string? Sender, bool Stopped, bool Expanded, int IssueCount, IReadOnlyList<string>? Images,
    IReadOnlyList<UserAttachment>? Attachments)
{
    private string Caption => (Title ?? Text) + (Status switch
    {
        "failed" => " · 失败",
        "cancelled" => " · 已取消",
        "running" => " · 执行中",
        "completed" => " · 已完成",
        _ => Running ? " · 执行中" : "",
    });

    public TranscriptRow ToRow() => Kind switch
    {
        "user" => new UserMessageRow(Key, Text, Sender, Detail) { Attachments = Attachments },
        "assistant" => new AssistantMessageRow(Key, Text, Settled == false),
        "thinking" => new ThinkingRow(Key, Text),
        "tool" => new ToolCallRow(Key, Caption, Text, Images),
        "agent" => new SubAgentRow(Key, Caption, Text),
        "image" => new ImageRow(Key, Text),
        "process" => new ProcessRow(Key, Running, Stopped, Expanded, ToolCount, IssueCount, Text,
            Items?.Select(item => item.ToRow()).ToArray() ?? []),
        _ => new StatusRow(Key, Caption, Title is null ? Detail : Text, Status is "danger" or "failed"),
    };
}
