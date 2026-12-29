using System.Runtime.InteropServices;
using System.Text.Json;
using Riffet.Theme.Generated;

namespace Riffet.Core.Bridge;

public sealed record BrowserTabDto(string Id, string Title, string Url, bool Active);
public sealed record BrowserViewportDto(int Width, int Height);
public sealed record BrowserRequestDto(string Id, string Kind, string Url, string? Target, string? Reason, string? Text);
public sealed record BrowserUpdateDto(bool Closed, string? Error, bool Installed, BrowserTabDto[]? Tabs,
    BrowserViewportDto? Viewport, BrowserRequestDto? Pending);

public sealed partial class WinHostClient
{
    public event Action<long, BrowserUpdateDto>? BrowserChanged;
    public event Action<long, byte[]>? BrowserFrame;

    public HostResponse BrowserCommand(string command, long viewerId, string baseUrl, string sessionId, object? input = null) =>
        Dispatch(command, new()
        {
            ["viewerId"] = viewerId, ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["input"] = input,
        });

    private unsafe void OnNativeBrowser(nint userData, long id, nint data, int length, int jpeg)
    {
        if (data == 0 || length is <= 0 or > BrowserBudget.ViewerBufferBytes) return;
        var bytes = new ReadOnlySpan<byte>((void*)data, length);
        if (jpeg != 0) BrowserFrame?.Invoke(id, bytes.ToArray());
        else
        {
            try
            {
                if (JsonSerializer.Deserialize<BrowserUpdateDto>(bytes, BridgeJson.Options) is { } state)
                    BrowserChanged?.Invoke(id, state);
            }
            catch (JsonException) { /* Ignore an unreadable update without unwinding into native code. */ }
        }
    }
}
