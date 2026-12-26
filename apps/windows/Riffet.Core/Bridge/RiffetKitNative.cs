using System.Runtime.InteropServices;

namespace Riffet.Core.Bridge;

/// <summary>
/// P/Invoke bindings to the Kotlin/Native mingwX64 shared library (<c>RiffetKit.dll</c>),
/// matching every <c>@CName</c> symbol exported by <c>apps/mobile/client/src/mingwX64Main/kotlin/riffet/win/WinCAbi.kt</c>.
/// </summary>
public static unsafe class RiffetKitNative
{
    public const string DllName = "RiffetKit";
    public const int ExpectedAbiVersion = 3;

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate void EventCallback(nint userData, nint eventTypeUtf8, nint payloadJsonUtf8);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate void BrowserCallback(nint userData, long viewerId, nint bytesPtr, int length, int jpeg);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate void TerminalCallback(
        nint userData,
        nint terminalIdUtf8,
        nint bytesPtr,
        int length,
        int fresh,
        int cols,
        int rows);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate nint SecretReadCallback(nint userData, nint accountUtf8);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate void SecretWriteCallback(nint userData, nint accountUtf8, nint valueUtf8);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate void FreeHostStringCallback(nint userData, nint ptr);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate nint DeviceCapabilitiesCallback(nint userData);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate nint DeviceExecuteCallback(
        nint userData,
        nint callIdUtf8,
        nint capabilityUtf8,
        nint argsJsonUtf8);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate int ScreenLockedCallback(nint userData);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate int BiometricCallback(nint userData, nint reasonUtf8);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_abi_version")]
    public static extern int AbiVersion();

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_create")]
    public static extern long Create(nint configJsonUtf8);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_destroy")]
    public static extern void Destroy(long handle);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_set_callbacks")]
    public static extern int SetCallbacks(
        long handle,
        nint userData,
        nint onEvent,
        nint onTerminal,
        nint secretRead,
        nint secretWrite,
        nint freeHostString,
        nint deviceCapabilities,
        nint deviceExecute,
        nint screenLocked,
        nint biometric,
        nint onBrowser);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_dispatch")]
    public static extern nint Dispatch(long handle, nint commandJsonUtf8);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_query")]
    public static extern nint Query(long handle, nint queryJsonUtf8);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_terminal_send")]
    public static extern int TerminalSend(long handle, nint terminalIdUtf8, byte* bytes, int length);

    [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, EntryPoint = "riffet_win_free_string")]
    public static extern void FreeString(nint ptr);

    public static bool IsAvailable()
    {
        try
        {
            return AbiVersion() == ExpectedAbiVersion;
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
}
