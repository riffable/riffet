using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using FontWeights = Microsoft.UI.Text.FontWeights;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Riffet.Theme;
using Riffet.Core.Bridge;
using Riffet.Core.State;
using Riffet.Theme.Generated;
using Windows.ApplicationModel.DataTransfer;
using Windows.UI.Text;

namespace Riffet.Features.Transcript;

internal static class ProseBlockRenderer
{
    private static readonly Lazy<bool> UsesBinaryWire = new(() =>
        ProseEngine.ParseJson("Riffet", RiffetProseFlags.None)?.StartsWith("RPRS", StringComparison.Ordinal) == true);

    public static FrameworkElement RenderAnswer(AssistantMessageRow message, double scale)
    {
        var answer = Render(message.Markdown, message.IsStreaming, scale);
        if (message.IsStreaming || string.IsNullOrEmpty(message.Markdown)) return answer;
        return new StackPanel { Spacing = Space.Sm, Children = { answer, CopyButton(message.Markdown, "复制回答") } };
    }

    public static FrameworkElement Render(string markdown, bool streaming = false, double scale = 1, bool muted = false)
    {
        try
        {
            var flags = streaming ? RiffetProseFlags.Streaming : RiffetProseFlags.None;
            var blocks = UsesBinaryWire.Value
                ? ReadBinary(ParseBytes(markdown, flags), markdown)
                : ReadJson(ProseEngine.ParseJson(markdown, flags), markdown);
            if (blocks.Count > 0)
            {
                var panel = new StackPanel();
                foreach (var block in blocks)
                {
                    var item = RenderBlock(block, scale, muted);
                    if (panel.Children.Count > 0)
                    {
                        var margin = item.Margin;
                        var top = block.ListDepth > 0 || block.Marker > 0 ? Space.Xs : muted ? Space.Sm : Space.Md + Space.Xxs;
                        item.Margin = new Thickness(margin.Left, top, margin.Right, margin.Bottom);
                    }
                    panel.Children.Add(item);
                }
                return panel;
            }
        }
        catch (Exception error) when (error is JsonException or IOException or ArgumentException
            or InvalidOperationException or BadImageFormatException or EntryPointNotFoundException
            or DllNotFoundException or OverflowException or KeyNotFoundException)
        {
            // Keep the original text readable with an incompatible or missing native library.
        }

        return PlainText(markdown, scale, muted);
    }

    internal static TextBlock PlainText(string text, double scale = 1, bool muted = false) => new()
    {
        Text = text,
        TextWrapping = TextWrapping.Wrap,
        FontSize = (muted ? FontSize.Sm : FontSize.Base) * scale,
        FontFamily = RiffetFont.UiFamily,
        Foreground = ThemeManager.Brush(muted ? "RiffetFg3Brush" : "RiffetFgBrush"),
        LineHeight = (muted ? FontSize.SmLineHeight : InterfaceStyles.Riffet.ReadingLineHeight) * scale,
        IsTextSelectionEnabled = true,
    };

    private static FrameworkElement RenderBlock(ProseBlock block, double scale, bool muted)
    {
        FrameworkElement content;
        if (block.Kind == "code")
        {
            content = RenderCode(block.Text, block.Language, scale);
        }
        else if (block.Kind == "rule")
        {
            content = new Border { Height = 1, Background = ThemeManager.Brush("RiffetLineBrush") };
        }
        else
        {
            var rich = new RichTextBlock
            {
                IsTextSelectionEnabled = true,
                TextWrapping = TextWrapping.Wrap,
                FontSize = (muted ? FontSize.Sm : FontSize.Base) * scale,
                FontFamily = RiffetFont.UiFamily,
                Foreground = ThemeManager.Brush(muted ? "RiffetFg3Brush" : "RiffetFgBrush"),
                LineHeight = (muted ? FontSize.SmLineHeight : InterfaceStyles.Riffet.ReadingLineHeight) * scale,
            };
            var paragraph = new Paragraph();
            if (!muted && block.Kind == "heading")
            {
                paragraph.FontWeight = FontWeights.Medium;
                paragraph.FontSize = scale * (block.Level switch
                {
                    1 => FontSize.Xxl, 2 => FontSize.Xl, 3 => FontSize.Lg, _ => FontSize.Base,
                });
            }
            foreach (var run in block.Runs) paragraph.Inlines.Add(RenderInline(run, scale));
            rich.Blocks.Add(paragraph);
            content = rich;
        }

        if (block.ListDepth > 0 || block.Marker > 0)
        {
            var listLine = new Grid
            {
                ColumnSpacing = Space.Xs,
                Margin = new Thickness(Math.Max(0, block.ListDepth - 1) * Space.Lg, 0, 0, 0),
            };
            listLine.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            listLine.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var marker = block.Marker switch
            {
                1 => "•",
                2 => block.Order.ToString(CultureInfo.CurrentCulture) + ".",
                3 => "☐",
                4 => "☑",
                _ => "",
            };
            listLine.Children.Add(new TextBlock
            {
                Text = marker, MinWidth = Space.Lg, FontSize = (muted ? FontSize.Sm : FontSize.Base) * scale,
                LineHeight = (muted ? FontSize.SmLineHeight : InterfaceStyles.Riffet.ReadingLineHeight) * scale, Foreground = ThemeManager.Brush("RiffetFg2Brush"),
            });
            Grid.SetColumn(content, 1);
            listLine.Children.Add(content);
            content = listLine;
        }

        if (block.QuoteDepth > 0)
        {
            content = new Border
            {
                BorderBrush = ThemeManager.Brush("RiffetLineStrongBrush"),
                BorderThickness = new Thickness(Space.Xxs, 0, 0, 0),
                Padding = new Thickness(Space.Md, 0, 0, 0),
                Margin = new Thickness((block.QuoteDepth - 1) * Space.Sm, 0, 0, 0),
                Child = content,
            };
        }
        return content;
    }

    private static Inline RenderInline(ProseRun value, double scale)
    {
        if (value.Kind == "break") return value.Hard ? new LineBreak() : new Run { Text = " " };
        var run = new Run { Text = value.Text };
        if ((value.Style & 1) != 0) run.FontWeight = FontWeights.Medium;
        if ((value.Style & 2) != 0) run.FontStyle = FontStyle.Italic;
        if ((value.Style & 4) != 0) run.TextDecorations = TextDecorations.Strikethrough;
        if (value.Kind is "code" or "kbd")
        {
            run.FontFamily = RiffetFont.MonoFamily;
            run.FontSize = FontSize.Sm * scale;
            run.Foreground = ThemeManager.Brush("RiffetFg2Brush");
        }
        if (!WebHandoffRoutes.IsSafeExternalUrl(value.Url)) return run;

        var link = new Hyperlink
        {
            NavigateUri = new Uri(value.Url!.Trim()),
            Foreground = ThemeManager.Brush("RiffetAccentBrush"),
            UnderlineStyle = UnderlineStyle.Single,
        };
        link.Inlines.Add(run);
        return link;
    }

    private static Button CopyButton(string text, string label)
    {
        var icon = new RiffetIcon { NameKey = "Copy" };
        var button = new Button
        {
            Style = (Style)Application.Current.Resources["RiffetIconButtonStyle"],
            Content = icon,
            HorizontalAlignment = HorizontalAlignment.Left,
        };
        AutomationProperties.SetName(button, label);
        void ResetFeedback()
        {
            icon.NameKey = "Copy";
            ToolTipService.SetToolTip(button, label);
        }
        ResetFeedback();
        button.PointerExited += (_, _) => ResetFeedback();
        button.LostFocus += (_, _) => ResetFeedback();
        button.Click += (_, _) =>
        {
            var data = new DataPackage();
            data.SetText(text);
            try
            {
                Clipboard.SetContent(data);
                icon.NameKey = "Check";
                ToolTipService.SetToolTip(button, "已复制");
            }
            catch (COMException)
            {
                icon.NameKey = "X";
                ToolTipService.SetToolTip(button, "复制失败");
            }
        };
        return button;
    }

    private static Border RenderCode(string text, string? language, double scale)
    {
        var header = new Grid();
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        if (!string.IsNullOrWhiteSpace(language))
        {
            header.Children.Add(new TextBlock { Text = language, FontSize = FontSize.Xs,
                VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis });
        }

        var copy = CopyButton(text, "复制代码");
        Grid.SetColumn(copy, 1);
        header.Children.Add(copy);

        var code = PlainText(text);
        RiffetFont.Code(scale).ApplyTo(code);
        code.TextWrapping = TextWrapping.NoWrap;
        return new Border
        {
            Background = ThemeManager.Brush("RiffetBgSubtleBrush"),
            BorderBrush = ThemeManager.Brush("RiffetLineBrush"),
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(InterfaceStyles.Riffet.ContainerRadius),
            Padding = new Thickness(Space.Md),
            Child = new StackPanel
            {
                Spacing = Space.Sm,
                Children =
                {
                    header,
                    new ScrollViewer
                    {
                        HorizontalScrollMode = ScrollMode.Enabled,
                        HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                        VerticalScrollMode = ScrollMode.Disabled,
                        VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
                        Content = code,
                    },
                },
            },
        };
    }

    private static IReadOnlyList<ProseBlock> ReadJson(string? json, string markdown)
    {
        if (string.IsNullOrWhiteSpace(json)) return [];
        using var document = JsonDocument.Parse(json);
        var blocks = new List<ProseBlock>();
        foreach (var block in document.RootElement.GetProperty("blocks").EnumerateArray())
        {
            var kind = GetString(block, "kind");
            var runs = new List<ProseRun>();
            if (block.TryGetProperty("runs", out var runList))
            {
                foreach (var run in runList.EnumerateArray())
                {
                    runs.Add(new(GetString(run, "kind"), GetString(run, "text"), GetNumber(run, "style"),
                        GetString(run, "href").NullIfEmpty() ?? GetString(run, "url").NullIfEmpty(),
                        run.TryGetProperty("hard", out var hard) && hard.ValueKind == JsonValueKind.True));
                }
            }
            else if (kind is not ("code" or "rule"))
            {
                runs.Add(new("text", SourceText(markdown, GetNumber(block, "srcUtf16Start"),
                    GetNumber(block, "srcUtf16End")), 0));
            }
            blocks.Add(new(kind, GetNumber(block, "level"), GetNumber(block, "quoteDepth"),
                GetNumber(block, "listDepth"), GetNumber(block, "listMarkerKind"), GetNumber(block, "listOrder"),
                runs, GetString(block, "code"), GetString(block, "lang")));
        }
        return blocks;
    }

    private static string GetString(JsonElement value, string key) =>
        value.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String
            ? field.GetString() ?? string.Empty : string.Empty;

    private static int GetNumber(JsonElement value, string key) =>
        value.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.Number
            && field.TryGetInt32(out var result) ? result : 0;

    private static string? NullIfEmpty(this string text) => text.Length == 0 ? null : text;

    private static string SourceText(string markdown, int start, int end) =>
        start >= 0 && start < end && end <= markdown.Length ? markdown[start..end] : markdown;

    private static unsafe byte[] ParseBytes(string markdown, RiffetProseFlags flags)
    {
        var utf8 = Encoding.UTF8.GetBytes(markdown);
        RiffetProseBuf result;
        fixed (byte* chars = utf8)
            result = RiffetProseNative.Parse(chars, (nuint)utf8.Length, (uint)flags);
        if (result.Ptr == 0) return [];
        try
        {
            var bytes = new byte[checked((int)result.Len)];
            Marshal.Copy(result.Ptr, bytes, 0, bytes.Length);
            return bytes;
        }
        finally
        {
            RiffetProseNative.FreeBuf(result.Ptr, result.Len, result.Cap);
        }
    }

    // RPRS v1 layout from crates/riffet-prose/src/wire.rs.
    private static IReadOnlyList<ProseBlock> ReadBinary(byte[] bytes, string markdown)
    {
        if (bytes.Length < 52 || !bytes.AsSpan(0, 4).SequenceEqual("RPRS"u8)) return [];
        using var reader = new BinaryReader(new MemoryStream(bytes, writable: false));
        reader.BaseStream.Position = 4;
        if (reader.ReadUInt16() != 1) return [];
        reader.BaseStream.Position = 12;
        var count = reader.ReadInt32();
        reader.BaseStream.Position = 32;
        var blocksOffset = reader.ReadInt32();
        var blocksEnd = reader.ReadInt32();
        reader.BaseStream.Position = 44;
        var poolOffset = reader.ReadInt32();
        var poolLength = reader.ReadInt32();
        var pool = bytes.AsMemory(poolOffset, poolLength);
        if (blocksOffset < 52 || blocksEnd < blocksOffset || poolOffset < blocksEnd
            || count < 0 || count > (blocksEnd - blocksOffset) / 48) return [];

        reader.BaseStream.Position = blocksOffset;
        var blocks = new List<ProseBlock>();
        for (var i = 0; i < count; i++)
        {
            reader.BaseStream.Position += 16; // ID and hash
            var kind = reader.ReadByte();
            reader.ReadByte(); // width class
            var quote = reader.ReadByte();
            var depth = reader.ReadByte();
            var marker = reader.ReadByte();
            reader.BaseStream.Position += 3; // flags and reserved
            var order = reader.ReadInt32();
            var start = reader.ReadInt32();
            var end = reader.ReadInt32();
            reader.BaseStream.Position += 8; // visible text range
            var length = reader.ReadUInt32();
            var next = reader.BaseStream.Position + length;
            if (next > blocksEnd) return [];

            ProseBlock block;
            switch (kind)
            {
                case 0:
                    block = new("prose", 0, quote, depth, marker, order, ReadRuns(reader, pool, next));
                    break;
                case 1:
                    var headingLevel = reader.ReadByte();
                    reader.BaseStream.Position += 12; // ordinal and slug
                    block = new("heading", headingLevel, quote, depth, marker, order, ReadRuns(reader, pool, next));
                    break;
                case 2:
                    var language = ReadString(reader, pool);
                    reader.BaseStream.Position += 8; // fence info
                    block = new("code", 0, quote, depth, marker, order, [], ReadString(reader, pool), language);
                    break;
                case 15:
                    block = new("rule", 0, quote, depth, marker, order, []);
                    break;
                default:
                    block = new("prose", 0, quote, depth, marker, order, [new("text", SourceText(markdown, start, end), 0)]);
                    break;
            }
            if (reader.BaseStream.Position > next) return [];
            blocks.Add(block);
            reader.BaseStream.Position = next;
        }
        return blocks;
    }

    private static List<ProseRun> ReadRuns(BinaryReader reader, ReadOnlyMemory<byte> pool, long end)
    {
        var count = reader.ReadInt32();
        if (count < 0 || count > (end - reader.BaseStream.Position) / 26)
            throw new InvalidDataException("Invalid prose run count.");

        var runs = new List<ProseRun>();
        for (var i = 0; i < count; i++)
        {
            var kind = reader.ReadByte();
            var style = reader.ReadByte();
            reader.BaseStream.Position += 16; // source and visible text ranges
            var text = ReadString(reader, pool);
            ProseRun run;
            switch (kind)
            {
                case 1:
                    reader.BaseStream.Position += 13; // optional file path and line
                    run = new("code", text, style);
                    break;
                case 2:
                    var href = ReadString(reader, pool);
                    reader.BaseStream.Position += 22; // kind, file reference and title
                    run = new("link", text, style, href);
                    break;
                case 3:
                    reader.BaseStream.Position += 8; // TeX
                    if (reader.ReadBoolean()) throw new InvalidDataException("Unexpected math layout.");
                    run = new("text", text, style);
                    break;
                case 4:
                    var alt = ReadString(reader, pool);
                    reader.BaseStream.Position += 17; // source and local path
                    run = new("text", alt, style);
                    break;
                case 5:
                    run = new("kbd", text, style);
                    break;
                case 8:
                    run = new("break", text, style, Hard: reader.ReadBoolean());
                    break;
                case 9:
                    reader.BaseStream.Position += 12;
                    run = new("text", text, style);
                    break;
                case 10:
                    reader.BaseStream.Position += 16; // citation ID and label
                    run = new("link", text, style, ReadString(reader, pool));
                    break;
                case 11:
                    reader.BaseStream.Position += 9;
                    run = new("text", text, style);
                    break;
                case 0 or 6 or 7:
                    run = new("text", text, style);
                    break;
                default:
                    throw new InvalidDataException("Unknown prose run.");
            }
            if (reader.BaseStream.Position > end) throw new InvalidDataException("Invalid prose run payload.");
            runs.Add(run);
        }
        return runs;
    }

    private static string ReadString(BinaryReader reader, ReadOnlyMemory<byte> pool)
    {
        var offset = reader.ReadInt32();
        var length = reader.ReadInt32();
        return Encoding.UTF8.GetString(pool.Span.Slice(offset, length));
    }

    private sealed record ProseRun(string Kind, string Text, int Style, string? Url = null, bool Hard = false);
    private sealed record ProseBlock(string Kind, int Level, int QuoteDepth, int ListDepth, int Marker, int Order,
        IReadOnlyList<ProseRun> Runs, string Text = "", string? Language = null);
}
