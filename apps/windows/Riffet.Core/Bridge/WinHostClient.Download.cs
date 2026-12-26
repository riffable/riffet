namespace Riffet.Core.Bridge;

public sealed partial class WinHostClient
{
    // Dispatch borrows an empty, synchronous staging file. Only the caller may
    // replace a user-selected destination after validating the complete result.
    public HostResponse DownloadAttachment(string baseUrl, string sessionId, string attachmentId,
        FileStream file, bool preview = false)
    {
        if (!file.CanWrite || file.IsAsync || file.Length != 0 || file.Position != 0)
            throw new InvalidOperationException("无法写入附件。");
        var handle = file.SafeFileHandle;
        bool held = false;
        try
        {
            handle.DangerousAddRef(ref held);
            var result = Dispatch("downloadAttachment", new()
            {
                ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["attachmentId"] = attachmentId,
                ["preview"] = preview, ["handle"] = handle.DangerousGetHandle().ToInt64(),
            });
            if (result.Ok && result.Data?.GetProperty("size").GetInt64() != file.Length)
                throw new IOException("附件下载未完成。");
            return result;
        }
        finally
        {
            if (held) handle.DangerousRelease();
        }
    }
}
