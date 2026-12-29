using System.Text.Json;
using Riffet.Core.Bridge;
using Riffet.Theme.Generated;
using Windows.Graphics.Imaging;
using Windows.Storage;
using Windows.Storage.Streams;

namespace Riffet.Features.Composer;

/// <summary>One picked item belongs to one draft. A failed send can reuse an accepted upload
/// only for the exact same server, project and conversation.</summary>
internal sealed class ComposerAttachment(string name, StorageFile? file, RandomAccessStreamReference? image)
{
    // MAX_UPLOAD_EDGE in riffet.ui.composer.UploadableAttachment.
    private const uint MaxEdge = 2048;
    private (string Url, string? Session, string? Project, JsonElement Record)? _uploaded;
    public string Name => name;
    public string? Path => file?.Path;

    internal async Task<JsonElement> UploadAsync(WinHostClient host, string url, string? sessionId, string? projectId)
    {
        if (_uploaded is { } sent && (sent.Url, sent.Session, sent.Project) == (url, sessionId, projectId))
            return sent.Record;
        var record = await Task.Run(() => UploadAsyncCore(host, url, sessionId, projectId));
        _uploaded = (url, sessionId, projectId, record);
        return record;
    }

    private async Task<JsonElement> UploadAsyncCore(WinHostClient host, string url, string? sessionId, string? projectId)
    {
        var type = file?.ContentType ?? "image/png";
        var picture = image != null || type.StartsWith("image/", StringComparison.OrdinalIgnoreCase);
        if (!picture && !string.IsNullOrEmpty(Path))
            return host.UploadAttachment(url, sessionId, projectId, Path, name, type).ReadData<JsonElement>();

        using var source = file is not null ? await file.OpenReadAsync() : await image!.OpenReadAsync();
        var limit = picture ? FileBudget.InlineAttachmentBytes : FileBudget.AttachmentBytes;
        if (source.Size > (ulong)limit) throw new IOException($"附件不能超过 {limit / (1024 * 1024)} MB。");
        var uploadName = name;
        // Clipboard and virtual files have no stable path. The private scratch handle
        // is closed and deleted on success, error or process exit.
        using var temp = new FileStream(System.IO.Path.Combine(System.IO.Path.GetTempPath(), System.IO.Path.GetRandomFileName()),
            FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 4096, FileOptions.DeleteOnClose);
        if (picture)
        {
            var decoder = await BitmapDecoder.CreateAsync(source);
            if (file is not null && Math.Max(decoder.PixelWidth, decoder.PixelHeight) <= MaxEdge)
            {
                source.Seek(0);
                await source.AsStreamForRead().CopyToAsync(temp);
            }
            else
            {
                var ratio = Math.Min(1, MaxEdge / (double)Math.Max(decoder.OrientedPixelWidth, decoder.OrientedPixelHeight));
                var width = Math.Max(1u, (uint)(decoder.OrientedPixelWidth * ratio));
                var height = Math.Max(1u, (uint)(decoder.OrientedPixelHeight * ratio));
                bool rotated = decoder.OrientedPixelWidth != decoder.PixelWidth;
                var pixels = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Straight,
                    new BitmapTransform { ScaledWidth = rotated ? height : width, ScaledHeight = rotated ? width : height },
                    ExifOrientationMode.RespectExifOrientation, ColorManagementMode.ColorManageToSRgb);
                using var encoded = new InMemoryRandomAccessStream();
                var png = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, encoded);
                png.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Straight, width, height, 96, 96, pixels.DetachPixelData());
                await png.FlushAsync();
                encoded.Seek(0);
                await encoded.AsStreamForRead().CopyToAsync(temp);
                uploadName = System.IO.Path.ChangeExtension(name, ".png");
                type = "image/png";
            }
        }
        else
        {
            await source.AsStreamForRead().CopyToAsync(temp);
        }
        temp.Position = 0;
        return host.UploadAttachment(url, sessionId, projectId, temp, uploadName, type).ReadData<JsonElement>();
    }
}
