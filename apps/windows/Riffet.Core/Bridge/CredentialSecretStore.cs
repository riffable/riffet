using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text;

namespace Riffet.Core.Bridge;

/// <summary>
/// Windows Credential Manager backed <see cref="ISecretStore"/> using <c>advapi32.dll</c>
/// (<c>CredReadW</c> / <c>CredWriteW</c> / <c>CredDeleteW</c>), scoped under <c>Riffet:&lt;account&gt;</c>.
/// </summary>
public sealed class WindowsCredentialSecretStore : ISecretStore
{
    private const uint CredTypeGeneric = 1;
    private const uint CredPersistLocalMachine = 2;
    private readonly string _targetPrefix;

    public WindowsCredentialSecretStore(string targetPrefix = "Riffet:")
    {
        _targetPrefix = targetPrefix;
    }

    public string TargetName(string account) => _targetPrefix + account;

    public string? Read(string account)
    {
        if (!OperatingSystem.IsWindows()) return null;
        if (!CredReadW(TargetName(account), CredTypeGeneric, 0, out var credPtr) || credPtr == nint.Zero)
        {
            return null;
        }
        try
        {
            var cred = Marshal.PtrToStructure<NativeCredential>(credPtr);
            if (cred.CredentialBlob == nint.Zero || cred.CredentialBlobSize == 0) return string.Empty;
            var bytes = new byte[cred.CredentialBlobSize];
            Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);
            return Encoding.UTF8.GetString(bytes);
        }
        finally
        {
            CredFree(credPtr);
        }
    }

    public void Write(string account, string? value)
    {
        if (!OperatingSystem.IsWindows()) return;
        var target = TargetName(account);
        if (value is null)
        {
            CredDeleteW(target, CredTypeGeneric, 0);
            return;
        }

        var bytes = Encoding.UTF8.GetBytes(value);
        var blob = Marshal.AllocHGlobal(bytes.Length);
        try
        {
            if (bytes.Length > 0) Marshal.Copy(bytes, 0, blob, bytes.Length);
            var cred = new NativeCredential
            {
                Type = CredTypeGeneric,
                TargetName = target,
                CredentialBlobSize = (uint)bytes.Length,
                CredentialBlob = blob,
                Persist = CredPersistLocalMachine,
                UserName = Environment.UserName,
            };
            if (!CredWriteW(ref cred, 0))
            {
                throw new InvalidOperationException($"CredWriteW failed with Win32 error {Marshal.GetLastWin32Error()}.");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(blob);
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NativeCredential
    {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string? Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public nint CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public nint Attributes;
        public string? TargetAlias;
        public string? UserName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredReadW(string target, uint type, uint flags, out nint credentialPtr);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredWriteW(ref NativeCredential userCredential, uint flags);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredDeleteW(string target, uint type, uint flags);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern void CredFree(nint buffer);
}

/// <summary>In-memory secret store for tests and isolated verification.</summary>
public sealed class InMemorySecretStore : ISecretStore
{
    private readonly ConcurrentDictionary<string, string> _values = new(StringComparer.Ordinal);

    public string? Read(string account) => _values.TryGetValue(account, out var value) ? value : null;

    public void Write(string account, string? value)
    {
        if (value is null) _values.TryRemove(account, out _);
        else _values[account] = value;
    }
}
