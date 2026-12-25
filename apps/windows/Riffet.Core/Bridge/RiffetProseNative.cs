using System.Runtime.InteropServices;
using System.Text;

namespace Riffet.Core.Bridge;

[Flags]
public enum RiffetProseFlags : uint
{
    None = 0,
    Streaming = 1u << 0,
    HighlightCode = 1u << 1,
    MathLayout = 1u << 2,
    WordDiff = 1u << 3,
    UserQuoteChip = 1u << 4,
    ExtractArtifacts = 1u << 5,
    DefaultDesktop = HighlightCode | MathLayout | WordDiff | UserQuoteChip | ExtractArtifacts,
}

[StructLayout(LayoutKind.Sequential)]
public struct RiffetProseBuf
{
    public nint Ptr;
    public nuint Len;
    public nuint Cap;
}

/// <summary>
/// P/Invoke bindings to the Rust <c>riffet-prose</c> C ABI (<c>crates/riffet-prose/include/riffet_prose.h</c>).
/// Degrades gracefully when <c>riffet_prose.dll</c> is absent in local dev builds.
/// </summary>
public static unsafe class RiffetProseNative
{
    public const string DllName = "riffet_prose";

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_build_hash")]
    public static extern nint BuildHashPtr();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_build_hash_len")]
    public static extern nuint BuildHashLen();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_free_buf")]
    public static extern void FreeBuf(nint ptr, nuint len, nuint cap);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_parse")]
    public static extern RiffetProseBuf Parse(byte* ptr, nuint len, uint flags);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_stream_new")]
    public static extern ulong StreamNew(uint flags);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_stream_update")]
    public static extern RiffetProseBuf StreamUpdate(ulong handle, byte* ptr, nuint len, uint isStreaming);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_stream_free")]
    public static extern void StreamFree(ulong handle);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_highlight")]
    public static extern RiffetProseBuf Highlight(byte* langPtr, nuint langLen, byte* codePtr, nuint codeLen);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_visible_text")]
    public static extern RiffetProseBuf VisibleText(byte* ptr, nuint len);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_prose_excerpt")]
    public static extern RiffetProseBuf Excerpt(byte* ptr, nuint len, uint maxVisible, uint maxRaw);
}

/// <summary>Safe managed wrapper over <see cref="RiffetProseNative"/> with automatic buffer release.</summary>
public sealed class ProseEngine
{
    private static readonly Lazy<bool> AvailableLazy = new(Probe);

    public static bool IsAvailable => AvailableLazy.Value;

    public static string? BuildHash
    {
        get
        {
            if (!IsAvailable) return null;
            var ptr = RiffetProseNative.BuildHashPtr();
            var len = (int)RiffetProseNative.BuildHashLen();
            return ptr == nint.Zero || len <= 0 ? null : Marshal.PtrToStringUTF8(ptr, len);
        }
    }

    private static bool Probe()
    {
        try
        {
            return RiffetProseNative.BuildHashLen() > 0;
        }
        catch (DllNotFoundException)
        {
            return false;
        }
        catch (EntryPointNotFoundException)
        {
            return false;
        }
    }

    public static unsafe string? ParseJson(string markdown, RiffetProseFlags flags = RiffetProseFlags.DefaultDesktop)
    {
        if (!IsAvailable) return null;
        var bytes = Encoding.UTF8.GetBytes(markdown);
        fixed (byte* ptr = bytes)
        {
            var buf = RiffetProseNative.Parse(ptr, (nuint)bytes.Length, (uint)flags);
            return ConsumeUtf8(buf);
        }
    }

    public static unsafe string? HighlightJson(string language, string code)
    {
        if (!IsAvailable) return null;
        var langBytes = Encoding.UTF8.GetBytes(language);
        var codeBytes = Encoding.UTF8.GetBytes(code);
        fixed (byte* langPtr = langBytes)
        fixed (byte* codePtr = codeBytes)
        {
            var buf = RiffetProseNative.Highlight(langPtr, (nuint)langBytes.Length, codePtr, (nuint)codeBytes.Length);
            return ConsumeUtf8(buf);
        }
    }

    public static unsafe string VisibleText(string markdown)
    {
        if (!IsAvailable) return markdown;
        var bytes = Encoding.UTF8.GetBytes(markdown);
        fixed (byte* ptr = bytes)
        {
            var buf = RiffetProseNative.VisibleText(ptr, (nuint)bytes.Length);
            return ConsumeUtf8(buf) ?? markdown;
        }
    }

    internal static string? ConsumeUtf8(RiffetProseBuf buf)
    {
        if (buf.Ptr == nint.Zero) return null;
        try
        {
            return buf.Len == 0 ? string.Empty : Marshal.PtrToStringUTF8(buf.Ptr, (int)buf.Len);
        }
        finally
        {
            RiffetProseNative.FreeBuf(buf.Ptr, buf.Len, buf.Cap);
        }
    }
}

/// <summary>Incremental streaming prose session bound to a single transcript turn.</summary>
public sealed class ProseStreamSession : IDisposable
{
    private ulong _handle;

    public ProseStreamSession(RiffetProseFlags flags = RiffetProseFlags.DefaultDesktop | RiffetProseFlags.Streaming)
    {
        _handle = ProseEngine.IsAvailable ? RiffetProseNative.StreamNew((uint)flags) : 0;
    }

    public unsafe string? UpdateJson(string markdown, bool isStreaming)
    {
        if (_handle == 0) return null;
        var bytes = Encoding.UTF8.GetBytes(markdown);
        fixed (byte* ptr = bytes)
        {
            var buf = RiffetProseNative.StreamUpdate(_handle, ptr, (nuint)bytes.Length, isStreaming ? 1u : 0u);
            return ProseEngine.ConsumeUtf8(buf);
        }
    }

    public void Dispose()
    {
        var h = Interlocked.Exchange(ref _handle, 0);
        if (h != 0)
        {
            RiffetProseNative.StreamFree(h);
        }
    }
}
