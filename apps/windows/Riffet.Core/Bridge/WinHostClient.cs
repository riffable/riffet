using System.Runtime.InteropServices;
using System.Text.Json;

namespace Riffet.Core.Bridge;

/// <summary>
/// Thread-safe managed facade over <c>RiffetKit.dll</c> (<see cref="RiffetKitNative"/>).
/// All protocol state, timeline projection, caching, and outbox logic execute in Kotlin;
/// this client marshals commands, queries, events, and raw terminal byte streams across the C ABI.
/// </summary>
public sealed class WinHostClient : IDisposable
{
    private readonly ISecretStore _secrets;
    private readonly IWinDevicePlatform? _devicePlatform;
    private readonly object _lifecycleLock = new();

    private long _handle;
    private bool _disposed;

    // Keep unmanaged delegates rooted for the lifetime of the native host.
    private RiffetKitNative.EventCallback? _eventDelegate;
    private RiffetKitNative.TerminalCallback? _terminalDelegate;
    private RiffetKitNative.SecretReadCallback? _secretReadDelegate;
    private RiffetKitNative.SecretWriteCallback? _secretWriteDelegate;
    private RiffetKitNative.FreeHostStringCallback? _freeHostStringDelegate;
    private RiffetKitNative.DeviceCapabilitiesCallback? _deviceCapsDelegate;
    private RiffetKitNative.DeviceExecuteCallback? _deviceExecDelegate;
    private RiffetKitNative.ScreenLockedCallback? _screenLockedDelegate;
    private RiffetKitNative.BiometricCallback? _biometricDelegate;

    public event Action<string, string>? EventReceived;
    public event Action<TerminalOutputEvent>? TerminalOutputReceived;

    public bool IsNativeLoaded => _handle != 0;

    public WinHostClient(ISecretStore secrets, IWinDevicePlatform? devicePlatform = null)
    {
        _secrets = secrets;
        _devicePlatform = devicePlatform;
    }

    public bool Start(WinHostConfig config)
    {
        lock (_lifecycleLock)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(WinHostClient));
            if (_handle != 0) return true;
            if (!RiffetKitNative.IsAvailable()) return false;

            var configJson = JsonSerializer.Serialize(config, BridgeJson.Options);
            var cfgPtr = Marshal.StringToCoTaskMemUTF8(configJson);
            try
            {
                _handle = RiffetKitNative.Create(cfgPtr);
            }
            finally
            {
                Marshal.FreeCoTaskMem(cfgPtr);
            }

            if (_handle == 0) return false;
            RegisterCallbacksLocked();
            return true;
        }
    }

    public HostResponse Dispatch(string cmd, Dictionary<string, object?>? args = null)
    {
        if (_handle == 0)
        {
            return new HostResponse(false, Error: new HostError("NATIVE_UNAVAILABLE", "RiffetKit.dll is not loaded."));
        }

        var payload = args is null ? new Dictionary<string, object?>() : new Dictionary<string, object?>(args);
        payload["cmd"] = cmd;
        var json = JsonSerializer.Serialize(payload, BridgeJson.Options);
        var cmdPtr = Marshal.StringToCoTaskMemUTF8(json);
        nint resultPtr = nint.Zero;
        try
        {
            resultPtr = RiffetKitNative.Dispatch(_handle, cmdPtr);
            if (resultPtr == nint.Zero)
            {
                return new HostResponse(false, Error: new HostError("NULL_RESPONSE", "Native host returned null."));
            }
            var raw = Marshal.PtrToStringUTF8(resultPtr) ?? "{}";
            return JsonSerializer.Deserialize<HostResponse>(raw, BridgeJson.Options)
                ?? new HostResponse(false, Error: new HostError("DECODE_ERROR", "Unable to parse native response."));
        }
        finally
        {
            Marshal.FreeCoTaskMem(cmdPtr);
            if (resultPtr != nint.Zero) RiffetKitNative.FreeString(resultPtr);
        }
    }

    public HostSummary? QuerySummary()
    {
        if (_handle == 0) return null;
        var queryPtr = Marshal.StringToCoTaskMemUTF8("{\"query\":\"summary\"}");
        nint resultPtr = nint.Zero;
        try
        {
            resultPtr = RiffetKitNative.Query(_handle, queryPtr);
            if (resultPtr == nint.Zero) return null;
            var raw = Marshal.PtrToStringUTF8(resultPtr);
            return string.IsNullOrWhiteSpace(raw) ? null : JsonSerializer.Deserialize<HostSummary>(raw, BridgeJson.Options);
        }
        finally
        {
            Marshal.FreeCoTaskMem(queryPtr);
            if (resultPtr != nint.Zero) RiffetKitNative.FreeString(resultPtr);
        }
    }

    public unsafe bool SendTerminalBytes(string terminalId, ReadOnlySpan<byte> bytes)
    {
        if (_handle == 0 || bytes.IsEmpty) return false;
        var idPtr = Marshal.StringToCoTaskMemUTF8(terminalId);
        try
        {
            fixed (byte* bPtr = bytes)
            {
                return RiffetKitNative.TerminalSend(_handle, idPtr, bPtr, bytes.Length) != 0;
            }
        }
        finally
        {
            Marshal.FreeCoTaskMem(idPtr);
        }
    }

    public HostResponse InstallDetached() => Dispatch("installDetached");
    public HostResponse Connect(string baseUrl) => Dispatch("connect", new() { ["baseUrl"] = baseUrl });
    public HostResponse Disconnect() => Dispatch("disconnect");
    public HostResponse RefreshLists() => Dispatch("refreshLists");
    public HostResponse SetForeground(bool foreground) => Dispatch("setForeground", new() { ["foreground"] = foreground });
    public HostResponse SelectSession(string baseUrl, string sessionId) =>
        Dispatch("selectSession", new() { ["baseUrl"] = baseUrl, ["sessionId"] = sessionId });
    public HostResponse SendMessage(string baseUrl, string sessionId, string text) =>
        Dispatch("sendMessage", new() { ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["text"] = text });
    public HostResponse ReplyFor(string baseUrl, string sessionId, string text) =>
        Dispatch("replyFor", new() { ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["text"] = text });
    public HostResponse StopSession(string baseUrl, string sessionId) =>
        Dispatch("stopSession", new() { ["baseUrl"] = baseUrl, ["sessionId"] = sessionId });
    public HostResponse CreateSession(string baseUrl, string? projectId, string prompt, Guid submissionId) =>
        Dispatch("createSession", new()
        {
            ["baseUrl"] = baseUrl, ["projectId"] = projectId, ["prompt"] = prompt, ["submissionId"] = submissionId,
        });
    public HostResponse UpdateSession(string sessionId, string? title = null, bool? pinned = null, bool? archived = null, IReadOnlyList<string>? toolGroups = null) =>
        Dispatch("updateSession", new() { ["sessionId"] = sessionId, ["title"] = title, ["pinned"] = pinned, ["archived"] = archived, ["toolGroups"] = toolGroups });
    public HostResponse DeleteSession(string sessionId) =>
        Dispatch("deleteSession", new() { ["sessionId"] = sessionId });
    public HostResponse RespondInteraction(string sessionId, string interactionId, string action, string revision = "1", IReadOnlyList<string>? selectedIds = null, string? otherText = null)
    {
        var result = Dispatch("respondInteraction", new() { ["sessionId"] = sessionId, ["interactionId"] = interactionId, ["action"] = action, ["revision"] = revision, ["selectedIds"] = selectedIds, ["otherText"] = otherText });
        if (result.Ok && result.Data is { ValueKind: JsonValueKind.Object } data
            && data.TryGetProperty("status", out var status) && status.ValueKind == JsonValueKind.String
            && status.ValueEquals("uncertain"))
        {
            var message = data.TryGetProperty("message", out var detail) && detail.ValueKind == JsonValueKind.String
                ? detail.GetString() : null;
            return result with { Ok = false, Error = new("INTERACTION_UNCERTAIN", message ?? "服务器尚未确认提交。") };
        }
        return result;
    }
    public HostResponse SetModel(string baseUrl, string sessionId, string model) =>
        Dispatch("setModel", new() { ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["model"] = model });
    public HostResponse SetApproval(string baseUrl, string sessionId, string approval) =>
        Dispatch("setApproval", new() { ["baseUrl"] = baseUrl, ["sessionId"] = sessionId, ["approval"] = approval });
    public HostResponse GitStatus(string projectId, bool fresh = false) =>
        Dispatch("gitStatus", new() { ["projectId"] = projectId, ["fresh"] = fresh });
    public HostResponse GitDiff(string projectId, string path, bool staged = false) =>
        Dispatch("gitDiff", new() { ["projectId"] = projectId, ["path"] = path, ["staged"] = staged });
    public HostResponse GitStage(string projectId, IReadOnlyList<string> paths) =>
        Dispatch("gitStage", new() { ["projectId"] = projectId, ["paths"] = paths });
    public HostResponse GitUnstage(string projectId, IReadOnlyList<string> paths) =>
        Dispatch("gitUnstage", new() { ["projectId"] = projectId, ["paths"] = paths });
    public HostResponse GitCommit(string projectId, string message) =>
        Dispatch("gitCommit", new() { ["projectId"] = projectId, ["message"] = message });
    public HostResponse FilesList(string projectId, string path = "") =>
        Dispatch("filesList", new() { ["projectId"] = projectId, ["path"] = path });
    public HostResponse FilesRead(string projectId, string path) =>
        Dispatch("filesRead", new() { ["projectId"] = projectId, ["path"] = path });
    public HostResponse BrowseDirectory(string? path = null) =>
        Dispatch("browseDirectory", new() { ["path"] = path });
    public HostResponse OpenDirectory(string path) =>
        Dispatch("openDirectory", new() { ["path"] = path });
    public HostResponse CreateShellTerminal(string projectId, string? title = null) =>
        Dispatch("createShellTerminal", new() { ["projectId"] = projectId, ["title"] = title });
    public HostResponse Pair(string baseUrl, string code, string deviceName) =>
        Dispatch("pair", new() { ["baseUrl"] = baseUrl, ["code"] = code, ["deviceName"] = deviceName });
    public HostResponse SaveToken(string baseUrl, string token) =>
        Dispatch("saveToken", new() { ["baseUrl"] = baseUrl, ["token"] = token });
    public HostResponse ForgetToken(string baseUrl) =>
        Dispatch("forgetToken", new() { ["baseUrl"] = baseUrl });
    public HostResponse CreatePairingCode() => Dispatch("createPairingCode");
    public HostResponse OpenTerminal(string terminalId, string clientId = "win-terminal") =>
        Dispatch("openTerminal", new() { ["terminalId"] = terminalId, ["clientId"] = clientId });
    public HostResponse ResizeTerminal(string terminalId, int cols, int rows) =>
        Dispatch("resizeTerminal", new() { ["terminalId"] = terminalId, ["cols"] = cols, ["rows"] = rows });
    public HostResponse CloseTerminal(string terminalId) =>
        Dispatch("closeTerminal", new() { ["terminalId"] = terminalId });
    public HostResponse SetDeviceControl(bool enabled) =>
        Dispatch("setDeviceControl", new() { ["enabled"] = enabled });
    public HostResponse RefreshDevice() => Dispatch("refreshDevice");

    private void RegisterCallbacksLocked()
    {
        _eventDelegate = OnNativeEvent;
        _terminalDelegate = OnNativeTerminal;
        _secretReadDelegate = OnSecretRead;
        _secretWriteDelegate = OnSecretWrite;
        _freeHostStringDelegate = OnFreeHostString;
        _deviceCapsDelegate = _devicePlatform is null ? null : OnDeviceCapabilities;
        _deviceExecDelegate = _devicePlatform is null ? null : OnDeviceExecute;
        _screenLockedDelegate = _devicePlatform is null ? null : OnScreenLocked;
        _biometricDelegate = _devicePlatform is null ? null : OnBiometric;

        RiffetKitNative.SetCallbacks(
            _handle,
            nint.Zero,
            Marshal.GetFunctionPointerForDelegate(_eventDelegate),
            Marshal.GetFunctionPointerForDelegate(_terminalDelegate),
            Marshal.GetFunctionPointerForDelegate(_secretReadDelegate),
            Marshal.GetFunctionPointerForDelegate(_secretWriteDelegate),
            Marshal.GetFunctionPointerForDelegate(_freeHostStringDelegate),
            _deviceCapsDelegate is null ? nint.Zero : Marshal.GetFunctionPointerForDelegate(_deviceCapsDelegate),
            _deviceExecDelegate is null ? nint.Zero : Marshal.GetFunctionPointerForDelegate(_deviceExecDelegate),
            _screenLockedDelegate is null ? nint.Zero : Marshal.GetFunctionPointerForDelegate(_screenLockedDelegate),
            _biometricDelegate is null ? nint.Zero : Marshal.GetFunctionPointerForDelegate(_biometricDelegate));
    }

    private void OnNativeEvent(nint userData, nint eventTypeUtf8, nint payloadJsonUtf8)
    {
        var eventType = Marshal.PtrToStringUTF8(eventTypeUtf8) ?? string.Empty;
        var payload = Marshal.PtrToStringUTF8(payloadJsonUtf8) ?? "{}";
        EventReceived?.Invoke(eventType, payload);
    }

    private void OnNativeTerminal(
        nint userData,
        nint terminalIdUtf8,
        nint bytesPtr,
        int length,
        int fresh,
        int cols,
        int rows)
    {
        var tid = Marshal.PtrToStringUTF8(terminalIdUtf8) ?? string.Empty;
        var data = length > 0 && bytesPtr != nint.Zero ? new byte[length] : Array.Empty<byte>();
        if (data.Length > 0) Marshal.Copy(bytesPtr, data, 0, length);
        TerminalOutputReceived?.Invoke(new TerminalOutputEvent(tid, data, fresh != 0, cols, rows));
    }

    private nint OnSecretRead(nint userData, nint accountUtf8)
    {
        var account = Marshal.PtrToStringUTF8(accountUtf8);
        if (string.IsNullOrEmpty(account)) return nint.Zero;
        var value = _secrets.Read(account);
        return value is null ? nint.Zero : Marshal.StringToCoTaskMemUTF8(value);
    }

    private void OnSecretWrite(nint userData, nint accountUtf8, nint valueUtf8)
    {
        var account = Marshal.PtrToStringUTF8(accountUtf8);
        if (string.IsNullOrEmpty(account)) return;
        var value = valueUtf8 == nint.Zero ? null : Marshal.PtrToStringUTF8(valueUtf8);
        _secrets.Write(account, value);
    }

    private void OnFreeHostString(nint userData, nint ptr)
    {
        if (ptr != nint.Zero) Marshal.FreeCoTaskMem(ptr);
    }

    private nint OnDeviceCapabilities(nint userData)
    {
        var caps = _devicePlatform?.GetCapabilities() ?? Array.Empty<string>();
        var json = JsonSerializer.Serialize(caps, BridgeJson.Options);
        return Marshal.StringToCoTaskMemUTF8(json);
    }

    private nint OnDeviceExecute(nint userData, nint callIdUtf8, nint capabilityUtf8, nint argsJsonUtf8)
    {
        var callId = Marshal.PtrToStringUTF8(callIdUtf8) ?? string.Empty;
        var capability = Marshal.PtrToStringUTF8(capabilityUtf8) ?? string.Empty;
        var argsJson = Marshal.PtrToStringUTF8(argsJsonUtf8) ?? "{}";
        WinDeviceActionResultDto result;
        try
        {
            result = _devicePlatform is null
                ? new WinDeviceActionResultDto(false, ErrorCode: "DEVICE_CAPABILITY_MISSING", ErrorMessage: "No device host configured.")
                : _devicePlatform.Execute(callId, capability, argsJson);
        }
        catch (Exception ex)
        {
            result = new WinDeviceActionResultDto(false, ErrorCode: "DEVICE_FAILED", ErrorMessage: ex.Message);
        }
        return Marshal.StringToCoTaskMemUTF8(JsonSerializer.Serialize(result, BridgeJson.Options));
    }

    private int OnScreenLocked(nint userData) => _devicePlatform?.IsScreenLocked() == true ? 1 : 0;

    private int OnBiometric(nint userData, nint reasonUtf8)
    {
        var reason = Marshal.PtrToStringUTF8(reasonUtf8) ?? "Verify your identity";
        return _devicePlatform?.AuthenticateUser(reason) == true ? 1 : 0;
    }

    public void Dispose()
    {
        lock (_lifecycleLock)
        {
            if (_disposed) return;
            _disposed = true;
            if (_handle != 0)
            {
                var h = _handle;
                _handle = 0;
                RiffetKitNative.Destroy(h);
            }
        }
    }
}
