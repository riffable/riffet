using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Velopack;

namespace Riffet;

/// <summary>
/// Unpackaged single-instance WinUI 3 entry point with Velopack update hooks and <c>riffet://</c> redirection.
/// </summary>
public static class Program
{
    private const string InstanceKey = "Riffet.Desktop.SingleInstance";

    [STAThread]
    public static void Main(string[] args)
    {
        // Velopack handles install/update/uninstall lifecycle hooks before XAML initializes.
        VelopackApp.Build().Run();

        WinRT.ComWrappersSupport.InitializeComWrappers();

        var mainInstance = AppInstance.FindOrRegisterForKey(InstanceKey);
        if (!mainInstance.IsCurrent)
        {
            var activationArgs = AppInstance.GetCurrent().GetActivatedEventArgs();
            mainInstance.RedirectActivationToAsync(activationArgs).AsTask().GetAwaiter().GetResult();
            return;
        }

        mainInstance.Activated += OnInstanceActivated;

        Application.Start(_ =>
        {
            var context = new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread());
            SynchronizationContext.SetSynchronizationContext(context);
            new App(args);
        });
    }

    private static void OnInstanceActivated(object? sender, AppActivationArguments args)
    {
        if (Application.Current is App app)
        {
            app.HandleRedirectedActivation(args);
        }
    }
}
