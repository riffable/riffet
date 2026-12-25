using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Riffet.Shell;
using Riffet.Services;
using Riffet.Theme;

namespace Riffet;

public partial class App : Application
{
    private readonly string[] _launchArgs;
    private DispatcherQueue? _uiQueue;

    public static AppModel Model { get; private set; } = null!;
    public static WindowRouter Router { get; private set; } = null!;

    public App(string[] args)
    {
        _launchArgs = args;
        InitializeComponent();
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _uiQueue = DispatcherQueue.GetForCurrentThread();
        ThemeManager.Current.Initialize();

        Model = new AppModel(_uiQueue);
        Router = new WindowRouter(Model);

        Model.Start(_launchArgs);
        Router.ShowMainWindow();

        // Handle protocol activation (`riffet://...`) passed via CLI args on cold launch.
        var protocolArg = _launchArgs.FirstOrDefault(a => a.StartsWith("riffet://", StringComparison.OrdinalIgnoreCase));
        if (!string.IsNullOrEmpty(protocolArg) && Uri.TryCreate(protocolArg, UriKind.Absolute, out var uri))
        {
            Router.HandleDeepLink(uri);
        }
    }

    public void HandleRedirectedActivation(AppActivationArguments args)
    {
        _uiQueue?.TryEnqueue(() =>
        {
            Router.ShowMainWindow();
            if (args.Kind == ExtendedActivationKind.Protocol &&
                args.Data is Windows.ApplicationModel.Activation.IProtocolActivatedEventArgs protocol &&
                protocol.Uri is not null)
            {
                Router.HandleDeepLink(protocol.Uri);
            }
        });
    }

    public void ExitApplication()
    {
        Model.Dispose();
        Exit();
    }
}
