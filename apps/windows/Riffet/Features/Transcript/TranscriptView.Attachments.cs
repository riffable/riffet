using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Riffet.Core.Bridge;
using Riffet.Features.Conversation;
using Riffet.Theme;
using Riffet.Theme.Generated;
using Windows.Graphics.Imaging;

namespace Riffet.Features.Transcript;

public sealed partial class TranscriptView
{
    private WinHostClient? _downloadHost;
    private ConversationTarget? _downloadTarget;
    private int _downloadEpoch;
    private bool _downloading;
    private ContentDialog? _preview;

    private void InvalidateDownloads()
    {
        Interlocked.Increment(ref _downloadEpoch);
        _preview?.Hide();
    }

    private FrameworkElement AttachmentRow(UserAttachment file)
    {
        var name = string.IsNullOrWhiteSpace(file.Name) ? "附件" : file.Name;
        var label = Caption(name);
        if (string.IsNullOrWhiteSpace(file.Id)) return label;

        var row = new Grid { ColumnSpacing = Space.Xs };
        row.ColumnDefinitions.Add(new() { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        label.VerticalAlignment = VerticalAlignment.Center;
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        label.MaxLines = 1;
        ToolTipService.SetToolTip(label, name);
        row.Children.Add(label);
        var save = new Button { Content = "另存为…", Style = (Style)Application.Current.Resources["RiffetChipButtonStyle"] };
        AutomationProperties.SetName(save, $"另存为 {name}");
        Grid.SetColumn(save, 2);
        row.Children.Add(save);
        var notice = Caption("");
        notice.Visibility = Visibility.Collapsed;
        AutomationProperties.SetLiveSetting(notice, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        var box = new StackPanel { Spacing = Space.Xs, Children = { row, notice } };
        save.Click += async (_, _) => await DownloadAsync(false);
        if (file.MimeType?.StartsWith("image/", StringComparison.OrdinalIgnoreCase) == true || file.Type == "image" ||
            Path.GetExtension(name).ToLowerInvariant() is ".png" or ".jpg" or ".jpeg" or ".webp" or ".gif" or ".bmp")
        {
            var show = new Button
            {
                Style = (Style)Application.Current.Resources["RiffetIconButtonStyle"],
                Content = new RiffetIcon { NameKey = "Eye" },
            };
            AutomationProperties.SetName(show, $"预览 {name}");
            ToolTipService.SetToolTip(show, "预览图片");
            Grid.SetColumn(show, 1);
            row.Children.Add(show);
            show.Click += async (_, _) => await DownloadAsync(true);
        }
        return box;

        async Task DownloadAsync(bool preview)
        {
            if (_downloadHost is not { } host || _downloadTarget is not { } target ||
                XamlRoot?.ContentIslandEnvironment is not { } environment) return;
            var epoch = _downloadEpoch;
            bool Current() => epoch == Volatile.Read(ref _downloadEpoch);
            void Status(string text)
            {
                if (!Current()) return;
                notice.Text = text;
                notice.Visibility = text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            }
            if (_downloading) { Status("请等当前附件下载完成。"); return; }
            _downloading = true;
            try
            {
                var path = preview ? null : PickSavePath(Win32Interop.GetWindowFromWindowId(environment.AppWindowId), name);
                if (!Current() || (!preview && path is null)) return;
                Status("正在下载…");
                var source = await Task.Run(() => Download(host, target, file.Id, path, Current));
                if (!Current()) return;
                Status("");
                if (source is null || !box.IsLoaded) return;
                using var stream = new MemoryStream(source, writable: false).AsRandomAccessStream();
                var decoder = await BitmapDecoder.CreateAsync(stream);
                if ((ulong)decoder.PixelWidth * decoder.PixelHeight > FileBudget.InlineAttachmentBytes / 4)
                {
                    Status("图片过大，请另存为后查看。");
                    return;
                }
                stream.Seek(0);
                var bitmap = new BitmapImage { AutoPlay = false };
                await bitmap.SetSourceAsync(stream);
                if (!Current() || !box.IsLoaded) return;
                _preview = new ContentDialog
                {
                    XamlRoot = XamlRoot, Title = name, CloseButtonText = "关闭",
                    Content = new Image { Source = bitmap, Stretch = Stretch.Uniform },
                };
                await _preview.ShowAsync();
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or
                NotSupportedException or COMException or InvalidOperationException)
            {
                Status(preview ? "无法预览图片，可另存为后查看。" : "保存附件失败。");
            }
            finally
            {
                _preview = null;
                _downloading = false;
            }
        }
    }

    private static byte[]? Download(WinHostClient host, ConversationTarget target, string id,
        string? path, Func<bool> current)
    {
        var directory = path is null ? Path.GetTempPath() : Path.GetDirectoryName(path)!;
        var existing = path is null ? null : new FileInfo(path);
        var overwrite = existing?.Exists == true;
        var modified = overwrite ? existing!.LastWriteTimeUtc : default;
        var staging = Path.Combine(directory, Path.GetRandomFileName());
        var created = false;
        try
        {
            using (var file = new FileStream(staging, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                created = true;
                if (!current()) return null;
                var result = host.DownloadAttachment(target.ServerUrl, target.SessionId, id, file, preview: path is null);
                if (!result.Ok) throw new IOException("附件下载未完成。");
                if (!current()) return null;
                if (path is null)
                {
                    if (file.Length > FileBudget.InlineAttachmentBytes) throw new IOException("图片过大。");
                    var bytes = new byte[checked((int)file.Length)];
                    file.Position = 0;
                    file.ReadExactly(bytes);
                    return bytes;
                }
                file.Flush(flushToDisk: true);
            }
            if (overwrite && File.GetLastWriteTimeUtc(path) != modified) throw new IOException("文件已更改。");
            if (current())
            {
                File.Move(staging, path, overwrite);
                created = false;
            }
            return null;
        }
        finally
        {
            if (created) File.Delete(staging);
        }
    }

    // Ask only for the path, leaving the existing file untouched until a complete
    // download can replace it with a rename in the same directory.
    private static unsafe string? PickSavePath(nint owner, string name)
    {
        var suggestion = Path.GetFileName(name);
        var buffer = new char[32768]; // Win32 extended path limit, including the terminator.
        if (suggestion is not ("." or "..") && suggestion.Length < buffer.Length &&
            suggestion.IndexOfAny(Path.GetInvalidFileNameChars()) < 0)
            suggestion.CopyTo(0, buffer, 0, suggestion.Length);
        fixed (char* path = buffer)
        {
            const uint overwritePrompt = 0x2, noChangeDir = 0x8, pathMustExist = 0x800, explorer = 0x80000;
            var args = new OpenFileName
            {
                Size = (uint)sizeof(OpenFileName), Owner = owner, File = (nint)path, MaxFile = (uint)buffer.Length,
                Flags = overwritePrompt | noChangeDir | pathMustExist | explorer,
            };
            return GetSaveFileNameW(ref args) ? new string(path) : null;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct OpenFileName
    {
        public uint Size;
        public nint Owner, Instance, Filter, CustomFilter;
        public uint MaxCustomFilter, FilterIndex;
        public nint File;
        public uint MaxFile;
        public nint FileTitle;
        public uint MaxFileTitle;
        public nint InitialDir, Title;
        public uint Flags;
        public ushort FileOffset, FileExtension;
        public nint DefaultExtension, CustomData, Hook, TemplateName, Reserved;
        public uint ReservedWord, FlagsEx;
    }

    [DllImport("comdlg32.dll", ExactSpelling = true)]
    private static extern bool GetSaveFileNameW(ref OpenFileName dialog);
}
