namespace Riffet.Features.Transcript;

public abstract record TranscriptRow(string Id);

public sealed record UserMessageRow(string Id, string Text) : TranscriptRow(Id);
public sealed record AssistantMessageRow(string Id, string Markdown, bool IsStreaming = false) : TranscriptRow(Id);
public sealed record ThinkingRow(string Id, string Markdown) : TranscriptRow(Id);
public sealed record ToolCallRow(string Id, string Title, string? Details = null) : TranscriptRow(Id);
public sealed record SubAgentRow(string Id, string Title, string? Details = null) : TranscriptRow(Id);
internal sealed record StatusRow(string Id, string Text, string? Detail) : TranscriptRow(Id);
internal sealed record ProcessRow(string Id, bool Running, int ToolCount, string Answer,
    IReadOnlyList<TranscriptRow> Items) : TranscriptRow(Id);

internal sealed record TimelineFrame(string BaseUrl, string SessionId, bool Loaded, bool ShowsWorking, string Step,
    IReadOnlyList<TimelineItem> Rows);

internal sealed record TimelineItem(string Key, string Kind, string Text, string? Title, string? Status,
    string? Detail, bool? Settled, bool Running, int ToolCount, IReadOnlyList<TimelineItem>? Items)
{
    public TranscriptRow ToRow() => Kind switch
    {
        "user" => new UserMessageRow(Key, Text),
        "assistant" => new AssistantMessageRow(Key, Text, Settled == false),
        "thinking" => new ThinkingRow(Key, Text),
        "tool" => new ToolCallRow(Key, Title ?? Text,
            string.Join("\n", new[] { Status, Text }.Where(value => !string.IsNullOrWhiteSpace(value)))),
        "process" => new ProcessRow(Key, Running, ToolCount, Text, Items?.Select(item => item.ToRow()).ToArray() ?? []),
        _ => new StatusRow(Key, Title ?? Text, Title is null ? Detail : Text),
    };
}

public enum InteractionKind { Approval, AskUser }
public enum InteractionAction { Approve, Reject, Answer }

public sealed record InteractionOption(string Id, string Label);
public sealed record InteractionDecision(InteractionAction Action, string? OptionId = null, string? AnswerText = null);

public sealed record ApprovalCardRow(
    string Id,
    InteractionKind Kind,
    string Summary,
    string? Details = null,
    IReadOnlyList<InteractionOption>? Options = null,
    bool IsPending = true,
    bool AllowsFreeText = false,
    string Revision = "1",
    string? InteractionId = null) : TranscriptRow(Id);
