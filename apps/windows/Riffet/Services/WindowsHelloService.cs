using System.Runtime.InteropServices;
using Microsoft.UI.Dispatching;
using Windows.Security.Credentials.UI;

namespace Riffet.Services;

public sealed class WindowsHelloService
{
    private readonly DispatcherQueue? _queue = DispatcherQueue.GetForCurrentThread();

    public async Task<bool> VerifyAsync(string reason)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var ct = deadline.Token;
        if (_queue is null || _queue.HasThreadAccess) return await VerifyOnUiAsync(reason, ct).ConfigureAwait(false);
        var result = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!_queue.TryEnqueue(async () => result.TrySetResult(await VerifyOnUiAsync(reason, ct))))
            return false;
        try { return await result.Task.WaitAsync(ct).ConfigureAwait(false); }
        catch (OperationCanceledException) { return false; }
    }

    public bool VerifySync(string reason) => VerifyAsync(reason).GetAwaiter().GetResult();

    private static async Task<bool> VerifyOnUiAsync(string reason, CancellationToken ct)
    {
        try
        {
            ct.ThrowIfCancellationRequested();
            var window = global::Riffet.App.Router?.MainWindow;
            var hwnd = window is null ? 0 : WinRT.Interop.WindowNative.GetWindowHandle(window);
            UserConsentVerificationResult result;
            if (hwnd != 0 && OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000))
            {
                result = await UserConsentVerifierInterop.RequestVerificationForWindowAsync(hwnd, reason)
                    .AsTask(ct).ConfigureAwait(false);
            }
            else
            {
                result = await UserConsentVerifier.RequestVerificationAsync(reason).AsTask(ct).ConfigureAwait(false);
            }
            return result == UserConsentVerificationResult.Verified;
        }
        catch (Exception ex) when (ex is COMException or InvalidOperationException or OperationCanceledException or
            UnauthorizedAccessException or NotSupportedException)
        {
            return false;
        }
    }
}
