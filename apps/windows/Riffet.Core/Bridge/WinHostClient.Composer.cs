using Riffet.Theme.Generated;

namespace Riffet.Core.Bridge;

public sealed record ComposerToolDto(string Id, string Label, string Kind, bool Available);
public sealed record ComposerToolsDto(string[] Groups, ComposerToolDto[] Options);
public sealed record TranscriptionDto(string Text);

public sealed partial class WinHostClient
{
    public HostResponse UploadAttachment(string baseUrl, string? sessionId, string? projectId,
        string path, string name, string mimeType)
    {
        using var file = File.OpenRead(path);
        return UploadAttachment(baseUrl, sessionId, projectId, file, name, mimeType);
    }

    // The native reader borrows this handle until Dispatch returns. The owner keeps
    // the file open, so a rename or replacement cannot change the uploaded bytes.
    public HostResponse UploadAttachment(string baseUrl, string? sessionId, string? projectId,
        FileStream file, string name, string mimeType)
    {
        var limit = mimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase)
            ? FileBudget.InlineAttachmentBytes : FileBudget.AttachmentBytes;
        if (file.Length > limit) throw new IOException($"附件不能超过 {limit / (1024 * 1024)} MB。");
        if (file.IsAsync || file.Position != 0) throw new InvalidOperationException("无法读取附件。");
        var handle = file.SafeFileHandle;
        bool held = false;
        try
        {
            handle.DangerousAddRef(ref held);
            return Dispatch("uploadAttachment", new()
            {
                ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["projectId"] = projectId,
                ["name"] = name, ["mimeType"] = mimeType, ["size"] = file.Length,
                ["handle"] = handle.DangerousGetHandle().ToInt64(),
            });
        }
        finally
        {
            if (held) handle.DangerousRelease();
        }
    }

    public HostResponse ComposerTools(string baseUrl, string? sessionId, string? projectId, CreationOptionsDto? options = null) =>
        Dispatch("composerTools", new() { ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["projectId"] = projectId, ["options"] = options });

    public HostResponse SetComposerTool(string baseUrl, string sessionId, string toolId, bool enabled) =>
        Dispatch("setComposerTool", new()
        {
            ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["toolId"] = toolId, ["enabled"] = enabled,
        });

    public HostResponse TranscribeRecording(string baseUrl, string? sessionId, byte[] pcm) =>
        Dispatch("transcribeRecording", new()
        {
            ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["pcmBase64"] = Convert.ToBase64String(pcm),
        });
}
